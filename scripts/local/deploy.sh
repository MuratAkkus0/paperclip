#!/usr/bin/env bash
# Deploy a commit of this fork to the live Paperclip service on this machine.
#
# The launchd service runs from a separate checkout (the "live" worktree), so
# work in progress in the development checkout never reaches the service.
# This script moves the live worktree to the requested commit, builds it,
# backs up the database, restarts the service and waits for it to be healthy.
# If the build fails, the live worktree is put back on its previous commit.
#
# Usage: scripts/local/deploy.sh [ref]     (default ref: master)
#        scripts/local/deploy.sh --rollback (redeploy the previously live commit)
set -euo pipefail

LIVE_DIR="${PAPERCLIP_LIVE_DIR:-$HOME/paperclip-live}"
SERVICE_LABEL="ing.paperclip.paperclipai"
HEALTH_URL="${PAPERCLIP_HEALTH_URL:-http://127.0.0.1:3100/api/health}"
PREVIOUS_FILE="$LIVE_DIR/.git-previous-live"
REPO_DIR="$(cd "$(dirname "$0")/../.." && pwd)"

log() { printf '[deploy] %s\n' "$*"; }
die() { printf '[deploy] ERROR: %s\n' "$*" >&2; exit 1; }

[ -d "$LIVE_DIR" ] || die "live worktree not found at $LIVE_DIR"

# The repo pins pnpm through corepack; the global pnpm may be another major.
TOOLS_DIR="$(mktemp -d)"
trap 'rm -rf "$TOOLS_DIR"' EXIT
printf '#!/bin/sh\nexec corepack pnpm "$@"\n' > "$TOOLS_DIR/pnpm"
chmod +x "$TOOLS_DIR/pnpm"
export PATH="$TOOLS_DIR:/opt/homebrew/opt/rustup/bin:$PATH"

build_live() {
  (cd "$LIVE_DIR" && node scripts/agent-preflight.mjs && pnpm build)
}

previous="$(git -C "$LIVE_DIR" rev-parse HEAD)"

if [ "${1:-}" = "--rollback" ]; then
  [ -f "$PREVIOUS_FILE" ] || die "no previous deployment recorded"
  target="$(cat "$PREVIOUS_FILE")"
else
  ref="${1:-master}"
  target="$(git -C "$REPO_DIR" rev-parse --verify "$ref^{commit}")" || die "unknown ref: $ref"
  if [ "$ref" = "master" ] && [ -n "$(git -C "$REPO_DIR" status --porcelain)" ]; then
    log "note: the development checkout has uncommitted changes; they are NOT deployed"
  fi
fi

if [ "$target" = "$previous" ]; then
  log "live is already at $(git -C "$LIVE_DIR" rev-parse --short HEAD); rebuilding and restarting"
fi

log "moving live from $(git -C "$LIVE_DIR" rev-parse --short "$previous") to $(git -C "$LIVE_DIR" rev-parse --short "$target")"
git -C "$LIVE_DIR" checkout --quiet --detach "$target"

log "building (this takes a few minutes)"
if ! build_live > "$LIVE_DIR/.deploy-build.log" 2>&1; then
  log "build failed; see $LIVE_DIR/.deploy-build.log"
  log "restoring the previous commit and rebuilding it"
  git -C "$LIVE_DIR" checkout --quiet --detach "$previous"
  build_live > "$LIVE_DIR/.deploy-restore.log" 2>&1 \
    || die "restore build failed too; see $LIVE_DIR/.deploy-restore.log. The service keeps running until it restarts."
  die "deployment aborted; the service was not restarted"
fi

log "backing up the database"
"$HOME/.local/bin/paperclipai" db:backup > "$LIVE_DIR/.deploy-backup.log" 2>&1 \
  || die "database backup failed; see $LIVE_DIR/.deploy-backup.log. The service was not restarted."

printf '%s\n' "$previous" > "$PREVIOUS_FILE"

log "restarting the service (running agent runs are interrupted)"
launchctl kickstart -k "gui/$(id -u)/$SERVICE_LABEL"

for _ in $(seq 1 100); do
  sleep 3
  if body="$(curl -sf "$HEALTH_URL" 2>/dev/null)" && printf '%s' "$body" | grep -q "\"fullSha\":\"$target\""; then
    log "live and healthy at $(git -C "$LIVE_DIR" rev-parse --short "$target")"
    exit 0
  fi
done
die "service did not report healthy at $target within 5 minutes; check ~/.paperclip/instances/default/logs/service.err.log (roll back with: $0 --rollback)"

#!/usr/bin/env bash
# Activates an already loaded Paperclip image on the VPS. Streamed over SSH by
# the "Deploy to VPS" workflow ('bash -s' -- <tag>), so the server never holds
# a stale copy. Runs as the "paperclip" user in ~/app with rootless Docker.
#
# Usage: remote-deploy.sh <image-tag>
#        remote-deploy.sh --rollback   (start the previously live image again)
set -euo pipefail

APP_DIR="$HOME/app"
BACKUP_DIR="$HOME/backups"
KEEP_BACKUPS=5

log() { printf '[deploy] %s\n' "$*"; }
die() { printf '[deploy] ERROR: %s\n' "$*" >&2; exit 1; }

# A non-interactive SSH session has no user-session environment.
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DOCKER_HOST="unix://$XDG_RUNTIME_DIR/docker.sock"

cd "$APP_DIR" || die "$APP_DIR does not exist"
[ -f .env ] || die "$APP_DIR/.env is missing"
[ -f docker-compose.yml ] || die "$APP_DIR/docker-compose.yml is missing"

compose() { docker compose --env-file .env --env-file .image.env "$@"; }
live_tag() { sed -n 's/^PAPERCLIP_IMAGE_TAG=//p' .image.env 2>/dev/null || true; }
write_tag() { (umask 077; printf 'PAPERCLIP_IMAGE_TAG=%s\n' "$1" > .image.env.tmp); mv .image.env.tmp .image.env; }

previous="$(live_tag)"
if [ "${1:-}" = "--rollback" ]; then
  [ -f .image.previous ] || die "no previous release recorded"
  target="$(cat .image.previous)"
else
  target="${1:?usage: remote-deploy.sh <image-tag> | --rollback}"
fi
[[ "$target" =~ ^[A-Za-z0-9._-]+$ ]] || die "invalid image tag"
docker image inspect "paperclip:$target" > /dev/null 2>&1 || die "image paperclip:$target is not loaded on this server"

port="$(sed -n 's/^PAPERCLIP_PORT=//p' .env)"
health_url="http://127.0.0.1:${port:-3100}/api/health"

wait_healthy() {
  for _ in $(seq 1 100); do
    sleep 3
    if curl -sf -m 5 "$health_url" 2>/dev/null | grep -q '"status":"ok"'; then return 0; fi
  done
  return 1
}

# A new release may migrate the schema on start; keep a dump from before it.
if [ -n "$previous" ] && compose ps --status running --services 2>/dev/null | grep -qx db; then
  mkdir -p "$BACKUP_DIR"
  dump="$BACKUP_DIR/pre-deploy-$(date -u +%Y%m%dT%H%M%SZ)-$previous.dump"
  log "backing up the database"
  # This script arrives on stdin (ssh 'bash -s'); without </dev/null, exec reads
  # the rest of it and the deploy silently ends here with exit 0.
  (umask 077; compose exec -T db pg_dump -U paperclip -d paperclip --format=custom < /dev/null > "$dump.tmp") \
    || die "database backup failed; nothing was changed"
  mv "$dump.tmp" "$dump"
  ls -1t "$BACKUP_DIR"/pre-deploy-*.dump 2>/dev/null | tail -n +$((KEEP_BACKUPS + 1)) | xargs -r rm -f
fi

log "starting paperclip:$target (was: ${previous:-nothing})"
write_tag "$target"
compose up -d --remove-orphans

if wait_healthy; then
  if [ -n "$previous" ] && [ "$previous" != "$target" ]; then printf '%s\n' "$previous" > .image.previous; fi
  # Keep the live image and the one before it; drop the rest.
  keep="$(cat .image.previous 2>/dev/null || true)"
  docker images paperclip --format '{{.Tag}}' | while read -r tag; do
    [ "$tag" = "$target" ] || [ "$tag" = "$keep" ] || docker rmi "paperclip:$tag" > /dev/null 2>&1 || true
  done
  docker image prune -f > /dev/null 2>&1 || true
  log "live and healthy at paperclip:$target"
  exit 0
fi

log "paperclip:$target did not become healthy within 5 minutes"
compose logs --tail 60 server || true
if [ -n "$previous" ] && [ "$previous" != "$target" ]; then
  log "starting the previous image paperclip:$previous again"
  log "note: if the new release migrated the database, restore the pre-deploy dump before relying on it"
  write_tag "$previous"
  compose up -d --remove-orphans || true
fi
exit 1

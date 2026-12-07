#!/usr/bin/env node
// Free the plugin downloads that Claude Code and Codex keep inside every agent
// session directory of the local Paperclip instance.
//
// Each session has a private provider home. On first launch Claude Code clones
// its plugin marketplace into it and Codex downloads its curated plugin cache,
// about 30 MB each, and Paperclip never removes a session directory. These
// downloads are not session state: a provider recreates them when it starts in
// a home that lacks them, which is what happens on a session's first launch.
// Conversation history, session records and skills are left alone.
//
// A session is skipped while a running process refers to its directory, or
// when anything in it changed within the idle window.
//
// Usage: scripts/local/prune-session-caches.mjs [--apply] [--min-idle-hours N]
//   Without --apply nothing is deleted; the script only reports.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const idleIndex = args.indexOf("--min-idle-hours");
const minIdleHours = idleIndex >= 0 ? Number(args[idleIndex + 1]) : 24;
if (!Number.isFinite(minIdleHours) || minIdleHours < 0) {
  console.error("--min-idle-hours needs a number of hours, 0 or more");
  process.exit(2);
}

const paperclipHome = resolve(process.env.PAPERCLIP_HOME?.trim() || join(homedir(), ".paperclip"));
const instanceId = process.env.PAPERCLIP_INSTANCE_ID?.trim() || "default";
const runnerRoot = join(paperclipHome, "instances", instanceId, "runtime", "paperclip-runner");

/** Session directories and the regenerable directory inside each. */
const layouts = [
  { label: "claude", sessions: join(runnerRoot, "acpx", "acpx"), cache: ["claude-home", "plugins"] },
  { label: "codex", sessions: join(runnerRoot, "durable-sessions"), cache: ["codex-home", "plugins"] },
];

function listDirectories(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(directory, entry.name));
}

/** Size of a tree and its newest modification time, never following links. */
function measure(path, skip) {
  let bytes = 0;
  let newest = 0;
  const pending = [path];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === skip) continue;
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      continue;
    }
    newest = Math.max(newest, stat.mtimeMs);
    if (stat.isDirectory()) {
      for (const name of readdirSync(current)) pending.push(join(current, name));
    } else {
      bytes += stat.blocks * 512;
    }
  }
  return { bytes, newest };
}

// Command lines and environments of this user's processes. A live provider
// names its session directory in one of them (CLAUDE_CONFIG_DIR, CODEX_HOME,
// the runner's --state-dir or a sandbox rule).
let processes = "";
try {
  processes = execFileSync("ps", ["-axww", "-E", "-o", "command="], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
} catch (error) {
  console.error(`Could not list processes, so no session can be proven idle: ${error.message}`);
  process.exit(1);
}

const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const now = Date.now();
const totals = { freed: 0, pruned: 0, busy: 0, recent: 0, failed: 0 };

for (const layout of layouts) {
  for (const session of listDirectories(layout.sessions)) {
    const cache = join(session, ...layout.cache);
    if (!existsSync(cache) || lstatSync(cache).isSymbolicLink()) continue;
    const name = `${layout.label} ${session.slice(layout.sessions.length + 1, layout.sessions.length + 13)}`;
    if (processes.includes(session)) {
      totals.busy += 1;
      console.log(`skip  ${name}  in use by a running process`);
      continue;
    }
    const idleHours = (now - measure(session, cache).newest) / 3_600_000;
    if (idleHours < minIdleHours) {
      totals.recent += 1;
      console.log(`skip  ${name}  last change ${idleHours.toFixed(1)} h ago`);
      continue;
    }
    const { bytes } = measure(cache);
    if (apply) {
      try {
        rmSync(cache, { recursive: true, force: true });
      } catch (error) {
        totals.failed += 1;
        console.log(`fail  ${name}  ${error.message}`);
        continue;
      }
    }
    totals.freed += bytes;
    totals.pruned += 1;
    console.log(`${apply ? "freed" : "would free"}  ${name}  ${megabytes(bytes)}  (idle ${idleHours.toFixed(1)} h)`);
  }
}

console.log(
  `\n${apply ? "Freed" : "Would free"} ${megabytes(totals.freed)} from ${totals.pruned} session(s); ` +
    `skipped ${totals.busy} in use and ${totals.recent} changed within ${minIdleHours} h` +
    (totals.failed > 0 ? `; ${totals.failed} failed` : "") +
    (apply ? "." : ". Nothing was deleted; pass --apply to delete."),
);
process.exit(totals.failed > 0 ? 1 : 0);

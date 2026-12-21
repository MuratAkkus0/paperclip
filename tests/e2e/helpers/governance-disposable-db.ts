import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Resolves the connection string of the throwaway database that tests/e2e/start-e2e-server.ts wrote for this run,
 * and refuses anything else. Checks, all required:
 * - the config file is `<os.tmpdir()>/paperclip-e2e-home-<random>/instances/playwright-e2e/config.json`, the path
 *   playwright.config.ts creates with mkdtemp (a developer or live instance never lives there);
 * - the config describes a local_trusted, loopback server on the port the spec talks to (BASE_URL);
 * - the database is the embedded cluster on loopback, never a configured external database.
 * The spec additionally proves the database belongs to the server at BASE_URL by finding a company it just created
 * through the API (assertSameInstance) before seeding anything.
 */
export function resolveDisposableE2eDatabaseUrl(
  configPath: string | undefined, expectedPort: number, tmpDir: string = os.tmpdir(),
): string {
  if (!configPath || !fs.existsSync(configPath))
    throw new Error("PAPERCLIP_E2E_SERVER_CONFIG is not set: run through tests/e2e/playwright.config.ts");
  const resolved = fs.realpathSync(configPath);
  const relative = path.relative(fs.realpathSync(tmpDir), resolved).split(path.sep);
  if (relative.length !== 4 || !/^paperclip-e2e-home-[A-Za-z0-9]+$/.test(relative[0]!)
    || relative[1] !== "instances" || relative[2] !== "playwright-e2e" || relative[3] !== "config.json")
    throw new Error(`Refusing to seed: ${resolved} is not a temporary paperclip-e2e-home config created for this run`);
  const config = JSON.parse(fs.readFileSync(resolved, "utf8")) as {
    database?: { connectionString?: string };
    server?: { deploymentMode?: string; bind?: string; host?: string; port?: number };
  };
  const server = config.server;
  if (server?.deploymentMode !== "local_trusted" || server.bind !== "loopback" || server.host !== "127.0.0.1"
    || server.port !== expectedPort)
    throw new Error(`Refusing to seed: the e2e config does not describe the local_trusted loopback server on port ${expectedPort}`);
  const url = config.database?.connectionString;
  if (!url || !/^postgres:\/\/paperclip:paperclip@127\.0\.0\.1:\d+\/paperclip$/.test(url))
    throw new Error("Refusing to seed: the e2e config does not point at the disposable embedded database");
  return url;
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveDisposableE2eDatabaseUrl } from "../../../tests/e2e/helpers/governance-disposable-db.js";

const EMBEDDED = "postgres://paperclip:paperclip@127.0.0.1:54329/paperclip";

describe("governance e2e disposable database guard", () => {
  let tmp: string;

  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "governance-e2e-guard-")); });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  function writeConfig(relative: string, overrides: { url?: string; server?: Record<string, unknown> } = {}) {
    const file = path.join(tmp, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      database: { mode: "postgres", connectionString: overrides.url ?? EMBEDDED },
      server: { deploymentMode: "local_trusted", bind: "loopback", host: "127.0.0.1", port: 3199, ...overrides.server },
    }));
    return file;
  }

  const runConfig = "paperclip-e2e-home-AbC123/instances/playwright-e2e/config.json";

  it("accepts the temporary run config for the e2e port", () => {
    expect(resolveDisposableE2eDatabaseUrl(writeConfig(runConfig), 3199, tmp)).toBe(EMBEDDED);
  });

  it("refuses a missing config", () => {
    expect(() => resolveDisposableE2eDatabaseUrl(undefined, 3199, tmp)).toThrow(/PAPERCLIP_E2E_SERVER_CONFIG/);
    expect(() => resolveDisposableE2eDatabaseUrl(path.join(tmp, "nope.json"), 3199, tmp)).toThrow(/PAPERCLIP_E2E_SERVER_CONFIG/);
  });

  it("refuses a default-shaped embedded database that lives outside a temporary e2e home", () => {
    // Same connection string shape as a developer or live instance (~/.paperclip/instances/default/config.json).
    for (const relative of [
      ".paperclip/instances/default/config.json",
      "paperclip-e2e-home-AbC123/instances/default/config.json",
      "paperclip-live/instances/playwright-e2e/config.json",
      "paperclip-e2e-home-AbC123/nested/instances/playwright-e2e/config.json",
    ]) {
      expect(() => resolveDisposableE2eDatabaseUrl(writeConfig(relative), 3199, tmp), relative).toThrow(/Refusing to seed/);
    }
  });

  it("refuses a temporary e2e home outside the system temporary directory", () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "governance-e2e-guard-other-"));
    try {
      expect(() => resolveDisposableE2eDatabaseUrl(writeConfig(runConfig), 3199, elsewhere)).toThrow(/Refusing to seed/);
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("refuses a config for another server or deployment mode", () => {
    expect(() => resolveDisposableE2eDatabaseUrl(writeConfig(runConfig, { server: { port: 3100 } }), 3199, tmp)).toThrow(/port 3199/);
    expect(() => resolveDisposableE2eDatabaseUrl(writeConfig(runConfig, { server: { deploymentMode: "authenticated" } }), 3199, tmp))
      .toThrow(/local_trusted/);
    expect(() => resolveDisposableE2eDatabaseUrl(writeConfig(runConfig, { server: { bind: "lan" } }), 3199, tmp)).toThrow(/loopback/);
  });

  it("refuses an external database", () => {
    for (const url of ["postgres://paperclip:paperclip@db.example.com:5432/paperclip", "postgres://admin:secret@127.0.0.1:5432/paperclip"]) {
      expect(() => resolveDisposableE2eDatabaseUrl(writeConfig(runConfig, { url }), 3199, tmp)).toThrow(/disposable embedded database/);
    }
  });
});

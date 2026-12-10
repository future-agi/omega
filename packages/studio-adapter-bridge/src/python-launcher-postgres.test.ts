// The explicit bridge.command launcher builds the Python child's environment from an allowlist. The Postgres backend's hand-off
// (the PATH of the child's own role's URI file) must pass through it, or a Postgres-configured host silently runs the child on
// SQLite. The host's admin and key paths, and every other OMEGA_* name, must not.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const LAUNCHER = fileURLToPath(new URL("../dist/runtimes.js", import.meta.url));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** A project whose .venv python is a stand-in that records the environment names and values it was started with. */
function project(): { root: string; record: string } {
  const root = mkdtempSync(path.join(tmpdir(), "bridge-launcher-pg-"));
  roots.push(root);
  mkdirSync(path.join(root, ".venv", "bin"), { recursive: true });
  const record = path.join(root, "child-env");
  const python = path.join(root, ".venv", "bin", "python");
  writeFileSync(python, `#!/bin/sh\nenv > "${record}"\n`);
  chmodSync(python, 0o700);
  return { root, record };
}

function launch(root: string, extra: Record<string, string>): void {
  const result = spawnSync(process.execPath, [LAUNCHER], {
    cwd: root, encoding: "utf8", timeout: 30_000,
    env: { PATH: process.env.PATH ?? "", OMEGA_BRIDGE_PORT: "1", OMEGA_BRIDGE_TOKEN: "token", OMEGA_BRIDGE_DATA: root, OMEGA_BRIDGE_PROTOCOL: "omega-bridge/1", ...extra }
  });
  expect(result.status, result.stderr).toBe(0);
}

describe("launcher: the Postgres hand-off reaches the Python child", () => {
  it("LAUNCHER-PASSES-THE-CHILD-URI-PATH: OMEGA_BRIDGE_POSTGRES_URI_PATH arrives with its value", () => {
    const { root, record } = project();
    launch(root, { OMEGA_BRIDGE_POSTGRES_URI_PATH: "/run/child/uri" });
    expect(readFileSync(record, "utf8").split("\n")).toContain("OMEGA_BRIDGE_POSTGRES_URI_PATH=/run/child/uri");
  });

  it("LAUNCHER-KEEPS-HOST-INPUTS-OUT: the admin path, the key path and other OMEGA_* names stay behind", () => {
    const { root, record } = project();
    launch(root, {
      OMEGA_BRIDGE_POSTGRES_URI_PATH: "/run/child/uri", OMEGA_BRIDGE_POSTGRES_ADMIN_URI_PATH: "/host/admin.uri",
      OMEGA_BRIDGE_POSTGRES_KEY_PATH: "/host/key", OMEGA_BRIDGE_POSTGRES_PYTHON: "/host/python", OMEGA_SOMETHING_ELSE: "x"
    });
    const names = readFileSync(record, "utf8").split("\n").map(line => line.split("=")[0]);
    expect(names.filter(name => /^OMEGA_/.test(name)).sort())
      .toEqual(["OMEGA_BRIDGE_DATA", "OMEGA_BRIDGE_PORT", "OMEGA_BRIDGE_POSTGRES_URI_PATH", "OMEGA_BRIDGE_PROTOCOL", "OMEGA_BRIDGE_TOKEN"]);
  });

  it("LAUNCHER-WITHOUT-HAND-OFF: no URI path is invented", () => {
    const { root, record } = project();
    launch(root, {});
    expect(readFileSync(record, "utf8")).not.toContain("OMEGA_BRIDGE_POSTGRES_URI_PATH");
  });
});

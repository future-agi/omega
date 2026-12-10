import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const LAUNCHER = fileURLToPath(new URL("../dist/runtimes.js", import.meta.url));
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

// The launcher starts the Python bootstrap with a filtered environment. A stub interpreter in the project's .venv
// prints the variables it received, so the test sees exactly what the Python child would.
function childEnvironment(environment: Record<string, string>): Record<string, string> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-runtimes-env-"));
  roots.push(root);
  mkdirSync(path.join(root, ".venv/bin"), { recursive: true });
  const stub = path.join(root, ".venv/bin/python");
  writeFileSync(stub, "#!/bin/sh\nenv | grep '^OMEGA_' | sort\n");
  chmodSync(stub, 0o755);
  const result = spawnSync(process.execPath, [LAUNCHER], { cwd: root, env: { PATH: process.env.PATH ?? "/usr/bin", ...environment }, encoding: "utf8" });
  expect(result.status).toBe(0);
  return Object.fromEntries(result.stdout.split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
}

describe("the bridge.command launcher", () => {
  it("passes the host's serde decision to the Python child, and no other OMEGA_ name", () => {
    for (const value of ["0", "1"]) {
      const seen = childEnvironment({ OMEGA_BRIDGE_SERDE_RESTRICTED: value, OMEGA_BRIDGE_PORT: "1", OMEGA_PROJECT_SECRET: "x" });
      expect(seen).toEqual({ OMEGA_BRIDGE_SERDE_RESTRICTED: value, OMEGA_BRIDGE_PORT: "1" });
    }
  });
});

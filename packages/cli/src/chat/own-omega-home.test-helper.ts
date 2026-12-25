import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "vitest";

/**
 * Gives every test of a file an Omega home of its own, in a temporary directory that is removed after the test. A chat
 * that is started without an `env` reads and writes the Omega home of `process.env`, so without this it uses the one of
 * the person who runs the tests. The home does not exist yet, as before a first launch.
 */
export function useOwnOmegaHome(): void {
  let root = "";
  let before: { readonly home: string | undefined; readonly brain: string | undefined };
  beforeEach(() => {
    before = { home: process.env.OMEGA_HOME, brain: process.env.OMEGA_BRAIN_DIR };
    root = mkdtempSync(path.join(tmpdir(), "omega-own-home-"));
    process.env.OMEGA_HOME = path.join(root, "home");
    delete process.env.OMEGA_BRAIN_DIR;
  });
  afterEach(() => {
    restore("OMEGA_HOME", before.home);
    restore("OMEGA_BRAIN_DIR", before.brain);
    rmSync(root, { recursive: true, force: true });
  });
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

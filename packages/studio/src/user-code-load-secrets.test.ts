// These tests drive native, built Studio/core in a fresh Node process, not a second Vite registry.
// Build the tested tree's normal workspace dependencies and Studio first; missing dist is a failure,
// never a skip. Historical RED names below are GUARDs on e2-green; only S1 is a new r6 RED.
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, it } from "vitest";

const run = promisify(execFile);
const fixture = fileURLToPath(new URL("./user-code-load-secrets.fixture.mjs", import.meta.url));
const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("KI09 user-code-load secret custody (native built tree)", () => {
  for (const name of [
    "RA isolation GUARD",
    "RA manifest registration RED",
    "RE1 worker-host registration RED",
    "RE1 in-process project GUARD",
    "RE1 in-process fixture GUARD",
    "RE1 startup cleanup GUARD",
    "G1 session history RED",
    "G1 pre-import session replay RED",
    "RG1 system wire RED",
    "RG1 composed user wire RED",
    "RG1 genuine user wire GUARD",
    "H2 session rotate forget reload wire RED",
    "H2 manifest rotation reload wire RED",
    "H2 crash restart history wire RED",
    "S1 pending call shutdown continuation wire RED"
  ]) {
    it(name, async () => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "ki09-user-load-"));
      directories.push(directory);
      // No ambient credential, preload, proxy, tracing or provider configuration is inherited. This is
      // the test's ordinary hermetic environment, not a product switch or a different RED/FIX recipe.
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? "", HOME: directory, TMPDIR: directory, TEMP: directory, TMP: directory,
        ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot })
      };
      await run(process.execPath, [fixture, name, directory], {
        cwd: directory, env, timeout: 40_000, maxBuffer: 4 * 1024 * 1024
      });
    }, 45_000);
  }
});

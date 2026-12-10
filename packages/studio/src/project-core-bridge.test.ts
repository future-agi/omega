// Native built-worker tests. The same driver is delivered for the real packed profile; these are
// EMULATED early signals, not a claim about an unexecuted installed bundle.
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const studio = fileURLToPath(new URL("../", import.meta.url));
const driver = fileURLToPath(new URL("../scripts/ki09-g1-packed-layout-red.mjs", import.meta.url));
const resolverFixture = fileURLToPath(new URL("./project-core-resolver.fixture.mjs", import.meta.url));
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function scratch() {
  const directory = await mkdtemp(path.join(studio, ".ki09-project-core-"));
  directories.push(directory);
  return directory;
}
function env(home: string): NodeJS.ProcessEnv {
  return Object.assign(Object.create(null), {
    PATH: process.env.PATH ?? "", HOME: home, TMPDIR: home, TMP: home, TEMP: home,
    ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot })
  });
}
describe("project core pre-import bridge (EMULATED; distinct published copies)", () => {
  for (const name of ["esm", "cjs", "reload-history", "monorepo", "alias", "old-core", "user-control", "unregistered-control"]) {
    it(name, async () => {
      const directory = await scratch();
      const { stdout } = await run(process.execPath, [driver, "--layout", "emulated", "--case", name, "--work-dir", directory], {
        cwd: directory, env: env(directory), timeout: 90_000, maxBuffer: 1024 * 1024
      });
      expect(JSON.parse(stdout.trim())).toEqual({
        case: name, layout: "emulated", topology: name === "old-core" ? "old-published-core" : "distinct-published-copy",
        status: "PASS", phase: "oracle", certifying: false
      });
    }, 95_000);
  }
});
describe("project core pre-import bridge (EMULATED; same-instance workspace reuse)", () => {
  for (const name of ["workspace-esm", "workspace-reload-history"]) {
    it(name, async () => {
      const directory = await scratch();
      const { stdout } = await run(process.execPath, [driver, "--layout", "emulated", "--case", name, "--work-dir", directory], {
        cwd: directory, env: env(directory), timeout: 90_000, maxBuffer: 1024 * 1024
      });
      expect(JSON.parse(stdout.trim())).toEqual({
        case: name, layout: "emulated", topology: "same-instance-workspace-reuse",
        status: "PASS", phase: "oracle", certifying: false
      });
    }, 95_000);
  }
});
describe("project core resolver admission and export boundary", () => {
  for (const name of ["admission", "normalization", "symlink", "exports", "alias", "lookalike", "walk", "held-user"]) {
    it(name, async () => {
      const directory = await scratch();
      await run(process.execPath, [resolverFixture, name, directory], {
        cwd: directory, env: env(directory), timeout: 25_000, maxBuffer: 1024 * 1024
      });
    }, 30_000);
  }
});

// C5 controls for later execution on the ordinary built checkout. No protected case is replaced.
// Same-instance namespace assertions and distinct published-link controls are separately labeled.
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const studio = fileURLToPath(new URL("../", import.meta.url));
const fixture = fileURLToPath(new URL("./project-core-c5-topology.fixture.mjs", import.meta.url));
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
const cases = [
  ["workspace-root", "same-instance-workspace-reuse"],
  ["workspace-nested", "same-instance-workspace-reuse"],
  ["pnpm-positive", "distinct-published-link"],
  ["pnpm-alias", "distinct-published-link"],
  ["external-package", "unadmitted-candidate"],
  ["multi-hop-reentry", "unadmitted-candidate"],
  ["pnpm-root-escape", "unadmitted-candidate"],
  ["manifest-escape", "unadmitted-candidate"],
  ["export-escape", "unadmitted-candidate"],
  ["planted-workspace-copy", "unadmitted-candidate"]
] as const;

describe("C5 genuine links and exact trusted namespace reuse", () => {
  for (const [name, topology] of cases) {
    it(`${topology}: ${name}`, async () => {
      const directory = await mkdtemp(path.join(studio, ".g1-c5-topology-"));
      directories.push(directory);
      const env: NodeJS.ProcessEnv = Object.assign(Object.create(null), {
        PATH: process.env.PATH ?? "", HOME: directory, TMPDIR: directory, TMP: directory, TEMP: directory,
        ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot })
      });
      const { stdout } = await run(process.execPath, [fixture, name, directory], {
        cwd: directory, env, timeout: 45_000, maxBuffer: 1024 * 1024
      });
      expect(JSON.parse(stdout.trim())).toEqual({
        case: name, topology, status: "PASS", controlPassed: true, certifying: false
      });
    }, 50_000);
  }
});

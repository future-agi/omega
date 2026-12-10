// Native workspace reuse is a required positive, not a skipped/inverted guard.
// case-variant-insensitive is explicitly NOT_RUN on a case-sensitive scratch volume, never PASS/RED.
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const studio = fileURLToPath(new URL("../", import.meta.url));
const fixture = fileURLToPath(new URL("./project-core-links.fixture.mjs", import.meta.url));
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
const cases = [
  "confined-pnpm", "trusted-workspace-link", "direct-alias", "external-package", "multi-hop-reentry",
  "pnpm-root-escape", "manifest-escape", "export-escape", "mixed-case-export", "pnpm-manifest-alias",
  "embedded-workspace-refused", "alias-name", "above-root-store", "two-hop-link",
  "inner-coordinate-changing", "extra-peer-suffix", "case-variant-insensitive", "symlink-loop",
  "workspace-different-instance", "published-workspace-different-instance", "published-embedded-workspace-refused",
  "published-native-workspace-link", "origin-native", "origin-simulated-bundle", "origin-resolve-throws",
  "origin-resolve-nonfile", "origin-resolve-missing", "origin-nonfile-parent"
] as const;

describe("project-core genuine-link obligations and escape guards", () => {
  for (const name of cases) {
    it(name, async (context) => {
      const directory = await mkdtemp(path.join(studio, ".g1-links-"));
      directories.push(directory);
      const env: NodeJS.ProcessEnv = Object.assign(Object.create(null), {
        PATH: process.env.PATH ?? "", HOME: directory, TMPDIR: directory, TMP: directory, TEMP: directory,
        ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot })
      });
      const vmFlags = ["origin-resolve-throws", "origin-resolve-nonfile", "origin-resolve-missing", "origin-nonfile-parent"].includes(name)
        ? ["--experimental-vm-modules"] : [];
      const { stdout } = await run(process.execPath, [...vmFlags, fixture, name, directory], {
        cwd: directory, env, timeout: 90_000, maxBuffer: 1024 * 1024
      });
      const result: unknown = JSON.parse(stdout.trim());
      if (name === "case-variant-insensitive" && result !== null && typeof result === "object" &&
          "status" in result && result.status === "NOT_RUN") {
        const notRun = {
          case: name, status: "NOT_RUN", reason: "setup-case-insensitive-volume-required",
          kind: "local-links-worker-control", certifying: false
        };
        expect(result).toEqual(notRun);
        expect(stdout.trim()).toBe(JSON.stringify(notRun));
        // Visible execution-accounting record plus a skipped test with the same reason. This is an
        // unfulfilled platform obligation, not a normal successful it or a product refusal result.
        console.info("LOCAL_G1_NOT_RUN " + JSON.stringify(notRun));
        context.skip(notRun.reason);
        return;
      }
      expect(result).toEqual({
        case: name, status: "PASS", kind: "local-links-worker-control", certifying: false
      });
    }, 95_000);
  }
});

// Native built-tree entry-admission and real-worker regressions for G1-F05 only.
// Build the tested tree's normal dependencies and Studio first. Missing dist is a setup failure,
// never a skip or the named RED. No existing bridge fixture or loader is replaced.
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const fixture = fileURLToPath(new URL("./project-core-entry-isolation.fixture.mjs", import.meta.url));
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

const cases = [
  ["admission-regular", "GUARD"],
  ["admission-directory", "RED"],
  ["admission-root-directory", "RED"],
  ["admission-missing", "GUARD"],
  ["outside-file", "GUARD"],
  ["outside-directory", "GUARD"],
  ["outside-file-link", "GUARD"],
  ["outside-directory-link", "GUARD"],
  ["worker-valid-only", "GUARD"],
  ["worker-directory-first", "RED"],
  ["worker-directory-last", "RED"],
  ["worker-missing", "GUARD"],
  ["worker-outside-directory", "GUARD"]
] as const;

describe("G1-F05 contained non-file entry isolation (native built tree)", () => {
  for (const [name, kind] of cases) {
    it(`${name} ${kind}`, async () => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "studio-entry-isolation-"));
      directories.push(directory);
      // Ordinary hermetic test environment, identical on RED/FIX. No credentials, preload,
      // loader flags, provider configuration or product switches are inherited from the shell.
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? "", HOME: directory, TMPDIR: directory, TMP: directory, TEMP: directory,
        ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot })
      };
      let stdout: string;
      try {
        ({ stdout } = await run(process.execPath, [fixture, name, directory], {
          cwd: directory, env, timeout: 135_000, maxBuffer: 1024 * 1024
        }));
      } catch (error: unknown) {
        const setupFailure = new Error("LOCAL_G1_SETUP_OR_TRANSPORT_FAILURE");
        if (error === null || typeof error !== "object") throw setupFailure;
        const failure = error as Record<string, unknown>;
        // Native timeout/kill failures set killed/signal; maxBuffer uses a nonnumeric code.
        if (failure.code !== 1 || failure.signal !== null || failure.killed !== false ||
            (failure.timedOut !== undefined && failure.timedOut !== false) ||
            (failure.timeout !== undefined && failure.timeout !== false) ||
            (failure.maxBuffer !== undefined && failure.maxBuffer !== false) ||
            typeof failure.stdout !== "string") throw setupFailure;
        const expectedPhases: Partial<Record<(typeof cases)[number][0], string>> = {
          "admission-directory": "directory-admission-regression",
          "admission-root-directory": "directory-admission-regression",
          "worker-directory-first": "directory-worker-regression",
          "worker-directory-last": "directory-worker-regression"
        };
        const phase = expectedPhases[name];
        const lines = failure.stdout.trim().split("\n");
        if (kind !== "RED" || phase === undefined || lines.length !== 2) throw setupFailure;
        const controlLine = lines[0] ?? "";
        const terminal = lines[1] ?? "";
        let control: unknown;
        let result: unknown;
        try {
          control = JSON.parse(controlLine);
          result = JSON.parse(terminal);
        } catch {
          throw setupFailure;
        }
        // Validate flat schemas before stringify; then reject noncanonical/duplicate keys.
        const matches = (value: unknown, expected: Record<string, unknown>, line: string): boolean =>
          value !== null && typeof value === "object" && !Array.isArray(value) &&
          Object.keys(value).length === Object.keys(expected).length &&
          Object.entries(expected).every(([key, expectedValue]) =>
            Object.prototype.hasOwnProperty.call(value, key) &&
            (value as Record<string, unknown>)[key] === expectedValue) &&
          JSON.stringify(value) === line;
        const expected = {
          case: name, status: "FAIL", phase, controlPassed: true, namedRedObserved: true,
          code: "ERR_OMEGA_MODULE_SCOPE", message: "Studio refused project-core entry admission."
        };
        if (!matches(control, { case: name, stage: "valid-only-control", status: "PASS" }, controlLine) ||
            !matches(result, expected, terminal)) throw setupFailure;
        // Forward only fixed, allowlisted values; never the child error, stderr or raw stdout.
        throw new Error(`LOCAL_G1_FIXTURE_RESULT ${JSON.stringify(expected)}`);
      }
      expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}")).toMatchObject({
        case: name, status: "PASS", controlPassed: true
      });
    }, 140_000);
  }
});

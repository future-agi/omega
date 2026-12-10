// Requires the ordinary built Studio worker and dependency closure. These are local source
// regression controls, not C3/C5, provider masking, or installed/packed acceptance evidence.
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const studio = fileURLToPath(new URL("../", import.meta.url));
const fixture = fileURLToPath(new URL("./project-core-export-rules.fixture.mjs", import.meta.url));
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
const cases = [
  "positive", "case-preserving-lookalike",
  "mixed-title", "mixed-upper", "mixed-nested",
  "legacy-dot-skip", "legacy-dot-entry-use", "legacy-top-skip", "legacy-top-entry-use", "object-old-core",
  "unsafe-dot-traversal", "unsafe-dot-outside", "unsafe-dot-dot", "unsafe-dot-empty",
  "unsafe-dot-backslash", "unsafe-dot-percent", "unsafe-dot-query", "unsafe-dot-fragment",
  "unsafe-dot-lowercase", "unsafe-dot-mixed", "unsafe-dot-relative",
  "unsafe-top-traversal", "unsafe-top-mixed",
  "unsafe-import-traversal", "unsafe-import-dot", "unsafe-import-empty", "unsafe-import-backslash",
  "unsafe-import-percent", "unsafe-import-query", "unsafe-import-fragment", "unsafe-import-lowercase",
  "topology-symlink", "topology-manifest-symlink", "topology-directory", "topology-missing",
  "malformed-array", "malformed-null", "malformed-number", "malformed-boolean", "malformed-import-array", "malformed-json",
  "legacy-top-two-dot-file-skip", "legacy-dot-two-dot-file-skip",
  "legacy-top-two-dot-directory-skip", "legacy-dot-two-dot-directory-skip",
  "import-two-dot-file", "import-two-dot-directory",
  "contained-link-top", "contained-link-dot", "contained-link-import",
  "escape-top-parent-file", "escape-dot-parent-file", "escape-import-parent-file",
  "escape-top-sibling-file", "escape-dot-sibling-file", "escape-import-sibling-file",
  "escape-top-prefix-collision", "escape-dot-prefix-collision", "escape-import-prefix-collision",
  "escape-top-parent-directory", "escape-dot-parent-directory", "escape-import-parent-directory"
] as const;

// Diagnostics for these six syntax GUARDs only, not new accepted RED outcomes. Every forwarded
// result still fails the test. Never forward native exception text, paths, stderr or raw stdout.
const guardFailureCodes = [
  "fixture-setup-or-runtime", "noncanonical-setup-root", "recorder-file-missing", "recorder-liveness",
  "positive-bridge-load", "ordinary-entry-load", "positive-registration-before-entry", "positive-disclosure",
  "worker-ready-timeout", "worker-close-timeout", "worker-cleanup-failed", "worker-load-setup",
  "refused-target-or-entry-executed", "typed-dependency-refusal-missing", "unsafe-target-treated-as-old-core"
] as const;

describe("project-core local export rules through the built worker", () => {
  for (const name of cases) {
    it(name, async () => {
      // In-package scratch keeps the ordinary built dependency closure available. The driver
      // canonically resolves this directory and shadows only the unrelated workspace fallback.
      const directory = await mkdtemp(path.join(studio, ".g1-export-rules-"));
      directories.push(directory);
      const env: NodeJS.ProcessEnv = Object.assign(Object.create(null), {
        PATH: process.env.PATH ?? "", HOME: directory, TMPDIR: directory, TMP: directory, TEMP: directory,
        ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot })
      });
      let stdout: string;
      try {
        ({ stdout } = await run(process.execPath, [fixture, name, directory], {
          cwd: directory, env, timeout: 90_000, maxBuffer: 1024 * 1024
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
        const expectedCodes: Partial<Record<(typeof cases)[number], string | readonly string[]>> = {
          "mixed-title": "refused-target-or-entry-executed",
          "mixed-upper": "refused-target-or-entry-executed",
          "mixed-nested": "refused-target-or-entry-executed",
          "legacy-dot-skip": "legacy-load-refused",
          "legacy-dot-entry-use": "legacy-load-refused",
          "unsafe-top-traversal": "refused-target-or-entry-executed",
          "unsafe-top-mixed": "refused-target-or-entry-executed",
          "unsafe-dot-backslash": guardFailureCodes,
          "unsafe-dot-query": guardFailureCodes,
          "unsafe-dot-fragment": guardFailureCodes,
          "unsafe-import-backslash": guardFailureCodes,
          "unsafe-import-query": guardFailureCodes,
          "unsafe-import-fragment": guardFailureCodes,
          "legacy-dot-two-dot-file-skip": "contained-target-refused",
          "legacy-dot-two-dot-directory-skip": "contained-target-refused",
          "import-two-dot-file": "contained-target-refused",
          "import-two-dot-directory": "contained-target-refused",
          "contained-link-dot": "contained-target-refused",
          "contained-link-import": "contained-target-refused",
          "escape-top-parent-file": "refused-target-or-entry-executed",
          "escape-top-sibling-file": "refused-target-or-entry-executed",
          "escape-top-prefix-collision": "refused-target-or-entry-executed",
          "escape-top-parent-directory": "refused-target-or-entry-executed"
        };
        const allowedCodes = expectedCodes[name];
        const lines = failure.stdout.trim().split("\n");
        if (allowedCodes === undefined || lines.length !== 1) throw setupFailure;
        const terminal = lines[0] ?? "";
        let result: unknown;
        try {
          result = JSON.parse(terminal);
        } catch {
          throw setupFailure;
        }
        if (result === null || typeof result !== "object" || Array.isArray(result)) throw setupFailure;
        const code = (typeof allowedCodes === "string" ? [allowedCodes] : allowedCodes)
          .find((allowed) => allowed === (result as Record<string, unknown>)["code"]);
        if (code === undefined) throw setupFailure;
        const expected = { case: name, status: "FAIL", code, certifying: false };
        // Validate the flat schema before stringify; then reject noncanonical/duplicate keys.
        if (Object.keys(result).length !== Object.keys(expected).length ||
            !Object.entries(expected).every(([key, value]) =>
              Object.prototype.hasOwnProperty.call(result, key) &&
              (result as Record<string, unknown>)[key] === value) ||
            JSON.stringify(result) !== terminal) throw setupFailure;
        // Forward only fixed, allowlisted values; never the child error, stderr or raw stdout.
        throw new Error(`LOCAL_G1_FIXTURE_RESULT ${JSON.stringify(expected)}`);
      }
      expect(JSON.parse(stdout.trim())).toEqual({
        case: name, status: "PASS", kind: "local-export-worker-control", certifying: false
      });
    }, 95_000);
  }
});

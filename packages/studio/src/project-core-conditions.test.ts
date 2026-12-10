// Requires the ordinary CLI bundled worker built from the same subject. Missing builds/early exits
// are setup failures, never RED. These controls are non-certifying and do not start a provider.
// B2 refuses executable conditions/preloads at launch, including formerly inert conditions;
// the fixture checks the exact code/stage/source/option and zero forks, not a worker crash.
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const studio = fileURLToPath(new URL("../", import.meta.url));
const fixture = fileURLToPath(new URL("./project-core-conditions.fixture.mjs", import.meta.url));
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
const cases: readonly { name: string; flags: readonly string[]; nodeOptions?: string }[] = [
  { name: "types-active", flags: ["--conditions=types"] },
  { name: "shorthand-types-active", flags: ["--conditions=types"] },
  { name: "shorthand-types-inactive", flags: [] },
  { name: "shorthand-types-env", flags: [], nodeOptions: "--conditions=types" },
  { name: "shorthand-missing-startup", flags: [] },
  { name: "shorthand-unsupported-startup", flags: ["--preserve-symlinks"] },
  { name: "shorthand-default-only", flags: [] },
  { name: "shorthand-empty", flags: [] },
  { name: "shorthand-mixed-map", flags: [] },
  { name: "types-short", flags: ["-C", "types"] },
  { name: "types-env", flags: [], nodeOptions: "--conditions=types" },
  { name: "types-repeated", flags: ["--conditions=probe", "--conditions", "types"] },
  { name: "types-comma-inactive", flags: ["--conditions=types,probe"] },
  { name: "startup-node-options-types-cleared", flags: [], nodeOptions: "--conditions=types" },
  { name: "types-inactive", flags: [] },
  { name: "types-after-import", flags: ["--conditions=types"] },
  { name: "types-same-target", flags: ["--conditions=types"] },
  { name: "custom-earlier", flags: ["--conditions=probe"] },
  { name: "custom-inactive-earlier", flags: [] },
  { name: "default-earlier", flags: [] },
  { name: "node-earlier", flags: [] },
  { name: "preserve-symlinks", flags: ["--preserve-symlinks"] },
  { name: "preload-unsupported", flags: ["--import=data:text/javascript,export%20%7B%7D"] },
  { name: "missing-startup", flags: [] },
  { name: "integer-condition-key", flags: [] },
  { name: "launcher-exec-types", flags: [] },
  { name: "launcher-node-options-types", flags: [] },
  { name: "launcher-preload-clears-startup", flags: [] },
  { name: "launcher-preserve-env", flags: [] },
  { name: "launcher-native-positive", flags: [] },
  // Resolution-neutral runtime flags (heap/stack sizes, warnings, unhandled rejections) are admitted, each named exactly.
  { name: "heap-exec-admitted", flags: ["--max-old-space-size=4096"] },
  { name: "heap-env-admitted", flags: [], nodeOptions: "--max-old-space-size=4096" },
  { name: "stack-exec-admitted", flags: ["--stack-size=984"] },
  { name: "dns-exec-admitted", flags: ["--dns-result-order=verbatim"] },
  { name: "dns-env-admitted", flags: [], nodeOptions: "--dns-result-order=ipv4first" },
  { name: "neutral-flags-admitted", flags: ["--unhandled-rejections=warn-with-error-code", "--no-deprecation", "--trace-deprecation", "--trace-uncaught",
    "--max-semi-space-size=16", "--max-http-header-size=16384"] },
  { name: "neutral-env-admitted", flags: [], nodeOptions: "--max-semi-space-size=16 --unhandled-rejections=strict --max-http-header-size=16384" },
  // B2 canonicalizes this raw spelling at fork. The fixture deliberately replays the ORIGINAL
  // noncanonical token only in the G1 descriptor and still requires G1's exact-spelling refusal.
  // It separately checks that the real fork input was --max-old-space-size=4096.
  { name: "unlisted-spelling-refused", flags: ["--max_old_space_size=4096"] },
  // A named flag whose VALUE breaks its grammar is refused. These state the value only in the parent's startup descriptor
  // (the fixture does not ask Node to start with it), which is exactly what G1 reads.
  { name: "grammar-zero-refused", flags: [] },
  { name: "grammar-unit-refused", flags: [] },
  { name: "grammar-boolean-value-refused", flags: [] },
  { name: "grammar-mode-refused", flags: [] },
  { name: "grammar-dropped-flag-refused", flags: [] }
];

describe("project-core native startup condition refusal", () => {
  for (const one of cases) {
    it(one.name, async () => {
      const directory = await mkdtemp(path.join(studio, ".g1-conditions-"));
      directories.push(directory);
      const env: NodeJS.ProcessEnv = Object.assign(Object.create(null), {
        PATH: process.env.PATH ?? "", HOME: directory, TMPDIR: directory, TMP: directory, TEMP: directory,
        ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }),
        ...(one.nodeOptions === undefined ? {} : { NODE_OPTIONS: one.nodeOptions })
      });
      const { stdout } = await run(process.execPath, [...one.flags, fixture, one.name, directory], {
        cwd: directory, env, timeout: 90_000, maxBuffer: 1024 * 1024
      });
      expect(JSON.parse(stdout.trim())).toEqual({
        case: one.name, status: "PASS", kind: "local-conditions-worker-control", certifying: false
      });
    }, 95_000);
  }
});

describe("project-core native syntax controls (not worker refusal)", () => {
  it("types-short-equals: native startup rejects -C=types", async () => {
    const directory = await mkdtemp(path.join(studio, ".g1-conditions-"));
    directories.push(directory);
    const env: NodeJS.ProcessEnv = Object.assign(Object.create(null), {
      PATH: process.env.PATH ?? "", HOME: directory, TMPDIR: directory, TMP: directory, TEMP: directory,
      ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot })
    });
    let caught: unknown;
    try {
      await run(process.execPath, ["-C=types", fixture, "types-short-equals", directory], {
        cwd: directory, env, timeout: 90_000, maxBuffer: 1024 * 1024
      });
    } catch (error: unknown) { caught = error; }
    // Node must reject the option before fixture entry. A timeout, signal, fixture FAIL or arbitrary
    // nonzero status is NOT this control, and no ModuleScopeError/product refusal is claimed.
    expect(caught !== null && typeof caught === "object").toBe(true);
    const failure = caught as Record<string, unknown>;
    expect(failure.code === 9 && failure.signal === null && failure.killed === false).toBe(true);
    expect(failure.stdout === "").toBe(true);
    expect(typeof failure.stderr === "string" && /^[^\r\n]*: bad option: -C=types\r?\n?$/.test(failure.stderr)).toBe(true);
    console.info("LOCAL_G1_NATIVE_SYNTAX_RESULT " + JSON.stringify({
      case: "types-short-equals", status: "NATIVE_STARTUP_REJECTED", code: 9,
      diagnostic: "bad-option", workerRefusal: "NOT_RUN", certifying: false
    }));
  }, 95_000);
});

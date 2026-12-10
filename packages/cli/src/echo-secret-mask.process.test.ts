// The real bin, from dist, in an empty directory with a bare environment: a key typed where a subcommand, shell or
// option value belongs is not printed back. Standard error is masked on the way out (runMain in cli-main.ts); the
// stdout refusals of runs, learn, hub, plugin and audit mask the word they quote. Ordinary words still print.
// No fixture value reaches this suite's own output. Test names name the surface, never the value, and
// every check is a boolean with a fixed message, so neither a passing nor a failing run prints a key, a token or the
// command output that might hold one.
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/index.js");
const KEY = "sk-proj-Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4Gf6Js0A";
/** No known prefix: core's redactor leaves it; the stdout refusals mask it as a generated-looking token. */
const TOKEN = "Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4Gf6Js0AbCdEfGh";
/** No secret shape at all: masked only because it is the value of a credential-named variable in the environment. */
const KNOWN = "correct-horse-battery-staple";
const SHA_WORD = "4808f4f21d448be90a9c11a8a993e81c92ff0aa1";
const UUID_WORD = "3f2b8a8e-6c1d-4f7a-9b2e-0d4c5e6f7a8b";

let home = "";
beforeAll(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-echo-mask-"));
  await writeFile(path.join(home, "audit.json"), "[]\n");
});
afterAll(async () => {
  await rm(home, { recursive: true, force: true });
});

function omega(args: readonly string[]): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: home,
    encoding: "utf8",
    timeout: 90_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: home, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", OMEGA_OFFLINE: "1", OMEGA_TEST_SERVICE_TOKEN: KNOWN }
  });
  expect(result.error === undefined, "the bin started").toBe(true);
  expect(result.signal === null, "the bin exited on its own").toBe(true);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("a key typed in the wrong place is not printed back", () => {
  it.each([
    ["completions <key>", ["completions", KEY], "Unknown shell: "],
    ["os <key>", ["os", KEY], "Unknown os subcommand: "]
  ] as const)("standard error: omega %s", (_name, args, expected) => {
    const run = omega(args);
    expect(run.status !== 0, "the command refused").toBe(true);
    expect(run.stderr.includes(expected), "standard error names the refusal").toBe(true);
    expect(`${run.stdout}${run.stderr}`.includes(KEY), "the key is printed back").toBe(false);
  }, 120_000);

  it.each([
    ["runs <key>", ["runs", KEY], "error: unknown runs action "],
    ["learn <key>", ["learn", KEY], "Unknown learn subcommand: "],
    ["hub <key>", ["hub", KEY], "Unknown subcommand '"],
    ["plugin <key>", ["plugin", KEY], "Unknown subcommand '"],
    ["plugin <token>", ["plugin", TOKEN], "Unknown subcommand '"],
    ["audit logs list --decision <key>", ["audit", "logs", "list", "--store", "audit.json", "--decision", KEY], "error: --decision must be allow or deny (got "],
    ["plugin list --api-key=<key>", ["plugin", "list", `--api-key=${KEY}`], "Nothing was listed: unknown flag(s) --api-key="],
    ["runs get <key>", ["runs", "get", KEY], "No durable run "],
    ["learn export --dataset <key>", ["learn", "export", "--dataset", KEY], "error: cannot read dataset "],
    ["audit logs list --store <key>", ["audit", "logs", "list", "--store", KEY], "error: audit log store "],
    ["hub new <key>", ["hub", "new", KEY], " is not a hub id: "],
    ["proof get <key>", ["proof", "get", KEY], "Proof receipt not found: "],
    ["runtime-adapter get <key>", ["runtime-adapter", "get", KEY], "Runtime adapter not found: "]
  ] as const)("standard output: omega %s", (_name, args, expected) => {
    const run = omega(args);
    expect(run.status !== 0, "the command refused").toBe(true);
    expect(run.stdout.includes(expected), "standard output names the refusal").toBe(true);
    expect(`${run.stdout}${run.stderr}`.includes(KEY), "the key is printed back").toBe(false);
    expect(`${run.stdout}${run.stderr}`.includes(TOKEN), "the token is printed back").toBe(false);
  }, 120_000);

  it.each([
    ["completions <credential-named env value>", ["completions", KNOWN], "stderr", "Unknown shell: "],
    ["runs <credential-named env value>", ["runs", KNOWN], "stdout", "error: unknown runs action "]
  ] as const)("the value of a credential-named environment variable: omega %s", (_name, args, stream, expected) => {
    const run = omega(args);
    expect((stream === "stdout" ? run.stdout : run.stderr).includes(expected), "the stream names the refusal").toBe(true);
    expect(`${run.stdout}${run.stderr}`.includes(KNOWN), "the credential-named variable's value is printed back").toBe(false);
  }, 120_000);

  it.each([
    ["completions tcsh", ["completions", "tcsh"], "stderr", "Unknown shell: tcsh."],
    ["runs lsit", ["runs", "lsit"], "stdout", "error: unknown runs action lsit."],
    ["plugin <40-hex word>", ["plugin", SHA_WORD], "stdout", `Unknown subcommand '${SHA_WORD}'.`],
    ["hub <uuid word>", ["hub", UUID_WORD], "stdout", `Unknown subcommand '${UUID_WORD}'.`],
    ["learn <relative path>", ["learn", "./packages/cli/a_b-c.json"], "stdout", "Unknown learn subcommand: ./packages/cli/a_b-c.json"]
  ] as const)("ordinary words still print: omega %s", (_name, args, stream, expected) => {
    const run = omega(args);
    expect((stream === "stdout" ? run.stdout : run.stderr).includes(expected), "the ordinary word is printed as typed").toBe(true);
  }, 120_000);
});

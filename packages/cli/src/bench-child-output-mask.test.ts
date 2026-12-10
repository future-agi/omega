import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { benchOfficialRunCommand } from "./bench-official-command.js";
import { benchScheduleRunCommand } from "./bench-schedule-command.js";
import * as cliMain from "./cli-main.js";

// The official benchmark runner and a scheduled run hand the env file's
// credentials to a third-party harness whose output can land in scheduler or CI logs. Their stdout and stderr pass
// through the CLI's masking, with the values injected into the child's environment masked too (they are not in this
// process's environment); stdin stays inherited. A credential the child prints is masked at every split; the exit
// code comes back (1 when the child is ended by a signal, as before); a prompt with no newline is shown, not held.

/** Read through cli-main's namespace (it re-exports the helper), so this file compiles where it does not exist yet. */
const spawnWithMaskedOutput = (cliMain as unknown as { readonly spawnWithMaskedOutput?: (command: string, args: readonly string[], env?: Record<string, string>) => Promise<number> }).spawnWithMaskedOutput;

// A synthetic value (not a credential), set only in the env file / the child's environment, never in this process's.
const SECRET = "runner-file-secret-0123456789abcdef";
// Every credential fixture is a named constant up here, so a failing check's source frame shows a name, never a value.
const PASSPHRASE = "correct horse battery staple";
const SHORTER_INJECTED = "aaaaaaaa";
const LONGER_INJECTED = "aaaaaaaaa";

let tmp = "";
let out: { at: number; text: string }[] = [];
let err: string[] = [];
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-bench-child-mask-"));
  out = [];
  err = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => { out.push({ at: Date.now(), text: String(chunk) }); return true; }) as typeof process.stdout.write);
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { err.push(String(chunk)); return true; }) as typeof process.stderr.write);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});

/** A fake harness: answers --version; otherwise prints the injected credential split at every position, then `ending`. */
async function fakeRunner(name: string, ending: string): Promise<string> {
  const file = path.join(tmp, `${name}.mjs`);
  await writeFile(file, `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("fake-runner 0.0.0"); process.exit(0); }
const secret = process.env.OMEGA_TEST_RUNNER_TOKEN ?? "";
if (secret === "") process.exit(97);
const write = (stream, text) => new Promise((resolve) => stream.write(text, resolve));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
for (let cut = 0; cut <= secret.length; cut += 1) {
  await write(process.stdout, "out " + secret.slice(0, cut));
  await pause(2);
  await write(process.stdout, secret.slice(cut) + " end\\n");
  await write(process.stderr, "err " + secret.slice(0, cut));
  await pause(2);
  await write(process.stderr, secret.slice(cut) + " end\\n");
}
${ending}
`, "utf8");
  await chmod(file, 0o755);
  return file;
}

const outText = (): string => out.map((write) => write.text).join("");
function expectMaskedEverywhere(): void {
  expect(outText().includes(SECRET), "standard output carries the secret").toBe(false);
  expect(err.join("").includes(SECRET), "standard error carries the secret").toBe(false);
  { const lines = outText().split("\n").filter((line) => line.startsWith("out ")); expect(lines.length === SECRET.length + 1 && lines.every((line) => line === "out [redacted] end"), "every split is masked on standard output").toBe(true); }
  { const lines = err.join("").split("\n").filter((line) => line.startsWith("err ")); expect(lines.length === SECRET.length + 1 && lines.every((line) => line === "err [redacted] end"), "every split is masked on standard error").toBe(true); }
}

describe("a benchmark child's output is masked, with the credentials injected into its environment", () => {
  it("the masked spawn: every split masked on both streams; exit code 3 comes back; a signal ends as 1", async () => {
    expect(typeof spawnWithMaskedOutput).toBe("function");
    const three = await fakeRunner("exit-3", "process.exit(3);");
    expect(await spawnWithMaskedOutput!(process.execPath, [three], { OMEGA_TEST_RUNNER_TOKEN: SECRET })).toBe(3);
    expectMaskedEverywhere();
    const killed = await fakeRunner("signal", "process.kill(process.pid, 'SIGTERM'); await pause(1000);");
    expect(await spawnWithMaskedOutput!(process.execPath, [killed], { OMEGA_TEST_RUNNER_TOKEN: SECRET })).toBe(1);
  });

  it("a prompt with no newline is shown while the child waits for an answer, not held until it ends", async () => {
    expect(typeof spawnWithMaskedOutput).toBe("function");
    // The child prints a prompt and waits until a file appears; the test makes the file only once it has seen the
    // prompt. A held prompt would leave both waiting, and the test would time out: the right failure.
    const sentinel = path.join(tmp, "answered");
    const file = path.join(tmp, "prompt.mjs");
    await writeFile(file, `import { existsSync } from "node:fs";\nprocess.stdout.write("Proceed? ");\nconst wait = setInterval(() => { if (existsSync(${JSON.stringify(sentinel)})) { clearInterval(wait); process.stdout.write("ok\\n"); } }, 10);\n`, "utf8");
    const done = spawnWithMaskedOutput!(process.execPath, [file], { OMEGA_TEST_RUNNER_TOKEN: SECRET });
    for (let waited = 0; !outText().includes("Proceed? "); waited += 10) {
      if (waited > 10_000) throw new Error("the prompt was held");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(outText()).not.toContain("ok");
    await writeFile(sentinel, "yes", "utf8");
    expect(await done).toBe(0);
    expect(outText()).toBe("Proceed? ok\n");
  });

  it("a passphrase-named value injected into the child is masked too", async () => {
    expect(typeof spawnWithMaskedOutput).toBe("function");
    const file = path.join(tmp, "passphrase.mjs");
    await writeFile(file, `process.stdout.write("pass " + process.env.OMEGA_TEST_RUNNER_PASSPHRASE + " end\\n");\n`, "utf8");
    expect(await spawnWithMaskedOutput!(process.execPath, [file], { OMEGA_TEST_RUNNER_PASSPHRASE: PASSPHRASE })).toBe(0);
    expect(outText() === "pass [redacted] end\n", "the passphrase-named value is masked").toBe(true);
  });

  it("bench schedule run --execute: the env file's credential is masked in the harness output; the exit code is recorded", async () => {
    const runner = await fakeRunner("schedule-runner", "process.exit(3);");
    const envFile = path.join(tmp, ".env");
    await writeFile(envFile, `OMEGA_TEST_RUNNER_TOKEN="${SECRET}"\n`, "utf8");
    await benchScheduleRunCommand([
      "--schedule-id", "nightly-public-subset", "--preset", "public-subset", "--agent", "oracle", "--model", "futureagi/omega-terminal",
      "--runner", "tb", "--tb", runner, "--dataset", "terminal-bench-core==0.1.1", "--now", "2026-06-04T00:00:00.000Z", "--force",
      "--run-id", "masked-child", "--output-dir", path.join(tmp, "runs"), "--schedule-run-store", path.join(tmp, "scheduled-runs.json"),
      "--execute", "--runner-env-file", envFile, "--receipt-out", path.join(tmp, "receipt.json"), "--json"
    ]);
    expectMaskedEverywhere();
    expect(outText()).toMatch(/"exitCode":\s*3/u);
  });

  it("bench official run (not --json, so the harness output is shown): the env file's credential is masked", async () => {
    const runner = await fakeRunner("official-runner", "process.exit(0);");
    const envFile = path.join(tmp, ".env");
    await writeFile(envFile, `OMEGA_TEST_RUNNER_TOKEN="${SECRET}"\n`, "utf8");
    await benchOfficialRunCommand([
      "--runner", "tb", "--tb", runner, "--agent", "oracle", "--dataset", "terminal-bench-core==0.1.1",
      "--output-path", path.join(tmp, "runs"), "--run-id", "masked-official", "--runner-env-file", envFile
    ]).catch(() => undefined);
    expectMaskedEverywhere();
  });
});

// fw107b r21 (the r19 review): SEC-06/OPS-04, the child's bytes are masked as bytes, so output that is not UTF-8 passes
// unchanged; SEC-04/OPS-03, a slow destination pauses the child instead of buffering its output without bound.
describe("r21: the masked child relay keeps bytes and honours backpressure", () => {
  it("bytes that are not UTF-8 pass through unchanged next to a masked value", async () => {
    expect(typeof spawnWithMaskedOutput).toBe("function");
    const file = path.join(tmp, "bytes.mjs");
    await writeFile(file, `process.stdout.write(Buffer.from([0xff, 0x41, 0x0a])); process.stdout.write("tok " + process.env.OMEGA_TEST_RUNNER_TOKEN + "\\n");\n`, "utf8");
    const chunks: Buffer[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); return true; }) as typeof process.stdout.write);
    expect(await spawnWithMaskedOutput!(process.execPath, [file], { OMEGA_TEST_RUNNER_TOKEN: SECRET })).toBe(0);
    expect(Buffer.concat(chunks).equals(Buffer.concat([Buffer.from([0xff, 0x41, 0x0a]), Buffer.from("tok [redacted]\n")]))).toBe(true);
  });

  it("when the destination is full, the child is paused until drain and all of its output arrives in order", async () => {
    expect(typeof spawnWithMaskedOutput).toBe("function");
    const file = path.join(tmp, "loud.mjs");
    await writeFile(file, `for (let i = 0; i < 2000; i += 1) process.stdout.write("line " + i + "\\n");\n`, "utf8");
    const chunks: string[] = [];
    let calls = 0;
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk));
      calls += 1;
      // Every third write reports a full buffer; drain follows shortly.
      if (calls % 3 === 0) { setTimeout(() => process.stdout.emit("drain"), 1); return false; }
      return true;
    }) as typeof process.stdout.write);
    expect(await spawnWithMaskedOutput!(process.execPath, [file], {})).toBe(0);
    expect(chunks.join("")).toBe(Array.from({ length: 2000 }, (_, i) => `line ${i}\n`).join(""));
  });
});

// fw107b r23 (review R21-OPS-CHILD-FAILURE-EXIT-ZERO): a child relay whose masking fails closed makes the run fail,
// even when the child exits 0 and the command sets its exit code to 0 afterwards.
describe("r23: a child's masking failure is a failure", () => {
  it("the child exits 0 but its output repeats an injected value past the bound: the result is 1 and the run exits 1", async () => {
    expect(typeof spawnWithMaskedOutput).toBe("function");
    const wrap = (cliMain as unknown as { readonly withTypedEchoMaskedOnOutput?: <T>(args: readonly string[], run: () => Promise<T>) => Promise<T> }).withTypedEchoMaskedOnOutput;
    expect(typeof wrap).toBe("function");
    let code = -1;
    try {
      await wrap!(["bench"], async () => {
        code = await spawnWithMaskedOutput!(process.execPath, ["-e", 'process.stdout.write("a".repeat(65536))'], { OMEGA_BENCH_A_API_KEY: SHORTER_INJECTED, OMEGA_BENCH_B_API_KEY: LONGER_INJECTED });
        process.exitCode = 0;
      });
      expect(code).toBe(1);
      expect(process.exitCode).toBe(1);
      expect(out.map((entry) => entry.text).join("").includes(SHORTER_INJECTED), "the injected value is printed").toBe(false);
      expect(err.join("")).toContain("omega: affected output was withheld or replaced with [redacted] because it contained too many possible saved-key or credential-value matches");
    } finally {
      process.exitCode = undefined;
    }
  });
});

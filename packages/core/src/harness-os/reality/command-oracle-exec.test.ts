import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { createCommandOracle, spawnCommandExec } from "./command-oracle.js";
import { RealityHarnessError } from "./errors.js";

const NODE = process.execPath;
const node = (script: string) => ({ command: [NODE, "-e", script] });
const opts = { timeoutMs: 10_000, maxOutputBytes: 1_000_000 };
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(RealityHarnessError);
    return (error as RealityHarnessError).code;
  }
  throw new Error("expected RealityHarnessError");
}

describe("createCommandOracle configuration", () => {
  const commandOf = () => undefined;
  it.each([
    ["command_of_not_function", { commandOf: "nope" }],
    ["command_timeout_invalid", { commandOf, timeoutMs: 0 }],
    ["command_timeout_invalid", { commandOf, timeoutMs: Number.NaN }],
    ["command_pass_exit_codes_invalid", { commandOf, passExitCodes: [0, 1.5] }],
    ["command_pass_exit_codes_invalid", { commandOf, passExitCodes: "0" }],
    ["command_output_cap_invalid", { commandOf, maxOutputBytes: -1 }],
    ["trust_tier_unknown", { commandOf, trustTier: "godlike" }]
  ])("refuses with %s", (code, config) => {
    expect(codeOf(() => createCommandOracle(config as never))).toBe(code);
  });
});

describe("spawnCommandExec (real subprocesses)", () => {
  it("returns the exit code, both streams and byte counts for a normal exit", async () => {
    const r = await spawnCommandExec(node("console.log('out'); console.error('err'); process.exit(3)"), opts);
    expect(r).toMatchObject({ exitCode: 3, terminationReason: "exited", stdout: "out\n", stderr: "err\n", stdoutBytes: 4, stderrBytes: 4, truncated: false });
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("an empty argv is a spawn_error with exit 127, not a hang or a throw", async () => {
    expect(await spawnCommandExec({ command: [] }, opts)).toMatchObject({ exitCode: 127, terminationReason: "spawn_error", stderr: "empty command" });
  });

  it("a missing binary is a spawn_error with the system's message", async () => {
    const r = await spawnCommandExec({ command: ["omega-no-such-binary-zzz"] }, opts);
    expect(r).toMatchObject({ exitCode: 127, terminationReason: "spawn_error" });
    expect(r.stderr).toMatch(/ENOENT/u);
  });

  it("a missing cwd is a spawn_error too", async () => {
    const r = await spawnCommandExec({ ...node("1"), cwd: "/definitely/not/a/dir" }, opts);
    expect(r.terminationReason).toBe("spawn_error");
  });

  it("runs in the requested cwd and merges env over the parent's", async () => {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-cmd-oracle-")));
    dirs.push(dir);
    const r = await spawnCommandExec({ ...node("console.log(process.cwd() + '|' + process.env.OMEGA_ORACLE_X + '|' + (process.env.PATH ? 'path' : 'nopath'))"), cwd: dir, env: { OMEGA_ORACLE_X: "42" } }, opts);
    expect(r.stdout.trim()).toBe(`${dir}|42|path`);
  });

  it("kills a runaway process group on timeout and reports 124, including grandchildren", async () => {
    const started = Date.now();
    const r = await spawnCommandExec(
      node("const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {stdio:'inherit'}); setInterval(()=>{},1000)"),
      { timeoutMs: 400, maxOutputBytes: 1000 }
    );
    expect(r).toMatchObject({ exitCode: 124, terminationReason: "timeout" });
    expect(Date.now() - started).toBeLessThan(8000);
  });

  it("a process killed by a signal it did not send is reported as 128 with the signal", async () => {
    const r = await spawnCommandExec(node("process.kill(process.pid, 'SIGKILL')"), opts);
    expect(r).toMatchObject({ exitCode: 128, terminationReason: "signal", signal: "SIGKILL" });
  });

  it("caps captured output at maxOutputBytes, keeps counting the real total, and flags truncation", async () => {
    const r = await spawnCommandExec(node("process.stdout.write('a'.repeat(5000))"), { timeoutMs: 10_000, maxOutputBytes: 100 });
    expect(r.stdout).toBe("a".repeat(100));
    expect(r.stdoutBytes).toBe(5000);
    expect(r.truncated).toBe(true);
    const under = await spawnCommandExec(node("process.stdout.write('a'.repeat(100))"), { timeoutMs: 10_000, maxOutputBytes: 100 });
    expect(under.truncated).toBe(false);
  });

  it("the cap is in BYTES: multi-byte output never makes the captured text exceed it, and no character is split", async () => {
    const r = await spawnCommandExec(node("process.stdout.write('€'.repeat(500))"), { timeoutMs: 10_000, maxOutputBytes: 10 });
    expect(Buffer.byteLength(r.stdout, "utf8")).toBeLessThanOrEqual(10);
    expect(r.stdout).toBe("€€€");
    expect(r.stdout).not.toContain("�");
    expect(r.stdoutBytes).toBe(1500);
    expect(r.truncated).toBe(true);
    const err = await spawnCommandExec(node("process.stderr.write('😀'.repeat(50))"), { timeoutMs: 10_000, maxOutputBytes: 10 });
    expect(Buffer.byteLength(err.stderr, "utf8")).toBeLessThanOrEqual(10);
    expect(err.stderr).toBe("😀😀");
  });
});

describe("createCommandOracle outcomes", () => {
  it("a command that times out is a failed check with failureReason timeout", async () => {
    const oracle = createCommandOracle({ id: "slow", timeoutMs: 300, commandOf: () => node("setInterval(()=>{},1000)") });
    const out = await oracle.run({ subject: { kind: "k", id: "s" }, contract: {} } as never);
    expect(out.checks[0]).toMatchObject({ status: "failed", metadata: expect.objectContaining({ failureReason: "timeout" }) });
  });

  it("output over the cap fails only when failOnOutputCap is set", async () => {
    const run = (failOnOutputCap: boolean) =>
      createCommandOracle({ id: "cap", maxOutputBytes: 10, failOnOutputCap, commandOf: () => node("process.stdout.write('x'.repeat(100))") }).run({ subject: { kind: "k", id: "s" }, contract: {} } as never);
    expect((await run(false)).checks[0]!.status).toBe("passed");
    const strict = (await run(true)).checks[0]!;
    expect(strict.status).toBe("failed");
    expect(strict.metadata).toMatchObject({ failureReason: "output_cap", truncated: true });
  });
});

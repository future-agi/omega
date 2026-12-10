import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

import type { StreamingProcess } from "./command-runner.js";
import { createPersistentExec, HELPER_SCRIPT } from "./machine-exec-helper.js";
import type { SandboxExec } from "./sandbox-desktop.js";

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const plain: SandboxExec = async () => ({ exitCode: 0, stdout: new TextEncoder().encode("plain"), stderr: "" });
const any = () => true;

/** A real `perl` running the helper script on this host, as the machine runs it in the container. */
function perlStream(): StreamingProcess {
  const child = spawn("perl", ["-e", HELPER_SCRIPT], { stdio: ["pipe", "pipe", "pipe"] });
  let out: ((chunk: Uint8Array) => void) | undefined;
  let exit: ((code: number | null, stderr: string) => void) | undefined;
  child.stdout.on("data", (chunk: Buffer) => out?.(new Uint8Array(chunk)));
  child.on("close", (code) => exit?.(code, ""));
  child.stdin.on("error", () => undefined);
  return { onStdout: (callback) => { out = callback; }, onExit: (callback) => { exit = callback; }, write: (chunk) => { child.stdin.write(chunk); }, kill: () => { child.kill("SIGKILL"); } };
}

const havePerl = (() => { try { execFileSync("perl", ["-e", "1"]); return true; } catch { return false; } })();

async function ready(helper: ReturnType<typeof createPersistentExec>): Promise<void> {
  helper.warm();
  // The first call after a warm-up is the plain executor until the helper answers ready.
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const result = await helper.exec("echo", ["probe"]);
    if (text(result.stdout) !== "plain") return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the helper never became ready");
}

describe.skipIf(!havePerl)("the persistent exec helper script", () => {
  it("runs a command with its environment and returns exit code, stdout and stderr as bytes", async () => {
    const helper = createPersistentExec({ stream: perlStream, exec: plain, eligible: any });
    try {
      await ready(helper);
      const result = await helper.exec("sh", ["-c", 'printf "%s|" "$FOO" "$1"; printf err >&2; exit 3', "sh", "a b\nc"], { env: { FOO: "x=y" } });
      expect(result.exitCode).toBe(3);
      expect(text(result.stdout)).toBe("x=y|a b\nc|");
      expect(result.stderr).toBe("err");
    } finally {
      helper.close();
    }
  });

  it("returns binary output unchanged and reports a missing program as exit 127", async () => {
    const helper = createPersistentExec({ stream: perlStream, exec: plain, eligible: any });
    try {
      await ready(helper);
      const result = await helper.exec("sh", ["-c", "head -c 300000 /dev/urandom | tee /dev/stderr >/dev/null 2>&1; printf '\\000\\377\\200abc'"]);
      expect([...result.stdout]).toEqual([0, 255, 128, 97, 98, 99]);
      const missing = await helper.exec("omega-no-such-program", []);
      expect(missing.exitCode).toBe(127);
      expect(missing.stderr).toContain("not found");
    } finally {
      helper.close();
    }
  });

  it("answers one request after another in order and reports a signal as 128 plus its number", async () => {
    const helper = createPersistentExec({ stream: perlStream, exec: plain, eligible: any });
    try {
      await ready(helper);
      for (let index = 0; index < 5; index += 1) expect(text((await helper.exec("echo", [String(index)])).stdout)).toBe(`${index}\n`);
      expect((await helper.exec("sh", ["-c", "kill -9 $$"])).exitCode).toBe(137);
    } finally {
      helper.close();
    }
  });
});

describe("createPersistentExec routing", () => {
  it("uses the plain executor for a command it may not take, for stdin, and before the helper is ready", async () => {
    let streams = 0;
    const helper = createPersistentExec({ stream: () => { streams += 1; return { onStdout() {}, onExit() {}, kill() {} }; }, exec: plain, eligible: (command) => command === "ok" });
    expect(text((await helper.exec("no", [])).stdout)).toBe("plain");
    expect(streams).toBe(0);
    expect(text((await helper.exec("ok", [], { stdin: new Uint8Array(1) })).stdout)).toBe("plain");
    expect(streams).toBe(0);
    expect(text((await helper.exec("ok", [])).stdout)).toBe("plain");
    expect(streams).toBe(1);
    helper.close();
  });

  it("falls back when the stream cannot start or its process is not a helper", async () => {
    const throwing = createPersistentExec({ stream: () => { throw new Error("no stream"); }, exec: plain, eligible: any });
    expect(text((await throwing.exec("x", [])).stdout)).toBe("plain");
    let killed = false;
    const wrong = createPersistentExec({ stream: () => { let out: ((chunk: Uint8Array) => void) | undefined; queueMicrotask(() => out?.(new TextEncoder().encode("oops"))); return { onStdout: (callback) => { out = callback; }, onExit() {}, kill: () => { killed = true; } }; }, exec: plain, eligible: any });
    wrong.warm();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(killed).toBe(true);
    expect(text((await wrong.exec("x", [])).stdout)).toBe("plain");
  });

  it("rejects a call whose helper ends or times out, and uses a new helper after", async () => {
    let starts = 0;
    const make = (): StreamingProcess => {
      starts += 1;
      let out: ((chunk: Uint8Array) => void) | undefined;
      let exit: ((code: number | null, stderr: string) => void) | undefined;
      queueMicrotask(() => out?.(new Uint8Array([0x52])));
      return { onStdout: (callback) => { out = callback; }, onExit: (callback) => { exit = callback; }, write: () => { queueMicrotask(() => exit?.(null, "")); }, kill: () => { exit?.(null, ""); } };
    };
    const helper = createPersistentExec({ stream: make, exec: plain, eligible: any });
    await ready(helper).catch(() => undefined);
    await expect(helper.exec("x", [])).rejects.toThrow("helper");
    expect(starts).toBeGreaterThanOrEqual(2);
    helper.close();
    expect(text((await helper.exec("x", [])).stdout)).toBe("plain");
  });

  it("times out a request that never answers", async () => {
    const make = (): StreamingProcess => {
      let out: ((chunk: Uint8Array) => void) | undefined;
      queueMicrotask(() => out?.(new Uint8Array([0x52])));
      return { onStdout: (callback) => { out = callback; }, onExit() {}, write() {}, kill() {} };
    };
    const helper = createPersistentExec({ stream: make, exec: plain, eligible: any });
    helper.warm();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(helper.exec("x", [], { timeoutMs: 30 })).rejects.toThrow("helper");
    helper.close();
  });
});

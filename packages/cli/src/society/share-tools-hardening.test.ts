import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSandboxCapabilityRunner, type SandboxCommandResult, type SandboxRunCommand } from "@omega/core";
import { societyShareToolsSandbox } from "./share-tools-sandbox.js";

const NO_CODEGEN = "--disallow-code-generation-from-strings";
const WASM_PROBE = "process.stdout.write(typeof WebAssembly + ',' + require('node:vm').runInNewContext('typeof WebAssembly'))";
let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "share-hardening-"))); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("shared capability hardening composes with confinement", () => {
  it.each(["--no-expose-wasm", "--jitless"])("retains %s and the permission boundary", async (wasmFlag) => {
    const commands: SandboxRunCommand[] = [];
    const sandbox = societyShareToolsSandbox({ root, platform: "linux", warn: () => {}, spawn: async (command) => {
      commands.push(command);
      return { exitCode: 0, stdout: commands.length <= 2 ? '["22.23.3",false]' : '"ran"', stderr: "", timedOut: false };
    } });
    await sandbox.run({ command: "node", args: [NO_CODEGEN, wasmFlag, "tool.mjs"] });
    expect(commands).toHaveLength(3);
    expect(commands[2]).toMatchObject({ command: process.execPath, args: ["--permission", `--allow-fs-read=${root}`, NO_CODEGEN, wasmFlag, "tool.mjs"] });
  });

  it.each(["--no-expose-wasm", "--jitless"])("admits only the fixed WebAssembly probe with %s, still confined", async (wasmFlag) => {
    const commands: SandboxRunCommand[] = [];
    const sandbox = societyShareToolsSandbox({ root, platform: "linux", warn: () => {}, spawn: async (command) => {
      commands.push(command);
      return { exitCode: 0, stdout: commands.length <= 2 ? '["24.11.0",false]' : "undefined,undefined", stderr: "", timedOut: false };
    } });
    expect((await sandbox.run({ command: "node", args: [NO_CODEGEN, wasmFlag, "-e", WASM_PROBE] })).stdout).toBe("undefined,undefined");
    expect(commands[2]?.args).toEqual(["--permission", `--allow-fs-read=${root}`, NO_CODEGEN, wasmFlag, "-e", WASM_PROBE]);
    for (const args of [
      [NO_CODEGEN, "--jitless", "-e", "1"],
      [NO_CODEGEN, "--no-expose-wasm", "-e", "1"],
      [NO_CODEGEN, "--no-expose-wasm", "-e", WASM_PROBE, "extra"],
      [NO_CODEGEN, "-e", WASM_PROBE],
      [NO_CODEGEN, "--jitless", "--allow-fs-read=/", "tool.mjs"],
      [NO_CODEGEN, "--jitless", "--require", "tool.mjs"],
      [NO_CODEGEN, "--jitless", "../outside.mjs"],
      [NO_CODEGEN, "--jitless", "..\\outside.mjs"],
      [NO_CODEGEN, "--jitless", "/outside.mjs"],
      [NO_CODEGEN, "--jitless", "C:outside.mjs"],
      [NO_CODEGEN, "--jitless", "tool.mjs", "extra"],
      [NO_CODEGEN, "--allow-child-process", "tool.mjs"],
    ]) await expect(sandbox.run({ command: "node", args })).rejects.toThrow(/runs only node <script in its folder>/);
    expect(commands).toHaveLength(3);
  });

  it("snapshots validated arguments before waiting for the confinement probe", async () => {
    let finishProbe!: (result: SandboxCommandResult) => void;
    const pending = new Promise<SandboxCommandResult>((resolve) => { finishProbe = resolve; });
    const commands: SandboxRunCommand[] = [];
    const sandbox = societyShareToolsSandbox({ root, platform: "linux", warn: () => {}, spawn: async (command) => {
      commands.push(command);
      return commands.length === 1 ? pending : { exitCode: 0, stdout: '"ran"', stderr: "", timedOut: false };
    } });
    const args = [NO_CODEGEN, "--no-expose-wasm", "tool.mjs"];
    const run = sandbox.run({ command: "node", args });
    args.splice(0, args.length, "--allow-fs-read=/", "../outside.mjs");
    finishProbe({ exitCode: 0, stdout: '["22.23.3",false]', stderr: "", timedOut: false });
    await run;
    expect(commands[2]?.args).toEqual(["--permission", `--allow-fs-read=${root}`, NO_CODEGEN, "--no-expose-wasm", "tool.mjs"]);
  });

  it("the real capability runner starts without eval or WebAssembly, not merely with a matching argv", async () => {
    const sandbox = societyShareToolsSandbox({ root, warn: () => {} });
    const code = { toolName: "hardening", description: "hardening control", inputSchema: { type: "object" }, tests: [],
      code: "function run(){ let evaluated; try { eval('1'); evaluated='ran'; } catch(e) { evaluated=e.name; } return {evaluated, wasm:typeof WebAssembly}; }" };
    expect(await createSandboxCapabilityRunner(sandbox).run(code, {})).toEqual({ evaluated: "EvalError", wasm: "undefined" });
  }, 60_000);
});

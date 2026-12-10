import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelProvider, ModelResponse, Sandbox } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codeWorkerCommand } from "./code-worker-command.js";
import * as providerSetup from "./code-worker-provider-setup.js";

const MESSAGE = "Spend caps are not supported with --alpha-parity. Remove --alpha-parity to use spend caps. Nothing was run.";
const SCRIPTED_STOP = "scripted provider reached: no external request was made";
const CAPS = [
  { label: "tokens, separate", args: ["--spend-max-tokens", "1234567"], value: "1234567" },
  { label: "tokens, equals", args: ["--spend-max-tokens=1234567"], value: "1234567" },
  { label: "USD, separate", args: ["--spend-max-usd", "3141.5926"], value: "3141.5926" },
  { label: "USD, equals", args: ["--spend-max-usd=3141.5926"], value: "3141.5926" }
];

class ScriptedProvider implements ModelProvider {
  readonly id = "alpha-spend-scripted";
  readonly supports = ["text"] as const;
  readonly honorsMaxOutputTokens = true;
  readonly hardBudget = { estimateInputTokens: () => 1 };
  calls = 0;
  async generate(): Promise<ModelResponse> {
    this.calls += 1;
    // A terminal scripted error bounds RED as well as the controls. There is never a live provider.
    throw new Error(SCRIPTED_STOP);
  }
}

function sandbox(): Sandbox {
  return {
    mode: "local",
    async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
    async readFile() { return ""; },
    async writeFile() {},
    async listFiles() { return []; }
  };
}

let root: string;
let provider: ScriptedProvider;
let construct = vi.spyOn(providerSetup, "codeWorkerProviderFromArgs");
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-alpha-spend-"));
  provider = new ScriptedProvider();
  construct = vi.spyOn(providerSetup, "codeWorkerProviderFromArgs").mockResolvedValue(provider);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function run(command: string, flags: readonly string[]) {
  return codeWorkerCommand([
    command, "--task", "Return a completion message.", "--sandbox-root", root,
    "--minimal", "--no-model-retry", ...flags
  ], { env: {}, cwd: root, sandboxFactory: sandbox, sandboxKind: "local", stdout: { write: () => true } });
}

describe("code-worker alpha-parity spend-cap refusal", () => {
  for (const command of ["chat", "run", "ask", "prototype"]) {
    for (const cap of CAPS) {
      it(`${command}: refuses ${cap.label} before provider construction or inference`, async () => {
        const result: unknown = await run(command, ["--alpha-parity", ...cap.args]).catch((error: unknown) => error);
        expect.soft(construct).not.toHaveBeenCalled();
        expect.soft(provider.calls).toBe(0);
        expect(result).toBeInstanceOf(TypeError);
        expect(result).toMatchObject({
          name: "CodeWorkerAlphaParitySpendError", code: "OMEGA_ALPHA_PARITY_SPEND_UNSUPPORTED", message: MESSAGE
        });
        expect((result as Error).message).not.toContain(cap.value);
      });
    }
  }

  it("refuses an unknown max-cap-family flag before anything runs, without echoing its value", async () => {
    // main ruling (A), 11-09: the guard names the declared cap flags exactly (census), so an unknown
    // --spend-max-* flag is refused by the generic argument check (a thrown refusal or a non-zero exit)
    // instead of the alpha-parity error. The money and privacy properties stay pinned here.
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const result: unknown = await run("chat", ["--spend-max-private-name=private-value", "--alpha-parity"])
      .catch((error: unknown) => error);
    const written = stderr.mock.calls.map((call) => String(call[0])).join("");
    stderr.mockRestore();
    expect(construct).not.toHaveBeenCalled();
    expect(provider.calls).toBe(0);
    expect(result instanceof Error || (typeof result === "number" && result !== 0), "refused").toBe(true);
    expect(result instanceof Error ? result.message : "").not.toContain("private-value");
    expect(written).not.toContain("private-value");
  });

  it("alpha-parity alone still reaches the same scripted provider", async () => {
    await expect(run("chat", ["--alpha-parity"])).rejects.toThrow(SCRIPTED_STOP);
    expect(construct).toHaveBeenCalledTimes(1);
    expect(provider.calls).toBe(1);
  });

  for (const cap of CAPS) {
    it(`${cap.label} without alpha-parity still reaches the same scripted provider`, async () => {
      await expect(run("chat", [
        ...cap.args, "--spend-input-per-million-usd", "1", "--spend-output-per-million-usd", "1"
      ])).rejects.toThrow(SCRIPTED_STOP);
      expect(construct).toHaveBeenCalledTimes(1);
      expect(provider.calls).toBe(1);
    });
  }

  for (const cap of CAPS) {
    it(`the CLI process exits nonzero with a value-free refusal for ${cap.label}`, () => {
      // Unknown provider is deliberate: on RED it still cannot construct a real provider. On FIX the
      // combination must be refused before even provider-name validation, with the same plain message.
      const child = spawnSync(process.execPath, [
        fileURLToPath(new URL("../dist/index.js", import.meta.url)), "code-worker", "chat",
        "--task", "Return a completion message.", "--provider", "not-a-provider",
        "--alpha-parity", ...cap.args
      ], { cwd: root, env: { HOME: root, NO_COLOR: "1" }, encoding: "utf8", timeout: 30_000 });
      expect(child.error).toBeUndefined();
      expect(child.signal).toBeNull();
      expect(child.status).not.toBeNull();
      expect(child.status).not.toBe(0);
      expect(child.stderr).toContain(MESSAGE);
      expect(child.stdout + child.stderr).not.toContain(cap.value);
    }, 35_000);
  }
});

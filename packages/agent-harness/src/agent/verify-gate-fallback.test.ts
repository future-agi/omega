// Deterministic evidence that the strict verify gate rediscovers entry points before deciding whether a call clears it.
// A scripted provider, a temp workdir and fixture tools; no network.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type JsonObject, type ModelProvider, type ModelRequest, type ModelResponse, type ToolDefinition
} from "@omega/core";
import { createVerifyGate } from "./verify-gate.js";

const roots: string[] = [];
function workspace(): string {
  const parent = resolve(process.cwd(), ".omega/verify-gate");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "fallback-"));
  roots.push(root);
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

class ScriptedProvider implements ModelProvider {
  readonly id = "gate-fallback-script";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(readonly script: readonly ModelResponse[]) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push({ ...request, messages: [...request.messages] });
    return this.script[Math.min(this.requests.length - 1, this.script.length - 1)]!;
  }
}
const done: ModelResponse = { content: "Finished." };
const call = (name: string, args: JsonObject): ModelResponse => ({ content: "", toolCalls: [{ id: `${name}-1`, name, arguments: args }] });
const fixtureTool = (name: string, execute: ToolDefinition["execute"]): ToolDefinition => ({
  name, description: "Deterministic tool fixture", inputSchema: { type: "object" }, annotations: { approval: { mode: "never" } }, execute
});

async function run(script: readonly ModelResponse[], root: string) {
  const provider = new ScriptedProvider(script);
  const registry = new ToolRegistry();
  registry.register(fixtureTool("file_write", () => ({ written: true })));
  // `touch <name>` creates that file in the workdir, as a real shell would, then reports success.
  registry.register(fixtureTool("shell", (args) => {
    const match = /^touch (\S+)$/u.exec(String(args.command));
    if (match !== null) writeFileSync(join(root, match[1]!), "");
    return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
  }));
  const output = await new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: registry, trace: new InMemoryTraceSink(), maxTurns: 12, toolConcurrency: 1 })
    .run({ id: "gate-agent", name: "Gate", instructions: "Do the task.", model: provider.id, tools: ["file_write", "shell"], sandbox: { mode: "local", root } },
      { input: "Complete the task." }, { verifyGate: createVerifyGate(root) });
  return output;
}

describe("the gate rediscovers before it decides", () => {
  it("a command that creates the first test file does not clear the gate", async () => {
    const output = await run([call("shell", { command: "touch test_a.py" }), done, done], workspace());
    expect(output.verifyGate).toMatchObject({ nudges: 1, qualifyingChecks: 0 });
  });

  it("an exit-0 command still clears the gate while no entry point exists", async () => {
    const output = await run([call("file_write", { path: "answer.txt", content: "42\n" }), call("shell", { command: "ls" }), done], workspace());
    expect(output.verifyGate).toMatchObject({ nudges: 0, fallback: true });
  });
});

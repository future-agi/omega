// Deterministic runtime evidence for `VerifyGatePolicy.testsRan`: a gate clears only when its entry-point match and the
// hook's answer about the finished call both hold; a policy without the hook clears only through the no-entry-point
// fallback. A fake policy, a scripted provider and fixture tools only.
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type AgentSpec, type JsonObject, type ModelRequest, type ModelResponse, type ToolCall, type ToolDefinition, type ToolResult, type VerifyGateReport
} from "./index.js";

const toolCall = (name: string, args: JsonObject = {}, id = name): ToolCall => ({ id, name, arguments: args });
const turn = (...toolCalls: ToolCall[]): ModelResponse => ({ content: "", toolCalls });
const tool = (name: string, execute: ToolDefinition["execute"]): ToolDefinition => ({
  name, description: "Fixture", inputSchema: { type: "object" }, execute, annotations: { approval: { mode: "never" } }
});
const python = (op: string) => turn(toolCall("python_session", op === "start" ? { op, command: "check" } : { op, handle: "h1" }));

async function run(script: readonly ModelResponse[], policy: Record<string, unknown>): Promise<VerifyGateReport | undefined> {
  const requests: ModelRequest[] = [];
  const tools = new ToolRegistry({ validateInput: true });
  tools.register(tool("file_write", () => ({ written: true })));
  tools.register(tool("shell", () => ({ exitCode: 0, timedOut: false, stdout: "1 passed in 0.01s\n", stderr: "" })));
  tools.register(tool("python_session", (args) => (args.op === "start" ? { ok: true, handle: "h1" } : { ok: true, state: "exited", exit: 0 })));
  const provider = { id: "gate-ran-script", supports: ["text"] as const, async generate(request: ModelRequest) {
    requests.push({ ...request, messages: [...request.messages] });
    return script[Math.min(requests.length - 1, script.length - 1)]!;
  } };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, trace: new InMemoryTraceSink(), maxTurns: 16 });
  const spec: AgentSpec = { id: "gate-ran", name: "Gate", instructions: "Do the task", model: provider.id, tools: ["file_write", "shell", "python_session"], sandbox: { mode: "none" } };
  const output = await runtime.run(spec, { input: "Do the task", sessionId: "gate-ran" }, { verifyGate: policy as never });
  return output.verifyGate;
}

const base = { invokesEntryPoint: () => true, entryPointsFound: () => true, graderPathsAbsent: () => true };
const CHECKED: readonly ModelResponse[] = [turn(toolCall("file_write")), turn(toolCall("shell")), { content: "Done." }];
const STARTED: readonly ModelResponse[] = [turn(toolCall("file_write")), python("start"), python("wait"), { content: "Done." }];
const CLEARED = { nudges: 0, qualifyingChecks: 1 };
const HELD = { nudges: 1, qualifyingChecks: 0 };

describe("VerifyGatePolicy.testsRan", () => {
  it("a policy without the hook does not clear", async () => {
    expect(await run(CHECKED, base)).toMatchObject(HELD);
  });

  it("a policy without the hook and with no entry point clears through the fallback", async () => {
    expect(await run(CHECKED, { ...base, entryPointsFound: () => false })).toMatchObject({ nudges: 0, fallback: true });
  });

  it("a hook that answers true clears, and sees the call and its result", async () => {
    const seen: { call: ToolCall; result: ToolResult }[] = [];
    const report = await run(CHECKED, { ...base, testsRan: (call: ToolCall, result: ToolResult) => { seen.push({ call, result }); return true; } });
    expect(report).toMatchObject(CLEARED);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.call.name).toBe("shell");
    expect(seen[0]?.result.content).toMatchObject({ exitCode: 0, stdout: "1 passed in 0.01s\n" });
  });

  it("a hook that answers false does not clear", async () => {
    expect(await run(CHECKED, { ...base, testsRan: () => false })).toMatchObject(HELD);
  });

  it("an answer that is not exactly true does not clear", async () => {
    expect(await run(CHECKED, { ...base, testsRan: () => 1 })).toMatchObject(HELD);
  });

  it("a hook that throws does not clear and does not fail the run", async () => {
    expect(await run(CHECKED, { ...base, testsRan: () => { throw new Error("hook failed"); } })).toMatchObject(HELD);
  });

  it("is not asked when the call is not an entry point", async () => {
    let asked = 0;
    const report = await run(CHECKED, { ...base, invokesEntryPoint: () => false, testsRan: () => { asked += 1; return true; } });
    expect(report).toMatchObject(HELD);
    expect(asked).toBe(0);
  });

  it("a poll or wait of a started check without the hook does not clear", async () => {
    expect(await run(STARTED, base)).toMatchObject(HELD);
  });

  it("a poll or wait of a started check clears only when the hook answers true", async () => {
    expect(await run(STARTED, { ...base, testsRan: () => true })).toMatchObject(CLEARED);
    expect(await run(STARTED, { ...base, testsRan: () => false })).toMatchObject(HELD);
    expect(await run(STARTED, { ...base, testsRan: () => { throw new Error("hook failed"); } })).toMatchObject(HELD);
  });

  it("a hook that is not a function is a TypeError before any model call", async () => {
    await expect(run(CHECKED, { ...base, testsRan: "yes" })).rejects.toThrow(TypeError);
  });
});

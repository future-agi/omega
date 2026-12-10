// Deterministic runtime evidence for `VerifyGatePolicy.onRejected`: a run that throws hands the gate's counters to the host,
// a run that returns carries them on its output instead. Scripted provider and fixture tools only.
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type AgentSpec, type JsonObject, type ModelRequest, type ModelResponse, type ToolCall, type ToolDefinition, type VerifyGateReport
} from "./index.js";

const toolCall = (name: string, args: JsonObject = {}, id = name): ToolCall => ({ id, name, arguments: args });
const turn = (...toolCalls: ToolCall[]): ModelResponse => ({ content: "", toolCalls });
const tool = (name: string, execute: ToolDefinition["execute"]): ToolDefinition => ({
  name, description: "Fixture", inputSchema: { type: "object" }, execute, annotations: { approval: { mode: "never" } }
});

type Step = ModelResponse | Error;
function run(script: readonly Step[], policy: Record<string, unknown>) {
  const requests: ModelRequest[] = [];
  const tools = new ToolRegistry({ validateInput: true });
  tools.register(tool("file_write", () => ({ written: true })));
  tools.register(tool("shell", () => ({ exitCode: 0, timedOut: false })));
  const provider = { id: "gate-rejected-script", supports: ["text"] as const, async generate(request: ModelRequest) {
    requests.push({ ...request, messages: [...request.messages] });
    const step = script[Math.min(requests.length - 1, script.length - 1)]!;
    if (step instanceof Error) throw step;
    return step;
  } };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, trace: new InMemoryTraceSink(), maxTurns: 16 });
  const spec: AgentSpec = { id: "gate-rejected", name: "Gate", instructions: "Do the task", model: provider.id, tools: ["file_write", "shell"], sandbox: { mode: "none" } };
  return runtime.run(spec, { input: "Do the task", sessionId: "gate-rejected" }, { verifyGate: policy as never });
}
const base = { invokesEntryPoint: () => false, entryPointsFound: () => true, graderPathsAbsent: () => true };
const NUDGED_THEN_FAILS: readonly Step[] = [
  turn(toolCall("file_write")), turn(toolCall("shell")), { content: "Done." }, new Error("provider failed")
];

describe("VerifyGatePolicy.onRejected", () => {
  it("is called once with the run's counters when the run throws", async () => {
    const reports: VerifyGateReport[] = [];
    await expect(run(NUDGED_THEN_FAILS, { ...base, onRejected: (report: VerifyGateReport) => { reports.push(report); } })).rejects.toThrow("provider failed");
    expect(reports).toEqual([{ verifyGateEvaluations: 1, qualifyingChecks: 0, nudges: 1, overridden: 0, fallback: false, graderPathsAbsent: true }]);
  });

  it("is not called when the run returns, which carries the counters on its output", async () => {
    const reports: VerifyGateReport[] = [];
    const output = await run([turn(toolCall("file_write")), { content: "Done." }, { content: "Done." }], { ...base, onRejected: (report: VerifyGateReport) => { reports.push(report); } });
    expect(reports).toEqual([]);
    expect(output.verifyGate).toMatchObject({ nudges: 1, overridden: 1 });
  });

  it("a hook that throws does not replace the run's own error", async () => {
    await expect(run(NUDGED_THEN_FAILS, { ...base, onRejected: () => { throw new Error("hook failed"); } })).rejects.toThrow("provider failed");
  });

  it("a policy without the hook still rejects with the run's own error", async () => {
    await expect(run(NUDGED_THEN_FAILS, base)).rejects.toThrow("provider failed");
  });
});

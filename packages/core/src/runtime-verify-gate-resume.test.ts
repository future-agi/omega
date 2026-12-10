// Deterministic runtime regressions for the strict verify gate across a suspended and resumed tool turn, and for
// the order of mutation rediscovery against the gate's clear decision. Scripted provider and fixture tools only.
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, VERIFY_GATE_NUDGE_TEXT,
  type AgentSpec, type JsonObject, type Message, type ModelRequest, type ModelResponse, type RuntimePendingToolTurn,
  type ToolCall, type ToolDefinition
} from "./index.js";
import type { OmegaRuntimeOptions, OmegaRuntimeRunOptions } from "./runtime.js";

const done: ModelResponse = { content: "Done." };
const toolCall = (name: string, args: JsonObject = {}, id = name): ToolCall => ({ id, name, arguments: args });
const turn = (...toolCalls: ToolCall[]): ModelResponse => ({ content: "", toolCalls });
const write = () => turn(toolCall("file_write"));
const tool = (name: string, execute: ToolDefinition["execute"]): ToolDefinition => ({
  name, description: "Fixture", inputSchema: { type: "object" }, execute,
  annotations: { approval: { mode: "never" } }
});
const mutation = () => tool("file_write", () => ({ written: true }));
const command = () => tool("shell", () => ({ exitCode: 0, timedOut: false }));
// Outside the verification mutation set, so executing it on resume cannot re-arm the gate.
const approvalRead = () => ({ ...tool("inspect", () => ({ read: true })),
  annotations: { readOnly: true, approval: { mode: "always" as const } } });
const suspend = { approveTool: () => { throw new Error("Approval suspended"); } };
const approve = { approveTool: () => ({ approved: true }) };

/** A policy with entry points present, whose checks never qualify unless `invokes` says so. */
function gate(options: { found?: () => boolean } = {}) {
  const log: string[] = [];
  const found = options.found ?? (() => true);
  const policy = {
    invokesEntryPoint: () => false,
    entryPointsFound: () => { log.push("found"); return found(); },
    graderPathsAbsent: () => false
  };
  return { policy, log };
}
const gateOptions = (): OmegaRuntimeRunOptions => ({ verifyGate: gate().policy });
const bothOptions = (): OmegaRuntimeRunOptions => ({ verifyBeforeFinish: { maxContinuations: 2 }, verifyGate: gate().policy });

function registry(...tools: ToolDefinition[]): ToolRegistry {
  const result = new ToolRegistry({ validateInput: true });
  tools.forEach((item) => result.register(item));
  return result;
}
function fixture(tools: ToolRegistry, script: readonly ModelResponse[], options: Partial<OmegaRuntimeOptions> = {}) {
  const trace = new InMemoryTraceSink(), requests: ModelRequest[] = [];
  const provider = { id: "verify-gate-script", supports: ["text"] as const, async generate(request: ModelRequest) {
    requests.push({ ...request, messages: [...request.messages] });
    const response = script[Math.min(requests.length - 1, script.length - 1)];
    if (!response) throw new Error("Unexpected provider request");
    return response;
  } };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, trace, maxTurns: 16, ...options });
  const spec: AgentSpec = { id: "verify-gate", name: "Gate", instructions: "Do the task", model: provider.id,
    tools: tools.list().map((item) => item.name), sandbox: { mode: "none" } };
  return {
    requests,
    nudges: () => (requests.at(-1)?.messages ?? []).filter((message: Message) =>
      message.role === "user" && message.content === VERIFY_GATE_NUDGE_TEXT).length,
    run: (runOptions: OmegaRuntimeRunOptions) => runtime.run(spec, { input: "Do the task", sessionId: "verify-gate" }, runOptions)
  };
}
async function pause(f: ReturnType<typeof fixture>, options: OmegaRuntimeRunOptions): Promise<RuntimePendingToolTurn> {
  let saved: RuntimePendingToolTurn | undefined;
  await expect(f.run({ ...options, onToolApprovalPending: ({ index, messages }) => {
    saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn;
  } })).rejects.toThrow("Approval suspended");
  expect(saved).toBeDefined();
  return saved!;
}
const checkpointOf = (saved: RuntimePendingToolTurn) =>
  saved.messages.at(-1)!.metadata!.omegaVerifyBeforeFinishCheckpoint as JsonObject;

describe("strict verify gate: state across a resumed pending turn", () => {
  it("A1 a write before a suspended turn still sends the first finish back after resume (gate only)", async () => {
    const tools = registry(mutation(), approvalRead());
    const saved = await pause(fixture(tools, [write(), turn(toolCall("inspect"))], suspend), gateOptions());
    const after = fixture(tools, [done, done], approve);
    const output = await after.run({ ...gateOptions(), pendingToolTurn: saved });
    expect(after.requests).toHaveLength(2);
    expect(after.nudges()).toBe(1);
    expect(output.verifyGate).toMatchObject({ nudges: 1, overridden: 1 });
  });

  it("A2 the saved pending turn carries the gate's open state and spent reminder", async () => {
    const tools = registry(mutation(), approvalRead());
    const open = await pause(fixture(tools, [write(), turn(toolCall("inspect"))], suspend), gateOptions());
    expect(checkpointOf(open)).toMatchObject({ gateNeeded: true, gateNudges: 0 });
    const reminded = await pause(fixture(tools, [write(), done, turn(toolCall("inspect"))], suspend), gateOptions());
    expect(checkpointOf(reminded)).toMatchObject({ gateNeeded: true, gateNudges: 1 });
  });

  it("A3 with both options, an exit-0 non-qualifying command leaves the gate open across resume", async () => {
    const tools = registry(mutation(), command(), approvalRead());
    const saved = await pause(fixture(tools, [write(), turn(toolCall("shell")), turn(toolCall("inspect"))], suspend), bothOptions());
    expect(checkpointOf(saved)).toMatchObject({ needed: false, gateNeeded: true });
    const after = fixture(tools, [done, done], approve);
    await after.run({ ...bothOptions(), pendingToolTurn: saved });
    expect(after.requests).toHaveLength(2);
    expect(after.nudges()).toBe(1);
  });

  it("A4 with both options, a reminder already spent is not repeated after resume", async () => {
    const tools = registry(mutation(), approvalRead());
    const saved = await pause(fixture(tools, [write(), done, turn(toolCall("inspect"))], suspend), bothOptions());
    const after = fixture(tools, [done], approve);
    const output = await after.run({ ...bothOptions(), pendingToolTurn: saved });
    expect(after.requests).toHaveLength(1);
    expect(after.nudges()).toBe(1);
    expect(output.verifyGate).toMatchObject({ nudges: 1, overridden: 1 });
  });

  it.each([
    ["gateNudges 2", { gateNudges: 2 }],
    ["gateNeeded as text", { gateNeeded: "yes" }]
  ])("A5 a record with %s is rejected", async (_name, patch) => {
    const tools = registry(mutation(), approvalRead());
    const saved = await pause(fixture(tools, [write(), turn(toolCall("inspect"))], suspend), gateOptions());
    Object.assign(checkpointOf(saved), patch);
    const after = fixture(tools, [done], approve);
    await expect(after.run({ ...gateOptions(), pendingToolTurn: saved })).rejects.toThrow("Invalid verify-before-finish checkpoint.");
  });

  it("A6 with the gate off the checkpoint record has exactly its earlier keys", async () => {
    const tools = registry(mutation(), approvalRead());
    const saved = await pause(fixture(tools, [write(), turn(toolCall("inspect"))], suspend), { verifyBeforeFinish: { maxContinuations: 2 } });
    expect(checkpointOf(saved)).toEqual({
      protocol: "omega-verify-before-finish/v1", plan: JSON.stringify(saved.messages.at(-1)!.toolCalls),
      needed: true, count: 0, handles: [], epoch: 2, handleEpochs: {}
    });
  });

  it("A7 with both options off there is no checkpoint metadata", async () => {
    const tools = registry(mutation(), approvalRead());
    const saved = await pause(fixture(tools, [write(), turn(toolCall("inspect"))], suspend), {});
    expect(Object.hasOwn(saved.messages.at(-1)?.metadata ?? {}, "omegaVerifyBeforeFinishCheckpoint")).toBe(false);
  });
});

describe("strict verify gate: rediscovery runs before the clear decision", () => {
  it("A8 a call that creates the first entry point cannot clear the gate through the fallback", async () => {
    let seen = false;
    const fake = gate({ found: () => seen });
    const policy = { ...fake.policy, onMutation: (call: ToolCall) => { fake.log.push(`mutation:${call.name}`); if (call.name === "shell") seen = true; } };
    const f = fixture(registry(mutation(), command()), [write(), turn(toolCall("shell")), done, done]);
    const output = await f.run({ verifyGate: policy });
    expect(output.verifyGate).toMatchObject({ nudges: 1, qualifyingChecks: 0, fallback: false });
    expect(f.nudges()).toBe(1);
    // The shell call is reported to the policy before the policy is first asked whether any entry point exists.
    expect(fake.log.indexOf("mutation:shell")).toBeGreaterThan(-1);
    expect(fake.log.indexOf("mutation:shell")).toBeLessThan(fake.log.indexOf("found"));
  });
});


// Deterministic runtime evidence for `VerifyGatePolicy.maxNudges`: the strict verify gate sends a finish back up to
// `maxNudges` times while no project check has passed after the last change, and a policy without the field keeps the
// single reminder of the default. A fake policy, a scripted provider and fixture tools only.
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, VERIFY_GATE_NUDGE_TEXT,
  type AgentSpec, type JsonObject, type Message, type ModelRequest, type ModelResponse, type RuntimePendingToolTurn,
  type ToolCall, type ToolDefinition, type ToolResult
} from "./index.js";
import type { OmegaRuntimeOptions, OmegaRuntimeRunOptions } from "./runtime.js";

const done: ModelResponse = { content: "Done." };
const toolCall = (name: string, args: JsonObject = {}, id = name): ToolCall => ({ id, name, arguments: args });
const turn = (...toolCalls: ToolCall[]): ModelResponse => ({ content: "", toolCalls });
const tool = (name: string, execute: ToolDefinition["execute"]): ToolDefinition => ({
  name, description: "Fixture", inputSchema: { type: "object" }, execute, annotations: { approval: { mode: "never" } }
});
// Outside the verification mutation set, so running it on resume cannot arm the gate.
const approvalRead = (): ToolDefinition => ({ ...tool("inspect", () => ({ read: true })),
  annotations: { readOnly: true, approval: { mode: "always" } } });
const suspend = { approveTool: () => { throw new Error("Approval suspended"); } };
const approve = { approveTool: () => ({ approved: true }) };

/** The project check: its first run fails, every later run passes. */
function projectCheck(): ToolDefinition {
  let calls = 0;
  return tool("shell", () => {
    calls += 1;
    return calls === 1
      ? { exitCode: 1, timedOut: false, stdout: "1 failed in 0.01s\n", stderr: "" }
      : { exitCode: 0, timedOut: false, stdout: "1 passed in 0.01s\n", stderr: "" };
  });
}

/** Entry points exist, a shell call invokes one, and a call shows a test ran when it exited 0. */
const policy = (extra: Record<string, unknown> = {}) => ({
  entryPointsFound: () => true,
  invokesEntryPoint: (call: ToolCall) => call.name === "shell",
  graderPathsAbsent: () => true,
  testsRan: (_call: ToolCall, result: ToolResult) =>
    result.content !== null && typeof result.content === "object" && !Array.isArray(result.content) &&
    (result.content as JsonObject).exitCode === 0,
  ...extra
});

function fixture(script: readonly ModelResponse[], extraTools: readonly ToolDefinition[] = [], options: Partial<OmegaRuntimeOptions> = {}) {
  const requests: ModelRequest[] = [];
  const tools = new ToolRegistry({ validateInput: true });
  tools.register(tool("file_write", () => ({ written: true })));
  tools.register(projectCheck());
  for (const item of extraTools) tools.register(item);
  const provider = { id: "gate-nudges-script", supports: ["text"] as const, async generate(request: ModelRequest) {
    requests.push({ ...request, messages: [...request.messages] });
    const response = script[requests.length - 1];
    if (response === undefined) throw new Error("Unexpected provider request");
    return response;
  } };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, trace: new InMemoryTraceSink(), maxTurns: 16, ...options });
  const spec: AgentSpec = { id: "gate-nudges", name: "Gate", instructions: "Do the task", model: provider.id,
    tools: tools.list().map((item) => item.name), sandbox: { mode: "none" } };
  return {
    requests,
    reminders: () => (requests.at(-1)?.messages ?? []).filter((message: Message) =>
      message.role === "user" && message.metadata?.runtimeContinuation === "verify_before_finish"),
    run: (runOptions: OmegaRuntimeRunOptions) => runtime.run(spec, { input: "Do the task", sessionId: "gate-nudges" }, runOptions)
  };
}

/** The requests' messages as JSON, without the wall-clock stamps the runtime puts in message metadata. */
const comparable = (requests: readonly ModelRequest[]): string =>
  JSON.stringify(requests.map((request) => request.messages), (key, value: unknown) => (key.endsWith("AtMs") ? undefined : value));

// A change, a finish, a failing check, a finish, a second change, a passing check, a finish.
const FIX_AFTER_FAILURE: readonly ModelResponse[] = [
  turn(toolCall("file_write", {}, "write-1")), done, turn(toolCall("shell", {}, "check-1")), done,
  turn(toolCall("file_write", {}, "write-2")), turn(toolCall("shell", {}, "check-2")), done
];

describe("VerifyGatePolicy.maxNudges", () => {
  it("with a budget of 3 the gate sends back each finish while the check fails, and the run ends after the passing check", async () => {
    const f = fixture(FIX_AFTER_FAILURE);
    const output = await f.run({ verifyGate: policy({ maxNudges: 3 }) as never });
    expect(f.requests).toHaveLength(7);
    expect(f.reminders()).toHaveLength(2);
    expect(f.reminders().every((message) => message.content === VERIFY_GATE_NUDGE_TEXT)).toBe(true);
    expect(output.verifyGate).toMatchObject({ nudges: 2, qualifyingChecks: 1, overridden: 0 });
    expect(output.content).toBe("Done.");
  });

  it("with a budget of 3 a run that does not check sends back three finishes, then allows the fourth and counts it", async () => {
    const f = fixture([turn(toolCall("file_write")), done, done, done, done]);
    const output = await f.run({ verifyGate: policy({ maxNudges: 3 }) as never });
    expect(f.requests).toHaveLength(5);
    expect(f.reminders()).toHaveLength(3);
    expect(output.verifyGate).toMatchObject({ nudges: 3, qualifyingChecks: 0, overridden: 1 });
  });

  it("a policy without the field sends one reminder, as a budget of 1 does, with the same requests", async () => {
    const absent = fixture(FIX_AFTER_FAILURE);
    const absentOutput = await absent.run({ verifyGate: policy() as never });
    const one = fixture(FIX_AFTER_FAILURE);
    const oneOutput = await one.run({ verifyGate: policy({ maxNudges: 1 }) as never });
    expect(absent.requests).toHaveLength(4);
    expect(absent.reminders()).toHaveLength(1);
    expect(absentOutput.verifyGate).toMatchObject({ nudges: 1, qualifyingChecks: 0, overridden: 1 });
    expect(comparable(one.requests)).toBe(comparable(absent.requests));
    expect(oneOutput.verifyGate).toEqual(absentOutput.verifyGate);
  });

  it.each([
    ["0", 0], ["6", 6], ["-1", -1], ["1.5", 1.5], ["NaN", Number.NaN], ["the text \"3\"", "3"], ["null", null]
  ])("a budget of %s is a RangeError before any model call", async (_name, value) => {
    const f = fixture(FIX_AFTER_FAILURE);
    await expect(f.run({ verifyGate: policy({ maxNudges: value }) as never })).rejects.toThrow(RangeError);
    expect(f.requests).toHaveLength(0);
  });

  it("the reminder keeps its first sentence and asks for a fix and a second run when the checks fail", () => {
    expect(VERIFY_GATE_NUDGE_TEXT.startsWith("Before finishing, run the project's own tests or checks after your last change and make sure they pass. ")).toBe(true);
    expect(VERIFY_GATE_NUDGE_TEXT).toContain("If they fail, fix the cause and run them again before finishing.");
  });
});

describe("VerifyGatePolicy.maxNudges across a resumed pending turn", () => {
  const checkpointOf = (saved: RuntimePendingToolTurn) =>
    saved.messages.at(-1)!.metadata!.omegaVerifyBeforeFinishCheckpoint as JsonObject;

  it("a saved turn with two reminders spent restores them: one more reminder, then the finish is allowed and counted", async () => {
    const gate = () => policy({ maxNudges: 3, invokesEntryPoint: () => false }) as never;
    let saved: RuntimePendingToolTurn | undefined;
    const before = fixture([turn(toolCall("file_write", {}, "w1")), done, turn(toolCall("file_write", {}, "w2")), done, turn(toolCall("inspect"))], [approvalRead()], suspend);
    await expect(before.run({ verifyGate: gate(), onToolApprovalPending: ({ index, messages }) => {
      saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn;
    } })).rejects.toThrow("Approval suspended");
    expect(saved).toBeDefined();
    expect(checkpointOf(saved!)).toMatchObject({ gateNeeded: true, gateNudges: 2 });

    const after = fixture([done, done], [approvalRead()], approve);
    const output = await after.run({ verifyGate: gate(), pendingToolTurn: saved });
    expect(after.requests).toHaveLength(2);
    expect(output.verifyGate).toMatchObject({ nudges: 3, overridden: 1 });
  });
});

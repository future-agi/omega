import { describe, expect, it, vi } from "vitest";

import { ProviderRegistry } from "./models.js";
import { OmegaRuntime, type RuntimeTurnCommittedHandler } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, Message, ModelDecline, ModelProvider, ModelRequest, ModelResponse, ToolCall } from "./types.js";

// Deterministic providers only. RED/GREEN execution is delegated to the composing lead.
type CommittedTurn = Parameters<RuntimeTurnCommittedHandler>[0];
const agent: AgentSpec = {
  id: "decline-commit-agent",
  name: "Decline commit agent",
  instructions: "Read the note when useful.",
  model: "decline-commit-model",
  tools: ["read_note"],
  sandbox: { mode: "none" }
};
const input = { input: "Read the note.", sessionId: "decline-commit-session" };
const readCall: ToolCall = { id: "call_read", name: "read_note", arguments: {} };
const notRunError = "not run: the provider declined this turn";

function declined(kind: ModelDecline["kind"], toolCalls: readonly ToolCall[] = [readCall]): ModelResponse {
  return {
    content: kind === "classifier_refusal" ? "No." : "",
    toolCalls: [...toolCalls],
    decline: { kind, providerReason: kind === "classifier_refusal" ? "refusal" : "SAFETY" }
  };
}

function fixture(responses: readonly ModelResponse[]) {
  const queue = [...responses];
  const generate = vi.fn(async (_request: ModelRequest): Promise<ModelResponse> => {
    const response = queue.shift();
    if (response === undefined) throw new Error("Unexpected model request.");
    return response;
  });
  const provider: ModelProvider = { id: agent.model, supports: ["text"], generate };
  const execute = vi.fn(() => ({ text: "fixture note" }));
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register({
      name: "read_note",
      description: "Read a fixture note.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true },
      execute
    }),
    trace,
    streaming: "off",
    maxTurns: 4
  });
  return { runtime, generate, execute, trace };
}

function latch() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

function notRunMessage(call: ToolCall): Message {
  return {
    role: "tool", name: call.name, toolCallId: call.id,
    content: JSON.stringify({ ok: false, error: notRunError })
  };
}

describe.each(["classifier_refusal", "content_blocked"] as const)("declined tool-turn commits: %s", (kind) => {
  it("commits the assembled transcript once after the plan and not-run result", async () => {
    const response = declined(kind);
    const f = fixture([response]);
    const order: string[] = [];
    const onToolPlan = vi.fn((_calls: readonly ToolCall[]) => { order.push("plan"); });
    const onToolResult = vi.fn(() => { order.push("result"); });
    const onTurnCommitted = vi.fn<RuntimeTurnCommittedHandler>(() => { order.push("commit"); });
    const onToolExecutionStarted = vi.fn();
    const onToolExecutionSettled = vi.fn();

    const output = await f.runtime.run(agent, input, {
      onToolPlan, onToolResult, onTurnCommitted, onToolExecutionStarted, onToolExecutionSettled
    });

    expect(order).toEqual(["plan", "result", "commit"]);
    expect(onToolPlan).toHaveBeenCalledTimes(1);
    expect(onToolPlan.mock.calls[0]?.[0]).toEqual([readCall]);
    expect(onToolResult).toHaveBeenCalledTimes(1);
    expect(onTurnCommitted).toHaveBeenCalledTimes(1);
    const [turn, context] = onTurnCommitted.mock.calls[0]!;
    expect(turn.index).toBe(0);
    expect(turn.messages).toEqual(output.messages);
    expect(turn.messages).not.toBe(output.messages);
    expect(turn.messages.slice(-2)).toEqual([
      { role: "assistant", content: response.content, toolCalls: [readCall] },
      notRunMessage(readCall)
    ]);
    expect(turn.receiptCarry).toEqual({
      protocol: "omega-society-receipt-carry/v0", messages: [],
      droppedReceiptBearing: false, unclassifiedMessages: 0
    });
    expect(context).toMatchObject({
      runId: output.id, traceId: output.traceId, sessionId: input.sessionId, agent
    });
    expect(output.decline).toEqual(response.decline);
    expect(output.content).toBe(response.content);
    expect(output.toolResults).toEqual([{
      id: readCall.id, name: readCall.name, ok: false, content: null, error: notRunError,
      metadata: { runtimeNotRun: "provider_declined", providerReason: response.decline!.providerReason }
    }]);
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.execute).not.toHaveBeenCalled();
    expect(onToolExecutionStarted).not.toHaveBeenCalled();
    expect(onToolExecutionSettled).not.toHaveBeenCalled();
  });

  it("awaits asynchronous persistence before finishing the declined run", async () => {
    const response = declined(kind);
    const f = fixture([response]);
    const entered = latch();
    const release = latch();
    let persisted = false;
    let settled = false;
    const onTurnCommitted = vi.fn<RuntimeTurnCommittedHandler>(async () => {
      entered.open();
      await release.promise;
      persisted = true;
    });
    const running = f.runtime.run(agent, input, { onTurnCommitted }).then(
      (value) => { settled = true; return { value, error: undefined }; },
      (error: unknown) => { settled = true; return { value: undefined, error }; }
    );
    try {
      // On RED the run finishes without ever entering the callback; no timeout is needed.
      expect(await Promise.race([
        entered.promise.then(() => "committing"), running.then(() => "finished")
      ])).toBe("committing");
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(settled).toBe(false);
      expect(persisted).toBe(false);
      expect(f.trace.events.some((event) => event.kind === "run.finished")).toBe(false);
    } finally {
      release.open();
      await running;
    }
    const result = await running;
    expect(result.error).toBeUndefined();
    expect(result.value?.decline).toEqual(response.decline);
    expect(result.value?.content).toBe(response.content);
    expect(persisted).toBe(true);
    expect(onTurnCommitted).toHaveBeenCalledTimes(1);
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it.each(["throw", "reject"] as const)("propagates a %s from the commit callback without retrying", async (mode) => {
    const f = fixture([declined(kind)]);
    const failure = new Error("DECLINE_CHECKPOINT_FAILED");
    const onToolPlan = vi.fn();
    const onToolResult = vi.fn();
    const onTurnCommitted = vi.fn<RuntimeTurnCommittedHandler>(() => {
      if (mode === "throw") throw failure;
      return Promise.reject(failure);
    });

    await expect(f.runtime.run(agent, input, { onToolPlan, onToolResult, onTurnCommitted })).rejects.toBe(failure);
    expect(onToolPlan).toHaveBeenCalledTimes(1);
    expect(onToolResult).toHaveBeenCalledTimes(1);
    expect(onTurnCommitted).toHaveBeenCalledTimes(1);
    expect(onTurnCommitted.mock.calls[0]?.[0].messages.slice(-2)).toEqual([
      { role: "assistant", content: kind === "classifier_refusal" ? "No." : "", toolCalls: [readCall] },
      notRunMessage(readCall)
    ]);
    expect(f.trace.events.some((event) => event.kind === "run.finished")).toBe(false);
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("control: a decline still returns when no commit callback is installed", async () => {
    const response = declined(kind);
    const f = fixture([response]);
    const output = await f.runtime.run(agent, input);
    expect(output.decline).toEqual(response.decline);
    expect(output.content).toBe(response.content);
    expect(output.messages.slice(-2)).toEqual([
      { role: "assistant", content: response.content, toolCalls: [readCall] },
      notRunMessage(readCall)
    ]);
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("control: a decline without tool calls does not invent a tool-turn commit", async () => {
    const response = declined(kind, []);
    const f = fixture([response]);
    const onTurnCommitted = vi.fn();
    const output = await f.runtime.run(agent, input, { onTurnCommitted });
    expect(output.decline).toEqual(response.decline);
    expect(output.content).toBe(response.content);
    expect(output.toolResults).toEqual([]);
    expect(onTurnCommitted).not.toHaveBeenCalled();
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.execute).not.toHaveBeenCalled();
  });
});

describe("declined tool-turn checkpoint boundaries", () => {
  it("includes all sibling results, injected messages and carried receipts before terminating", async () => {
    const second: ToolCall = { ...readCall, id: "call_second" };
    const response = declined("classifier_refusal", [readCall, second]);
    const f = fixture([response]);
    const injected: Message[] = [
      { role: "system", content: "HOST_RESULT_ONE" },
      { role: "system", content: "HOST_RESULT_TWO" }
    ];
    const carry: CommittedTurn["receiptCarry"] = {
      protocol: "omega-society-receipt-carry/v0",
      messages: [{ role: "tool", name: "verify_note", toolCallId: "prior_receipt", content: "PRIOR_RECEIPT" }],
      droppedReceiptBearing: false,
      unclassifiedMessages: 0
    };
    const order: string[] = [];
    const committed: CommittedTurn[] = [];
    const output = await f.runtime.run(agent, input, {
      receiptCarry: carry,
      onToolPlan: () => { order.push("plan"); },
      onToolResult: async (result) => {
        await Promise.resolve();
        order.push(result.id);
        return { action: "finalize", messages: injected[result.id === readCall.id ? 0 : 1]! };
      },
      onTurnCommitted: (turn) => { order.push("commit"); committed.push(turn); }
    });
    expect(order).toEqual(["plan", readCall.id, second.id, "commit"]);
    expect(committed).toHaveLength(1);
    expect(committed[0]?.messages.slice(-5)).toEqual([
      { role: "assistant", content: response.content, toolCalls: [readCall, second] },
      notRunMessage(readCall), notRunMessage(second), ...injected
    ]);
    expect(committed[0]?.messages).toEqual(output.messages);
    expect(committed[0]?.receiptCarry).toEqual(carry);
    expect(committed[0]?.receiptCarry).not.toBe(carry);
    expect(output.decline).toEqual(response.decline);
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("commits a later declined turn without altering an earlier transcript snapshot", async () => {
    const second: ToolCall = { ...readCall, id: "call_declined" };
    const response = declined("classifier_refusal", [second]);
    const f = fixture([{ content: "Reading.", toolCalls: [readCall] }, response]);
    const committed: CommittedTurn[] = [];
    const output = await f.runtime.run(agent, input, {
      onTurnCommitted: (turn) => { committed.push(turn); }
    });
    expect(committed.map((turn) => turn.index)).toEqual([0, 1]);
    expect(committed[0]?.messages.at(-1)).toMatchObject({ role: "tool", toolCallId: readCall.id });
    expect(committed[0]?.messages).toEqual(output.messages.slice(0, -2));
    expect(committed[1]?.messages).toEqual(output.messages);
    expect(committed[1]?.messages.slice(-2)).toEqual([
      { role: "assistant", content: response.content, toolCalls: [second] }, notRunMessage(second)
    ]);
    expect(output.decline).toEqual(response.decline);
    expect(f.generate).toHaveBeenCalledTimes(2);
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("control: ordinary/output-limited tool turns still commit once (limited=%s)", async (limited) => {
    const response: ModelResponse = {
      content: "Reading.", toolCalls: [readCall], ...(limited ? { raw: { finishReason: "length" } } : {})
    };
    const f = fixture([response, { content: "Done." }]);
    const committed: CommittedTurn[] = [];
    const output = await f.runtime.run(agent, input, {
      onTurnCommitted: (turn) => { committed.push(turn); }
    });
    expect(committed).toHaveLength(1);
    expect(committed[0]?.index).toBe(0);
    expect(committed[0]?.messages).toEqual(output.messages.slice(0, -1));
    expect(committed[0]?.messages.at(-1)).toMatchObject({ role: "tool", toolCallId: readCall.id });
    expect(output.decline).toBeUndefined();
    expect(output.content).toBe("Done.");
    expect(f.generate).toHaveBeenCalledTimes(2);
    expect(f.execute).toHaveBeenCalledTimes(limited ? 0 : 1);
    expect(output.toolResults[0]?.ok).toBe(!limited);
  });
});

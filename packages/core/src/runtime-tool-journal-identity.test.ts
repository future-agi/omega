import { describe, expect, it } from "vitest";
import {
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type Message,
  type ModelResponse,
  type RuntimePendingToolTurn,
  type ToolCall
} from "./index.js";

const agent: AgentSpec = {
  id: "journal-identity-agent",
  name: "Journal identity",
  instructions: "Perform the requested actions.",
  model: "scripted-journal-identity",
  tools: ["effect", "gate"],
  // W-ON-1: sourceTimestamps defaults ON and stamps assistant metadata; pin the opt-out for the unannotated-checkpoint check
  memory: { sourceTimestamps: false },
  sandbox: { mode: "none" }
};
const input = { input: "Perform the actions.", sessionId: "journal-identity-session" };
const effect = (id = "effect-call"): ToolCall => ({ id, name: "effect", arguments: {} });
const gate = (): ToolCall => ({ id: "gate-call", name: "gate", arguments: {} });
const turn = (...toolCalls: ToolCall[]): ModelResponse => ({ content: "", toolCalls });
const capped = (): ModelResponse => ({ ...turn(effect("capped-call")), raw: { finishReason: "length" } });
const done = (): ModelResponse => ({ content: "Done." });

function fixture(journalEnabled = true) {
  const store = new InMemoryOmegaDurableTaskJournalStore();
  let effects = 0;
  let gates = 0;
  const tools = new ToolRegistry()
    .register({
      name: "effect",
      description: "Count a mutating effect.",
      inputSchema: { type: "object", properties: {} },
      execute: () => ({ count: ++effects })
    })
    .register({
      name: "gate",
      description: "An approval-gated effect.",
      inputSchema: { type: "object", properties: {} },
      annotations: { approval: { mode: "always" } },
      execute: () => ({ count: ++gates })
    });
  const runtime = (responses: ModelResponse[], suspend = false) => new OmegaRuntime({
    providers: new ProviderRegistry().register({
      id: agent.model,
      supports: ["text"],
      async generate() {
        const response = responses.shift();
        if (response === undefined) throw new Error("Unexpected model dispatch.");
        return response;
      }
    }),
    tools,
    trace: new InMemoryTraceSink(),
    maxTurns: 8,
    streaming: "off",
    approveTool: () => {
      if (suspend) throw new Error("Approval suspended.");
      return { approved: true };
    },
    ...(journalEnabled ? { journal: { store, runId: "journal-identity-run" } } : {})
  });
  const pause = async (responses: ModelResponse[], pendingToolTurn?: RuntimePendingToolTurn) => {
    let saved: RuntimePendingToolTurn | undefined;
    await expect(runtime(responses, true).run(agent, input, {
      ...(pendingToolTurn === undefined ? {} : { pendingToolTurn }),
      onToolApprovalPending: ({ index, messages }) => {
        // Existing hosts persist index/messages only. Exercise a real JSON checkpoint round-trip,
        // not an in-memory identity map or a newly required top-level checkpoint field.
        saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn;
      }
    })).rejects.toThrow("Approval suspended.");
    expect(saved).toBeDefined();
    return saved!;
  };
  return { store, runtime, pause, effects: () => effects, gates: () => gates };
}

describe("runtime journal call identity across approval checkpoints", () => {
  it("does not repeat a journaled effect after an output-capped turn, even on repeated suspension", async () => {
    const f = fixture();
    const saved = await f.pause([capped(), turn(effect(), gate())]);
    expect(f.effects()).toBe(1);
    const [original] = await f.store.list({ taskId: "journal-identity-run", status: "succeeded" });
    expect(original).toBeDefined();

    const savedAgain = await f.pause([], saved);
    // DD-01: RC1 seeds the unallocated capped call, assigns occurrence 2, and executes again.
    expect(f.effects()).toBe(1);
    const result = await f.runtime([done()]).run(agent, input, { pendingToolTurn: savedAgain });
    expect(f.effects()).toBe(1);
    expect(f.gates()).toBe(1);
    expect(result.toolResults[0]?.metadata).toMatchObject({
      replayed: true, journalOccurrence: 1, journalStepId: original!.stepId
    });
    expect(await f.store.list({ taskId: "journal-identity-run", status: "succeeded" })).toHaveLength(2);
  });

  it("retains consumed counts across a capped turn and continues numbering after resume", async () => {
    const f = fixture();
    const saved = await f.pause([turn(effect("earlier")), capped(), turn(effect("pending"), gate())]);
    expect(f.effects()).toBe(2);
    const result = await f.runtime([turn(effect("later")), done()]).run(agent, input, { pendingToolTurn: saved });
    expect(f.effects()).toBe(3);
    const effects = result.toolResults.filter((result) => result.name === "effect");
    expect(effects.map((result) => result.metadata?.journalOccurrence)).toEqual([2, 3]);
    expect(effects[0]?.metadata?.replayed).toBe(true);
    expect(effects[1]?.metadata?.replayed).not.toBe(true);
    expect(await f.store.list({ taskId: "journal-identity-run", status: "succeeded" })).toHaveLength(4);
  });

  it("gives two indices containing the same ToolCall object distinct journal entries", async () => {
    const f = fixture();
    const shared = effect("shared-call");
    const result = await f.runtime([turn(shared, shared), done()]).run(agent, input);
    // DD-07: RC1's Map overwrites occurrence 1 with occurrence 2, so one action is omitted.
    expect(f.effects()).toBe(2);
    expect(result.toolResults.map((result) => result.metadata?.journalOccurrence)).toEqual([1, 2]);
    const entries = await f.store.list({ taskId: "journal-identity-run", status: "succeeded" });
    expect(entries).toHaveLength(2);
    expect(new Set(entries.map((entry) => entry.stepId)).size).toBe(2);

    const retryCall = effect("different-provider-id");
    const retry = await f.runtime([turn(retryCall, retryCall), done()]).run(agent, input);
    expect(f.effects()).toBe(2);
    expect(retry.toolResults.map((result) => result.metadata?.journalStepId)).toEqual(
      result.toolResults.map((result) => result.metadata?.journalStepId)
    );
    expect(retry.toolResults.every((result) => result.metadata?.replayed === true)).toBe(true);
  });

  it("keeps duplicate positions distinct through a serialized pending-turn resume", async () => {
    const f = fixture();
    const shared = effect("shared-call");
    const saved = await f.pause([turn(shared, shared, gate())]);
    expect(f.effects()).toBe(2);
    const result = await f.runtime([done()]).run(agent, input, { pendingToolTurn: saved });
    expect(f.effects()).toBe(2);
    expect(result.toolResults.slice(0, 2).map((result) => result.metadata?.journalOccurrence)).toEqual([1, 2]);
    expect(result.toolResults.slice(0, 2).every((result) => result.metadata?.replayed === true)).toBe(true);
  });

  it("restores allocated counts even if earlier messages have been compacted away", async () => {
    const f = fixture();
    const saved = await f.pause([turn(effect("earlier")), capped(), turn(effect("pending"), gate())]);
    const compacted: RuntimePendingToolTurn = {
      index: saved.index,
      messages: [{ role: "user", content: input.input }, saved.messages.at(-1)!]
    };
    const result = await f.runtime([done()]).run(agent, input, { pendingToolTurn: compacted });
    expect(f.effects()).toBe(2);
    expect(result.toolResults[0]?.metadata).toMatchObject({ replayed: true, journalOccurrence: 2 });
  });

  it("does not silently fall back to legacy numbering for an unsupported checkpoint version", async () => {
    const f = fixture();
    const saved = await f.pause([capped(), turn(effect(), gate())]);
    const invalid: RuntimePendingToolTurn = {
      index: saved.index,
      messages: saved.messages.map((message, index) => index === saved.messages.length - 1
        ? { ...message, metadata: { omegaRuntimeToolJournalCheckpoint: { protocol: "unknown", occurrences: [] } } }
        : message)
    };
    await expect(f.runtime([]).run(agent, input, { pendingToolTurn: invalid }))
      .rejects.toThrow("Invalid runtime tool journal checkpoint.");
    expect(f.effects()).toBe(1);
    expect(f.gates()).toBe(0);
  });

  it("resumes an unversioned RC1 checkpoint with RC1's history-based occurrence numbering", async () => {
    const f = fixture();
    await f.runtime([turn(effect()), done()]).run(agent, input);
    expect(f.effects()).toBe(1);
    // RC1 saved only the transcript, including this non-authoritative tool-result prose. Its
    // legacy behavior counts the capped call anyway. Do not guess a new allocation from the prose.
    const legacy: RuntimePendingToolTurn = {
      index: 1,
      messages: [
        { role: "system", content: agent.instructions },
        { role: "user", content: input.input },
        { role: "assistant", content: "", toolCalls: [effect("capped-call")] },
        {
          role: "tool", name: "effect", toolCallId: "capped-call",
          content: JSON.stringify({
            ok: false,
            error: "not run: the provider stopped this turn at its output limit (length), " +
              "so its tool calls may be cut short; send them again, fewer or smaller"
          })
        },
        { role: "assistant", content: "", toolCalls: [effect(), gate()] }
      ]
    };
    const result = await f.runtime([done()]).run(agent, input, { pendingToolTurn: legacy });
    expect(f.effects()).toBe(2);
    expect(result.toolResults[0]?.metadata?.journalOccurrence).toBe(2);
    expect(result.toolResults[0]?.metadata?.replayed).not.toBe(true);
    const retry = await f.runtime([done()]).run(agent, input, { pendingToolTurn: legacy });
    expect(f.effects()).toBe(2);
    expect(retry.toolResults[0]?.metadata).toMatchObject({ replayed: true, journalOccurrence: 2 });
  });

  it("leaves a checkpoint without a journal unannotated and retains its execution behavior", async () => {
    const f = fixture(false);
    const saved = await f.pause([capped(), turn(effect(), gate())]);
    expect(saved.messages.at(-1)?.metadata).toBeUndefined();
    const result = await f.runtime([done()]).run(agent, input, { pendingToolTurn: saved });
    expect(f.effects()).toBe(2);
    expect(result.toolResults[0]?.metadata?.journalStepId).toBeUndefined();
    expect(await f.store.list({ taskId: "journal-identity-run" })).toHaveLength(0);
  });
});

describe("runtime journal call identity across committed-turn checkpoints", () => {
  const MARKER = "omegaRuntimeToolJournalCommitted";
  const runA = async (f: ReturnType<typeof fixture>) => {
    let committed: Message[] = [];
    await f.runtime([turn(effect("first")), done()]).run(agent, input, {
      onTurnCommitted: ({ messages }) => { committed = JSON.parse(JSON.stringify(messages)) as Message[]; }
    });
    return committed;
  };
  const compactedFrom = (committed: Message[]): Message[] => [
    { role: "user", content: "Summary: the effect already ran once." },
    committed.at(-1)!
  ];

  it("stamps each committed turn with the run's allocation counts", async () => {
    const f = fixture();
    const committed = await runA(f);
    expect(committed.at(-1)?.metadata?.[MARKER]).toEqual({
      protocol: "omega-runtime-tool-journal-committed/v1",
      occurrences: [[expect.stringMatching(/^[a-f0-9]{64}$/), 1]]
    });
  });

  it("crash resume from a compacted committed checkpoint runs an intended repeat instead of replaying it", async () => {
    const f = fixture();
    const committed = await runA(f);
    expect(f.effects()).toBe(1);
    const result = await f.runtime([turn(effect("again")), done()]).run(agent, { ...input, history: compactedFrom(committed) });
    expect(f.effects()).toBe(2);
    expect(result.toolResults[0]?.metadata?.journalOccurrence).toBe(2);
    expect(result.toolResults[0]?.metadata?.replayed).not.toBe(true);
  });

  it("an approval checkpoint taken after resuming compacted history keeps the earlier allocation", async () => {
    const f = fixture();
    const committed = await runA(f);
    let saved: RuntimePendingToolTurn | undefined;
    await expect(f.runtime([turn(effect("again"), gate())], true).run(agent, { ...input, history: compactedFrom(committed) }, {
      onToolApprovalPending: ({ index, messages }) => { saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn; }
    })).rejects.toThrow("Approval suspended.");
    expect(saved).toBeDefined();
    const result = await f.runtime([done()]).run(agent, input, { pendingToolTurn: saved! });
    expect(f.effects()).toBe(2);
    expect(f.gates()).toBe(1);
    expect(result.toolResults.find((r) => r.name === "effect")?.metadata?.journalOccurrence).toBe(2);
  });

  it("skips a malformed committed marker and falls back to history-based numbering instead of refusing the run", async () => {
    const f = fixture();
    const history: Message[] = [{ role: "assistant", content: "x", metadata: { [MARKER]: { protocol: "unknown", occurrences: [] } } }];
    const result = await f.runtime([turn(effect()), done()]).run(agent, { ...input, history });
    expect(f.effects()).toBe(1);
    expect(result.toolResults[0]?.metadata?.journalOccurrence).toBe(1);
  });

  it("uses the last valid committed marker when a later one is malformed", async () => {
    const f = fixture();
    const committed = await runA(f);
    const history: Message[] = [
      committed.at(-1)!,
      { role: "assistant", content: "x", metadata: { [MARKER]: { protocol: "omega-runtime-tool-journal-committed/v1", occurrences: [["short", 0]] } } }
    ];
    const result = await f.runtime([turn(effect("again")), done()]).run(agent, { ...input, history });
    expect(f.effects()).toBe(2);
    expect(result.toolResults[0]?.metadata?.journalOccurrence).toBe(2);
  });

  it("counts calls kept after the marked message on top of the marker's counts", async () => {
    const f = fixture();
    const committed = await runA(f);
    const history: Message[] = [
      committed.at(-1)!,
      { role: "assistant", content: "", toolCalls: [effect("kept")] },
      { role: "tool", name: "effect", toolCallId: "kept", content: "{\"count\":2}" }
    ];
    const result = await f.runtime([turn(effect("third")), done()]).run(agent, { ...input, history });
    expect(result.toolResults[0]?.metadata?.journalOccurrence).toBe(3);
    expect(f.effects()).toBe(2);
  });

  it("history without a committed marker keeps history-based numbering", async () => {
    const f = fixture();
    await f.runtime([turn(effect("first")), done()]).run(agent, input);
    const history: Message[] = [
      { role: "assistant", content: "", toolCalls: [effect("first")] },
      { role: "tool", name: "effect", toolCallId: "first", content: "{\"count\":1}" }
    ];
    const result = await f.runtime([turn(effect("again")), done()]).run(agent, { ...input, history });
    expect(f.effects()).toBe(2);
    expect(result.toolResults[0]?.metadata?.journalOccurrence).toBe(2);
  });
});

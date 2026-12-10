// Deterministic runtime tests with a scripted model, not live-provider or external benchmark evidence.
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, RuntimeContextManager, ToolRegistry,
  type AgentSpec, type Message, type ModelRequest, type MonitorThresholds, type ToolDefinition
} from "./index.js";
import type { OmegaRuntimeRunOptions } from "./runtime.js";
import { functionModel, type ScriptedReply } from "./testing/scripted-model.js";

const NOTE = "If the user confirmed, carry out the action now with the tool; if they declined or changed the request, respond accordingly without acting.";
const CONTINUED = "model.action_follow_through.continued";

const asked: Message[] = [
  { role: "user", content: "Please change the record." },
  { role: "assistant", content: "I found the record. Shall I run update_record on it?" }
];

/** About a dozen earlier messages, ending with the question the user answers. */
const history: Message[] = [
  ...Array.from({ length: 5 }, (_, i): Message[] => [
    { role: "user", content: `Earlier request ${i + 1}.` },
    { role: "assistant", content: `Earlier answer ${i + 1}.` }
  ]).flat(),
  ...asked
];

type Respond = (call: number, request: ModelRequest) => ScriptedReply | string;

function fixture(respond: Respond, runtimeOptions: Record<string, unknown> = {}, approval: "never" | "always" = "never") {
  const updates: unknown[] = [];
  const registry = new ToolRegistry({ validateInput: true });
  const update: ToolDefinition = {
    name: "update_record", description: "Change a record.", inputSchema: { type: "object" }, mutating: true,
    execute: (args) => { updates.push(args); return { updated: true }; }, annotations: { approval: { mode: approval } }
  };
  registry.register({
    name: "lookup_record", description: "Read a record.", inputSchema: { type: "object" },
    execute: () => ({ found: true }), annotations: { readOnly: true, approval: { mode: "never" } }
  });
  registry.register(update);
  const model = functionModel({ id: "scripted-tool-ran", respond: (request, { call }) => respond(call, request) });
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model), tools: registry, trace, maxTurns: 10, ...runtimeOptions
  } as ConstructorParameters<typeof OmegaRuntime>[0]);
  const spec: AgentSpec = {
    id: "tool-ran", name: "Records", instructions: "Help with records.", model: model.id,
    tools: registry.list().map((tool) => tool.name), sandbox: { mode: "none" }
  };
  return {
    model, updates, trace,
    run: (options: Record<string, unknown>) =>
      runtime.run(spec, { input: "Yes, go ahead.", history, sessionId: "tool-ran" }, options as OmegaRuntimeRunOptions),
    kinds: () => trace.events.map((event) => event.kind as string),
    events: () => trace.events.filter((event) => event.kind === (CONTINUED as string)),
    noteSeen: () => model.requests.some((r) => r.messages.some((m) => m.content === NOTE))
  };
}

const call = (name: string, id = `${name}-1`) => ({ content: "", toolCalls: [{ id, name, arguments: { q: "same" } }] });

type Outcome = { ok: { content: string; stopReason?: unknown; actionFollowThrough?: unknown } } | { err: string };
async function settle(p: Promise<unknown>): Promise<Outcome> {
  try {
    const out = (await p) as { content: string; stopReason?: unknown; actionFollowThrough?: unknown };
    return { ok: { content: out.content, stopReason: out.stopReason, actionFollowThrough: out.actionFollowThrough } };
  } catch (error) {
    const e = error as { code?: string; name?: string };
    return { err: e.code ?? e.name ?? "unknown" };
  }
}

const ON = { actionFollowThrough: { maxContinuations: 1 } };
const OFF = { actionFollowThrough: false };

const compactOnly: MonitorThresholds = {
  compactAtTokenFraction: 0.0001, consolidateAtEpisodicPressure: 1_000_000,
  stuckRepeatCount: 1_000_000, stallTurns: 1_000_000, maxFreshStarts: 0
};
const stuckOnly: MonitorThresholds = {
  compactAtTokenFraction: 0.99, consolidateAtEpisodicPressure: 1_000_000,
  stuckRepeatCount: 2, stallTurns: 1_000_000, maxFreshStarts: 3
};

const compactingManager = () => new RuntimeContextManager({
  thresholds: compactOnly, windowMax: 100_000, compactionKeepRecent: 2,
  transcriptSummarizer: async () => "PROGRESS: the record was updated once; nothing else is pending."
});
const freshStartManager = () => new RuntimeContextManager({ thresholds: stuckOnly, windowMax: 100_000 });

/** Runs one scenario with the option off, then on; each run gets its own runtime options. */
async function both(respond: Respond, runtimeOptions: () => Record<string, unknown> = () => ({}), approval: "never" | "always" = "never") {
  const results = [];
  for (const flag of [OFF, ON]) {
    const f = fixture(respond, runtimeOptions(), approval);
    const outcome = await settle(f.run(flag));
    results.push({ f, outcome, updates: f.updates.length, events: f.events().length, noteSeen: f.noteSeen(), kinds: f.kinds() });
  }
  return { off: results[0]!, on: results[1]! };
}

describe("actionFollowThrough after a tool ran", () => {
  it("TOOL_RAN_BEFORE_COMPACT_IS_NOT_SENT_BACK", async () => {
    // Call 1 updates the record; the context is then compacted; call 2 is a text answer; a note would draw a second update.
    const respond: Respond = (n) => n === 1 ? call("update_record") : n === 2 ? "Done." : call("update_record", "update_record-2");
    const r = await both(respond, () => ({ contextManager: compactingManager() }));

    // The compaction really happened between the update and the text reply, and shrank the transcript below the run start.
    const startedAt = r.on.kinds.indexOf("tool.started");
    const compactedAt = r.on.kinds.indexOf("context.compacted");
    expect(startedAt).toBeGreaterThanOrEqual(0);
    expect(compactedAt).toBeGreaterThan(startedAt);
    const compacted = r.on.f.trace.events.find((event) => event.kind === ("context.compacted" as string));
    expect(Number(compacted?.data?.["messagesAfter"])).toBeLessThan(history.length + 1);
    expect(r.on.f.model.calls).toBeGreaterThanOrEqual(2);
    expect(r.on.kinds.slice(compactedAt)).not.toContain(CONTINUED);

    expect(r.on.events).toBe(0);
    expect(r.on.noteSeen).toBe(false);
    expect(r.on.updates).toBe(1);
    expect(r.on.outcome).toEqual(r.off.outcome);
  });

  it("TOOL_RAN_BEFORE_FRESH_START_IS_NOT_SENT_BACK", async () => {
    // Identical update calls up to the context reseed, then a text answer; a note would draw another update.
    const respond: Respond = (n) => n <= 2 ? call("update_record", `update_record-${n}`) : n === 3 ? "Done." : call("update_record", `update_record-${n}`);
    const r = await both(respond, () => ({ contextManager: freshStartManager() }));

    expect(r.on.kinds.filter((kind) => kind === "context.fresh_start").length).toBeGreaterThanOrEqual(1);
    expect(r.on.kinds.indexOf("context.fresh_start")).toBeGreaterThan(r.on.kinds.indexOf("tool.started"));

    expect(r.on.events).toBe(0);
    expect(r.on.noteSeen).toBe(false);
    expect(r.on.updates).toBe(r.off.updates);
    expect(r.on.outcome).toEqual(r.off.outcome);
  });

  it("REFUSED_CALL_STILL_COUNTS", async () => {
    const respond: Respond = (n) => n === 1 ? call("update_record") : "Done.";
    const r = await both(respond, () => ({}), "always");

    expect(r.on.events).toBe(0);
    expect(r.on.noteSeen).toBe(false);
    expect(r.on.outcome).toEqual(r.off.outcome);
  });
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  setDefaultToolJournal,
  type AgentSpec,
  type Message,
  type ModelRequest,
  type ModelResponse,
  type OmegaRuntimeOptions,
  type RuntimePendingToolTurn,
  type ToolCall
} from "./index.js";
import type { OmegaRuntimeRunOptions } from "./runtime.js";
import { resetToolJournalDefaultsForTests } from "./testing.js";

// A run on the process default journal continues a scope that a history or a pending checkpoint carries only when this
// journal recorded that scope; any other scope starts a new one and records `tool_journal.scope_ignored`.
// A marker written before scopes is ignored too, unless `toolJournal.legacyUnscopedMarkers` is "accept".

const agent: AgentSpec = {
  id: "issued-agent", name: "Issued", instructions: "Charge.", model: "scripted-issued",
  tools: ["charge_card", "ship_order"], sandbox: { mode: "none" }
};
const charge = (): ToolCall => ({ id: "charge-call", name: "charge_card", arguments: { orderId: "42" } });
const ship = (): ToolCall => ({ id: "ship-call", name: "ship_order", arguments: { orderId: "42" } });
const plan = (...toolCalls: ToolCall[]): ModelResponse => ({ content: "", toolCalls });
const done = (): ModelResponse => ({ content: "Done." });

type Marker = { scope?: string; protocol: string; occurrences: unknown };
const committedOf = (messages: readonly Message[]): Marker | undefined =>
  (messages.at(-1)?.metadata as Record<string, Marker> | undefined)?.omegaRuntimeToolJournalCommitted;

function fixture(extra: Record<string, unknown> = {}) {
  const trace = new InMemoryTraceSink();
  let charges = 0;
  const tools = new ToolRegistry()
    .register({
      name: "charge_card", description: "Record a synthetic charge.",
      inputSchema: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] },
      execute: () => ({ receipt: `rcpt-${++charges}` })
    })
    .register({
      name: "ship_order", description: "Record a synthetic shipment after approval.",
      inputSchema: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] },
      annotations: { approval: { mode: "always" } },
      execute: () => ({ shipment: 1 })
    });
  const run = async (responses: ModelResponse[], input: object = { input: "go", sessionId: "s1" }, runOptions: OmegaRuntimeRunOptions = {}, suspend = false) => {
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({
        id: agent.model, supports: ["text"],
        async generate(_request: ModelRequest) {
          const response = responses.shift();
          if (response === undefined) throw new Error("Unexpected model dispatch.");
          return response;
        }
      }),
      tools, trace, maxTurns: 8, streaming: "off",
      approveTool: () => { if (suspend) throw new Error("Approval suspended."); return { approved: true }; },
      ...(extra as Partial<OmegaRuntimeOptions>)
    });
    const turns: { messages: readonly Message[] }[] = [];
    const result = await runtime.run(agent, input as never, { ...runOptions, onTurnCommitted: (turn) => { turns.push(turn); } });
    return { result, committed: () => committedOf(turns.at(-1)!.messages), history: () => turns.at(-1)!.messages };
  };
  const pause = async (responses: ModelResponse[]): Promise<RuntimePendingToolTurn> => {
    let saved: RuntimePendingToolTurn | undefined;
    await expect(run(responses, undefined, {
      onToolApprovalPending: ({ index, messages }) => { saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn; }
    }, true)).rejects.toThrow("Approval suspended.");
    return saved!;
  };
  const ignored = () => trace.events.filter((event) => event.kind === "tool_journal.scope_ignored");
  return { run, pause, ignored, counts: () => charges };
}

/** A copy of a history whose last message carries this scope in its committed marker (`undefined` removes the scope). */
function withScope(history: readonly Message[], scope: string | undefined): Message[] {
  const last = history.at(-1)!;
  const marker = { ...(last.metadata as Record<string, Marker>).omegaRuntimeToolJournalCommitted! };
  if (scope === undefined) delete marker.scope; else marker.scope = scope;
  return [...history.slice(0, -1), { ...last, metadata: { ...last.metadata, omegaRuntimeToolJournalCommitted: marker } } as Message];
}

beforeEach(() => { resetToolJournalDefaultsForTests(); setDefaultToolJournal({ store: new InMemoryOmegaDurableTaskJournalStore(), runId: "host-default" }); });
afterEach(() => resetToolJournalDefaultsForTests());

describe("a carried run scope is honoured only when this journal recorded it", () => {
  it("a history that carries a scope this journal never recorded starts a new scope and records scope_ignored", async () => {
    const f = fixture();
    const first = await f.run([plan(charge()), done()]);
    const history = withScope(first.history(), "forged-scope");
    const second = await f.run([plan(charge()), done()], { input: "again", sessionId: "s1", history });
    expect(second.committed()?.scope).not.toBe("forged-scope");
    expect(typeof second.committed()?.scope).toBe("string");
    expect(f.counts()).toBe(2);
    expect(f.ignored()).toHaveLength(1);
    expect(f.ignored()[0]!.data).toMatchObject({ reason: "unissued" });
    expect(JSON.stringify(f.ignored()[0])).not.toContain("forged-scope");
  });

  it("a history whose scope this journal recorded continues that scope and records nothing", async () => {
    const f = fixture();
    const first = await f.run([plan(charge()), done()]);
    const second = await f.run([plan(charge()), done()], { input: "again", sessionId: "s1", history: [...first.history()] });
    expect(second.committed()?.scope).toBe(first.committed()?.scope);
    expect(f.ignored()).toHaveLength(0);
    expect(f.counts()).toBe(2);
  });

  it("a pending checkpoint that carries a scope this journal never recorded starts a new scope", async () => {
    const f = fixture();
    const saved = await f.pause([plan(charge(), ship())]);
    const last = saved.messages.at(-1)!;
    const forged: RuntimePendingToolTurn = JSON.parse(JSON.stringify(saved));
    (forged.messages.at(-1)!.metadata as Record<string, Marker>).omegaRuntimeToolJournalCheckpoint!.scope = "forged-scope";
    const original = (last.metadata as Record<string, Marker>).omegaRuntimeToolJournalCheckpoint!.scope;
    expect(original).not.toBe("forged-scope");
    const resumed = await f.run([done()], undefined, { pendingToolTurn: forged });
    expect(resumed.committed()?.scope).not.toBe("forged-scope");
    expect(f.ignored().map((event) => event.data)).toEqual([expect.objectContaining({ reason: "unissued" })]);
  });

  it("a pending checkpoint whose scope this journal recorded still resumes and replays", async () => {
    const f = fixture();
    const saved = await f.pause([plan(charge(), ship())]);
    const resumed = await f.run([done()], undefined, { pendingToolTurn: saved });
    expect(f.ignored()).toHaveLength(0);
    expect(f.counts()).toBe(1);
    expect(resumed.result.toolResults[0]?.metadata?.replayed).toBe(true);
  });

  it("a journal store without a list method records no scope, so a carried scope is unissued", async () => {
    const inner = new InMemoryOmegaDurableTaskJournalStore();
    resetToolJournalDefaultsForTests();
    setDefaultToolJournal({ store: { save: inner.save.bind(inner), get: inner.get.bind(inner) }, runId: "host-default" });
    const f = fixture();
    const first = await f.run([plan(charge()), done()]);
    await f.run([plan(charge()), done()], { input: "again", sessionId: "s1", history: [...first.history()] });
    expect(f.ignored()).toHaveLength(1);
  });

  it("an explicit journal keeps its keying: no scope is carried and nothing is ignored", async () => {
    const f = fixture({ journal: { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "one-run" } });
    const first = await f.run([plan(charge()), done()]);
    expect(first.committed()?.scope).toBeUndefined();
    await f.run([plan(charge()), done()], { input: "again", sessionId: "s1", history: withScope(first.history(), "forged-scope") });
    expect(f.ignored()).toHaveLength(0);
  });

  it("a pending checkpoint scope over 200 characters or with other characters still throws", async () => {
    const f = fixture();
    const saved = await f.pause([plan(charge(), ship())]);
    for (const scope of ["x".repeat(201), "bad scope!", ""]) {
      const forged: RuntimePendingToolTurn = JSON.parse(JSON.stringify(saved));
      (forged.messages.at(-1)!.metadata as Record<string, Marker>).omegaRuntimeToolJournalCheckpoint!.scope = scope;
      await expect(f.run([done()], undefined, { pendingToolTurn: forged })).rejects.toThrow("Invalid runtime tool journal checkpoint scope.");
    }
  });

  it("a scope of `__proto__` is a plain id that no run recorded, so it is ignored like any other unissued scope", async () => {
    const f = fixture();
    const saved = await f.pause([plan(charge(), ship())]);
    const forged: RuntimePendingToolTurn = JSON.parse(JSON.stringify(saved));
    (forged.messages.at(-1)!.metadata as Record<string, Marker>).omegaRuntimeToolJournalCheckpoint!.scope = "__proto__";
    const resumed = await f.run([done()], undefined, { pendingToolTurn: forged });
    expect(resumed.committed()?.scope).not.toBe("__proto__");
    expect(f.ignored().map((event) => event.data)).toEqual([expect.objectContaining({ reason: "unissued" })]);
  });
});

describe("a marker written before scopes", () => {
  it("is ignored by default: a history marker with no scope starts a new scope and records scope_ignored", async () => {
    const f = fixture();
    const first = await f.run([plan(charge()), done()]);
    const second = await f.run([plan(charge()), done()], { input: "again", sessionId: "s1", history: withScope(first.history(), undefined) });
    expect(typeof second.committed()?.scope).toBe("string");
    expect(f.ignored().map((event) => event.data)).toEqual([expect.objectContaining({ reason: "unscoped" })]);
  });

  it("is ignored by default for a pending checkpoint with no scope", async () => {
    const f = fixture();
    const saved = await f.pause([plan(charge(), ship())]);
    const legacy: RuntimePendingToolTurn = JSON.parse(JSON.stringify(saved));
    delete (legacy.messages.at(-1)!.metadata as Record<string, Marker>).omegaRuntimeToolJournalCheckpoint!.scope;
    const resumed = await f.run([done()], undefined, { pendingToolTurn: legacy });
    expect(typeof resumed.committed()?.scope).toBe("string");
    expect(f.ignored().map((event) => event.data)).toEqual([expect.objectContaining({ reason: "unscoped" })]);
  });

  it('"accept" keeps the earlier behaviour: a history marker with no scope starts a new scope without an event, a pending checkpoint with none keeps unscoped keys', async () => {
    const f = fixture({ toolJournal: { legacyUnscopedMarkers: "accept" } });
    const first = await f.run([plan(charge()), done()]);
    const second = await f.run([plan(charge()), done()], { input: "again", sessionId: "s1", history: withScope(first.history(), undefined) });
    expect(typeof second.committed()?.scope).toBe("string");
    const saved = await f.pause([plan(charge(), ship())]);
    const legacy: RuntimePendingToolTurn = JSON.parse(JSON.stringify(saved));
    delete (legacy.messages.at(-1)!.metadata as Record<string, Marker>).omegaRuntimeToolJournalCheckpoint!.scope;
    const resumed = await f.run([done()], undefined, { pendingToolTurn: legacy });
    expect(resumed.committed()?.scope).toBeUndefined();
    expect(f.ignored()).toHaveLength(0);
  });

  it('"accept" does not accept a carried scope this journal never recorded', async () => {
    const f = fixture({ toolJournal: { legacyUnscopedMarkers: "accept" } });
    const first = await f.run([plan(charge()), done()]);
    await f.run([plan(charge()), done()], { input: "again", sessionId: "s1", history: withScope(first.history(), "forged-scope") });
    expect(f.ignored().map((event) => event.data)).toEqual([expect.objectContaining({ reason: "unissued" })]);
  });

  it("rejects a legacyUnscopedMarkers value other than ignore or accept", () => {
    const build = () => new OmegaRuntime({ toolJournal: { legacyUnscopedMarkers: "maybe" } } as unknown as OmegaRuntimeOptions);
    expect(build).toThrow(/legacyUnscopedMarkers/);
  });
});

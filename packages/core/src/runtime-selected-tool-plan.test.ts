import { afterEach, describe, expect, it, vi } from "vitest";
import * as Runtime from "./runtime.js";
import * as JournalCheckpoint from "./runtime-tool-journal-checkpoint.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, JsonObject, Message, ModelResponse, ToolCall } from "./types.js";

// Namespace access and a structural option keep the tests-only revision executable before the
// additive public member exists. Missing behavior must fail an assertion, not module loading.
// These helpers return booleans only: failed assertions never render fixture values.
// Equality covers these JSON fixtures, ignoring prototypes and undefined object fields
// just as the original toEqual checks do. Array order and length remain significant.
function sameFixture(actual: unknown, expected: unknown): boolean {
  if (Object.is(actual, expected)) return true;
  if (actual === null || expected === null || typeof actual !== "object" || typeof expected !== "object") return false;
  if (Array.isArray(actual) || Array.isArray(expected)) {
    if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) return false;
  }
  const left = actual as Record<string, unknown>, right = expected as Record<string, unknown>;
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
  return leftKeys.length === rightKeys.length && leftKeys.every((key) => Object.hasOwn(right, key) && sameFixture(left[key], right[key]));
}
function singleOccurrence(value: unknown): boolean {
  if (!Array.isArray(value) || value.length !== 1) return false;
  const entry: unknown = value[0];
  return Array.isArray(entry) && entry.length === 2
    && (typeof entry[0] === "string" || entry[0] instanceof String) && Object.is(entry[1], 1);
}
async function rejectsWith(promise: Promise<unknown>, expected: Error): Promise<boolean> {
  try { await promise; return false; } catch (caught) { return caught === expected; }
}

interface SelectedPlan {
  readonly transcript: readonly Message[];
  readonly checkpoint?: JsonObject;
  readonly allocating: boolean;
  readonly frame: "fresh" | "restored" | "routed";
}
type Options = Runtime.OmegaRuntimeRunOptions & {
  readonly onSelectedToolPlan?: (envelope: SelectedPlan) => void | Promise<void>;
};
const agent: AgentSpec = {
  id: "selected-plan-agent", name: "Selected plan", instructions: "Perform the actions.",
  model: "selected-plan-model", tools: ["effect", "gate"], sandbox: { mode: "none" },
  // W-ON-1: sourceTimestamps defaults ON and stamps assistant metadata; pin the opt-out so transcript fixtures stay exact
  memory: { sourceTimestamps: false }
};
const input = { input: "Perform the actions.", sessionId: "selected-plan-session" };
const call = (id: string, name = "effect"): ToolCall => ({ id, name, arguments: { nested: { value: 1 } } });
const turn = (...toolCalls: ToolCall[]): ModelResponse => ({ content: "selected preamble", toolCalls });
const done = (): ModelResponse => ({ content: "Done." });
const pending = (calls: ToolCall[]): Runtime.RuntimePendingToolTurn => ({
  index: 0, messages: [
    { role: "system", content: agent.instructions }, { role: "user", content: input.input },
    { role: "assistant", content: "restored preamble", toolCalls: calls }
  ]
});
function fixture(responses: ModelResponse[], extra: Partial<Runtime.OmegaRuntimeOptions> = {}, journal = true) {
  const events: string[] = [];
  const executed: string[] = [];
  const trace = new InMemoryTraceSink();
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const tools = new ToolRegistry();
  for (const name of ["effect", "gate"]) tools.register({
    name, description: "Scripted effect.", inputSchema: { type: "object", additionalProperties: true },
    ...(name === "gate" ? { annotations: { approval: { mode: "always" as const } } } : {}),
    execute: () => { events.push(`execute:${name}`); executed.push(name); return { ok: true }; }
  });
  const runtime = new Runtime.OmegaRuntime({
    providers: new ProviderRegistry().register({
      id: agent.model, supports: ["text"], generate: async () => {
        const response = responses.shift();
        if (response === undefined) throw new Error("Unexpected model dispatch.");
        return response;
      }
    }),
    tools, trace, streaming: "off", maxTurns: 8, toolConcurrency: 2,
    approveTool: () => ({ approved: true }),
    ...(journal ? { journal: { store, runId: "selected-plan-run" } } : {}), ...extra
  });
  const run = (options: Options = {}) => runtime.run(agent, input, options);
  return { runtime, run, events, executed, trace, store };
}
function observeAllocations(events: string[]) {
  const original = JournalCheckpoint.allocateRuntimeToolJournalTurn;
  return vi.spyOn(JournalCheckpoint, "allocateRuntimeToolJournalTurn").mockImplementation((...args) => {
    const allocation = original(...args);
    events.push("allocated");
    return allocation;
  });
}
afterEach(() => vi.restoreAllMocks());

// selected tool plan checkpoint boundary
describe("STP", () => {
  // fires once per allocating plan after append, claim and allocation, before dispatch
  it("STP-01", async () => {
    const first = call("first"), second = call("second");
    const f = fixture([turn(first), turn(second), done()]);
    const allocations = observeAllocations(f.events);
    const seen: SelectedPlan[] = [];
    const output = await f.run({
      onToolPlan: () => { f.events.push("plan"); },
      toolCallBudget: { claim: (requested) => { f.events.push("claim"); return { admitted: requested, remaining: 8 }; } },
      onSelectedToolPlan: async (envelope) => {
        f.events.push("selected"); seen.push(envelope);
        expect(allocations.mock.calls.length === seen.length, "STP-01: check 01 allocation count expectation").toBe(true);
        expect(envelope.checkpoint === allocations.mock.results.at(-1)?.value.checkpoint, "STP-01: check 02 identity or scalar expectation").toBe(true);
        expect(envelope.allocating === true, "STP-01: check 03 identity or scalar expectation").toBe(true);
        expect(envelope.frame === "fresh", "STP-01: check 04 identity or scalar expectation").toBe(true);
        expect(sameFixture(envelope.transcript.at(-1), { role: "assistant", content: "selected preamble", toolCalls: [seen.length === 1 ? first : second] }), "STP-01: check 05 fixture structure expectation").toBe(true);
        expect((f.executed).length === seen.length - 1, "STP-01: check 06 collection length expectation").toBe(true);
        await Promise.resolve();
        expect((f.executed).length === seen.length - 1, "STP-01: check 07 collection length expectation").toBe(true);
      }
    });
    expect((seen).length === 2, "STP-01: check 08 collection length expectation").toBe(true);
    expect(sameFixture(f.events, ["plan", "claim", "allocated", "selected", "execute:effect", "plan", "claim", "allocated", "selected", "execute:effect"]), "STP-01: check 09 fixture structure expectation").toBe(true);
    for (const envelope of seen) expect(sameFixture(envelope.transcript, output.messages.slice(0, envelope.transcript.length)), "STP-01: check 10 fixture structure expectation").toBe(true);
    expect(sameFixture(seen[0]?.checkpoint?.occurrences, []), "STP-01: check 11 fixture structure expectation").toBe(true);
    expect(singleOccurrence(seen[1]?.checkpoint?.occurrences), "STP-01: check 12 fixture structure expectation").toBe(true);
    expect(seen[0]?.transcript.length < seen[1]!.transcript.length, "STP-01: check 13 transcript growth expectation").toBe(true);
  });

  // hands the exact allocation checkpoint object to the later approval suspension
  it("STP-02", async () => {
    const suspended = new Error("Approval suspended.");
    const f = fixture([turn(call("earlier")), turn(call("sibling"), call("gate", "gate"))], { approveTool: () => { throw suspended; } });
    const allocations = observeAllocations(f.events);
    const seen: SelectedPlan[] = [];
    let saved: Runtime.RuntimePendingToolTurn | undefined;
    expect(await rejectsWith(f.run({
      onSelectedToolPlan: (envelope) => { seen.push(envelope); },
      onToolApprovalPending: (value) => { saved = value; }
    }), suspended), "STP-02: check 01 rejects with original error").toBe(true);
    expect((seen).length === 2, "STP-02: check 02 collection length expectation").toBe(true);
    expect(saved !== undefined, "STP-02: check 03 value exists").toBe(true);
    expect(seen[1]?.checkpoint === allocations.mock.results[1]?.value.checkpoint, "STP-02: check 04 identity or scalar expectation").toBe(true);
    expect(saved!.messages.at(-1)?.metadata?.omegaRuntimeToolJournalCheckpoint === seen[1]?.checkpoint, "STP-02: check 05 identity or scalar expectation").toBe(true);
    expect(sameFixture(seen[1]?.transcript, [
      ...saved!.messages.slice(0, -1),
      { role: "assistant", content: "selected preamble", toolCalls: [call("sibling"), call("gate", "gate")] }
    ]), "STP-02: check 06 fixture structure expectation").toBe(true);
    expect(sameFixture(f.executed, ["effect", "effect"]), "STP-02: check 07 fixture structure expectation").toBe(true);
  });

  // marks an output-capped non-allocating plan without inventing a checkpoint
  it("STP-03", async () => {
    const f = fixture([{ ...turn(call("cut")), raw: { finishReason: "length" } }, turn(call("admitted")), done()]);
    const allocations = observeAllocations(f.events);
    const seen: SelectedPlan[] = [];
    await f.run({
      toolCallBudget: { claim: (requested) => { f.events.push("claim"); return { admitted: requested, remaining: 8 }; } },
      onSelectedToolPlan: (envelope) => {
        f.events.push("selected"); seen.push(envelope);
        expect(allocations.mock.calls.length === seen.length - 1, "STP-03: check 01 allocation count expectation").toBe(true);
      }
    });
    expect((seen).length === 2, "STP-03: check 02 collection length expectation").toBe(true);
    expect(seen[0]?.allocating === false, "STP-03: check 03 identity or scalar expectation").toBe(true);
    expect(Object.hasOwn(seen[0]!, "checkpoint") === false, "STP-03: check 04 identity or scalar expectation").toBe(true);
    expect(sameFixture(seen[0]?.transcript.at(-1)?.toolCalls, [call("cut")]), "STP-03: check 05 fixture structure expectation").toBe(true);
    expect(sameFixture(seen[1]?.checkpoint?.occurrences, []), "STP-03: check 06 fixture structure expectation").toBe(true);
    expect(sameFixture(f.events, ["claim", "selected", "claim", "allocated", "selected", "execute:effect"]), "STP-03: check 07 fixture structure expectation").toBe(true);
  });

  // reports declined plans without a claim, allocation or dispatch
  it("STP-04", async () => {
    const f = fixture([{ ...turn(call("declined")), decline: { kind: "classifier_refusal", providerReason: "refusal" } }]);
    const allocations = observeAllocations(f.events);
    const seen: SelectedPlan[] = [];
    const claims: number[] = [];
    const output = await f.run({
      toolCallBudget: { claim: (requested) => { claims.push(requested); return { admitted: requested, remaining: 8 }; } },
      onSelectedToolPlan: (envelope) => { seen.push(envelope); }
    });
    expect((seen).length === 1, "STP-04: check 01 collection length expectation").toBe(true);
    expect(seen[0]?.allocating === false, "STP-04: check 02 identity or scalar expectation").toBe(true);
    expect(Object.hasOwn(seen[0]!, "checkpoint") === false, "STP-04: check 03 identity or scalar expectation").toBe(true);
    expect(sameFixture(seen[0]?.transcript.at(-1)?.toolCalls, [call("declined")]), "STP-04: check 04 fixture structure expectation").toBe(true);
    expect(allocations.mock.calls.length === 0, "STP-04: check 05 no allocation expectation").toBe(true);
    expect(sameFixture(claims, []), "STP-04: check 06 fixture structure expectation").toBe(true);
    expect(sameFixture(f.executed, []), "STP-04: check 07 fixture structure expectation").toBe(true);
    expect(output.toolResults[0]?.ok === false, "STP-04: check 08 identity or scalar expectation").toBe(true);
  });

  // reports finalization-only plans without allocating or dispatching them
  it("STP-05", async () => {
    const f = fixture([turn(call("first")), turn(call("finalization")), done()], { maxTurns: 1 });
    const allocations = observeAllocations(f.events);
    const seen: SelectedPlan[] = [];
    await f.run({ onSelectedToolPlan: (envelope) => { seen.push(envelope); } });
    expect(sameFixture(seen.map((envelope) => envelope.allocating), [true, false]), "STP-05: check 01 fixture structure expectation").toBe(true);
    expect(Object.hasOwn(seen[1]!, "checkpoint") === false, "STP-05: check 02 identity or scalar expectation").toBe(true);
    expect(allocations.mock.calls.length === 1, "STP-05: check 03 allocation count expectation").toBe(true);
    expect(sameFixture(f.executed, ["effect"]), "STP-05: check 04 fixture structure expectation").toBe(true);
  });

  // marks a journal-disabled plan non-allocating but still runs its tools
  it("STP-06", async () => {
    const f = fixture([turn(call("ordinary")), done()], {}, false);
    const seen: SelectedPlan[] = [];
    await f.run({ onSelectedToolPlan: (envelope) => { seen.push(envelope); } });
    expect((seen).length === 1, "STP-06: check 01 collection length expectation").toBe(true);
    expect(seen[0]?.allocating === false, "STP-06: check 02 identity or scalar expectation").toBe(true);
    expect(Object.hasOwn(seen[0]!, "checkpoint") === false, "STP-06: check 03 identity or scalar expectation").toBe(true);
    expect(sameFixture(f.executed, ["effect"]), "STP-06: check 04 fixture structure expectation").toBe(true);
  });

  // labels a restored turn before a fresh dual-process response and ignores discarded candidates
  it("STP-07", async () => {
    const discarded = turn(call("discarded", "gate"));
    const selected = turn(call("routed"));
    let fastCalls = 0, slowCalls = 0;
    const f = fixture([], { dualProcess: {
      deriveSignal: () => ({ novelty: 0.1, confidence: 0.9, risk: "low", metacognitiveCheckAvailable: true }),
      fast: async () => ++fastCalls === 1 ? discarded : done(),
      verify: (response) => response !== discarded,
      slow: async () => { slowCalls += 1; return selected; }
    } });
    const seen: SelectedPlan[] = [];
    await f.run({ pendingToolTurn: pending([call("restored")]), onSelectedToolPlan: (envelope) => { seen.push(envelope); } });
    expect(sameFixture(seen.map((envelope) => envelope.frame), ["restored", "fresh"]), "STP-07: check 01 fixture structure expectation").toBe(true);
    expect(sameFixture(seen.map((envelope) => envelope.transcript.at(-1)?.toolCalls?.[0]?.id), ["restored", "routed"]), "STP-07: check 02 fixture structure expectation").toBe(true);
    expect(seen.every((envelope) => envelope.allocating) === true, "STP-07: check 03 identity or scalar expectation").toBe(true);
    expect(slowCalls === 1, "STP-07: check 04 identity or scalar expectation").toBe(true);
    expect(sameFixture(f.executed, ["effect", "effect"]), "STP-07: check 05 fixture structure expectation").toBe(true);
  });

  // freezes the null-prototype envelope, detached transcript and actual checkpoint
  it("STP-08", async () => {
    const original = call("freeze");
    const f = fixture([turn(original), done()]);
    const seen: SelectedPlan[] = [];
    const output = await f.run({ onSelectedToolPlan: (envelope) => {
      seen.push(envelope);
      expect(Object.getPrototypeOf(envelope) === null, "STP-08: check 01 null prototype expectation").toBe(true);
      expect(Object.isFrozen(envelope) === true, "STP-08: check 02 identity or scalar expectation").toBe(true);
      expect(Object.isFrozen(envelope.transcript) === true, "STP-08: check 03 identity or scalar expectation").toBe(true);
      const last = envelope.transcript.at(-1)!;
      const copied = last.toolCalls![0]!;
      for (const value of [last, last.toolCalls, copied, copied.arguments, copied.arguments.nested, envelope.checkpoint, envelope.checkpoint?.occurrences]) {
        expect(Object.isFrozen(value) === true, "STP-08: check 04 identity or scalar expectation").toBe(true);
      }
      expect(copied !== original, "STP-08: check 05 identity or scalar expectation").toBe(true);
      expect(Reflect.set(copied.arguments.nested as object, "value", 9) === false, "STP-08: check 06 identity or scalar expectation").toBe(true);
      expect(Reflect.set(envelope.checkpoint!, "occurrences", []) === false, "STP-08: check 07 identity or scalar expectation").toBe(true);
      expect(Object.isFrozen(original.arguments) === false, "STP-08: check 08 identity or scalar expectation").toBe(true);
    } });
    expect((seen).length === 1, "STP-08: check 09 collection length expectation").toBe(true);
    expect(output.messages.length > seen[0]!.transcript.length, "STP-08: check 10 transcript growth expectation").toBe(true);
    (original.arguments.nested as JsonObject).value = 7;
    expect(sameFixture(seen[0]!.transcript.at(-1)!.toolCalls![0]!.arguments.nested, { value: 1 }), "STP-08: check 11 fixture structure expectation").toBe(true);
  });

  // onToolPlan throw fails closed for a fresh plan and preserves the original error
  it("STP-09", async () => {
    const frame = "fresh" as "fresh" | "restored" | "dual-process";
    const error = new Error("Selected plan refused.");
    const selected = turn(call("a"), call("b"));
    const f = fixture([selected, done()], frame === "dual-process" ? { dualProcess: {
      deriveSignal: () => ({ novelty: 0.1, confidence: 0.9, risk: "low" }),
      fast: async () => selected, slow: async () => selected
    } } : {});
    const refuse = () => { if (("throw" as "throw" | "reject") === "throw") throw error; return Promise.reject(error); };
    const options: Options = { ["onToolPlan"]: refuse, ...(frame === "restored" ? { pendingToolTurn: pending(selected.toolCalls!) } : {}) };
    expect(await rejectsWith(f.run(options), error), "STP-09: check 01 rejects with original error").toBe(true);
    expect(sameFixture(f.executed, []), "STP-09: check 02 fixture structure expectation").toBe(true);
    expect(sameFixture(await f.store.list({ taskId: "selected-plan-run" }), []), "STP-09: check 03 fixture structure expectation").toBe(true);
    expect((f.trace.events.filter((event) => event.kind === "run.failed")).length === 1, "STP-09: check 04 collection length expectation").toBe(true);
    expect(f.trace.events.some((event) => event.kind === "tool.started") === false, "STP-09: check 05 identity or scalar expectation").toBe(true);
  });

  // onToolPlan throw fails closed for a restored plan and preserves the original error
  it("STP-10", async () => {
    const frame = "restored" as "fresh" | "restored" | "dual-process";
    const error = new Error("Selected plan refused.");
    const selected = turn(call("a"), call("b"));
    const f = fixture([selected, done()], frame === "dual-process" ? { dualProcess: {
      deriveSignal: () => ({ novelty: 0.1, confidence: 0.9, risk: "low" }),
      fast: async () => selected, slow: async () => selected
    } } : {});
    const refuse = () => { if (("throw" as "throw" | "reject") === "throw") throw error; return Promise.reject(error); };
    const options: Options = { ["onToolPlan"]: refuse, ...(frame === "restored" ? { pendingToolTurn: pending(selected.toolCalls!) } : {}) };
    expect(await rejectsWith(f.run(options), error), "STP-10: check 01 rejects with original error").toBe(true);
    expect(sameFixture(f.executed, []), "STP-10: check 02 fixture structure expectation").toBe(true);
    expect(sameFixture(await f.store.list({ taskId: "selected-plan-run" }), []), "STP-10: check 03 fixture structure expectation").toBe(true);
    expect((f.trace.events.filter((event) => event.kind === "run.failed")).length === 1, "STP-10: check 04 collection length expectation").toBe(true);
    expect(f.trace.events.some((event) => event.kind === "tool.started") === false, "STP-10: check 05 identity or scalar expectation").toBe(true);
  });

  // onToolPlan throw fails closed for a dual-process plan and preserves the original error
  it("STP-11", async () => {
    const frame = "dual-process" as "fresh" | "restored" | "dual-process";
    const error = new Error("Selected plan refused.");
    const selected = turn(call("a"), call("b"));
    const f = fixture([selected, done()], frame === "dual-process" ? { dualProcess: {
      deriveSignal: () => ({ novelty: 0.1, confidence: 0.9, risk: "low" }),
      fast: async () => selected, slow: async () => selected
    } } : {});
    const refuse = () => { if (("throw" as "throw" | "reject") === "throw") throw error; return Promise.reject(error); };
    const options: Options = { ["onToolPlan"]: refuse, ...(frame === "restored" ? { pendingToolTurn: pending(selected.toolCalls!) } : {}) };
    expect(await rejectsWith(f.run(options), error), "STP-11: check 01 rejects with original error").toBe(true);
    expect(sameFixture(f.executed, []), "STP-11: check 02 fixture structure expectation").toBe(true);
    expect(sameFixture(await f.store.list({ taskId: "selected-plan-run" }), []), "STP-11: check 03 fixture structure expectation").toBe(true);
    expect((f.trace.events.filter((event) => event.kind === "run.failed")).length === 1, "STP-11: check 04 collection length expectation").toBe(true);
    expect(f.trace.events.some((event) => event.kind === "tool.started") === false, "STP-11: check 05 identity or scalar expectation").toBe(true);
  });

  // onToolPlan reject fails closed for a fresh plan and preserves the original error
  it("STP-12", async () => {
    const frame = "fresh" as "fresh" | "restored" | "dual-process";
    const error = new Error("Selected plan refused.");
    const selected = turn(call("a"), call("b"));
    const f = fixture([selected, done()], frame === "dual-process" ? { dualProcess: {
      deriveSignal: () => ({ novelty: 0.1, confidence: 0.9, risk: "low" }),
      fast: async () => selected, slow: async () => selected
    } } : {});
    const refuse = () => { if (("reject" as "throw" | "reject") === "throw") throw error; return Promise.reject(error); };
    const options: Options = { ["onToolPlan"]: refuse, ...(frame === "restored" ? { pendingToolTurn: pending(selected.toolCalls!) } : {}) };
    expect(await rejectsWith(f.run(options), error), "STP-12: check 01 rejects with original error").toBe(true);
    expect(sameFixture(f.executed, []), "STP-12: check 02 fixture structure expectation").toBe(true);
    expect(sameFixture(await f.store.list({ taskId: "selected-plan-run" }), []), "STP-12: check 03 fixture structure expectation").toBe(true);
    expect((f.trace.events.filter((event) => event.kind === "run.failed")).length === 1, "STP-12: check 04 collection length expectation").toBe(true);
    expect(f.trace.events.some((event) => event.kind === "tool.started") === false, "STP-12: check 05 identity or scalar expectation").toBe(true);
  });

  // onToolPlan reject fails closed for a restored plan and preserves the original error
  it("STP-13", async () => {
    const frame = "restored" as "fresh" | "restored" | "dual-process";
    const error = new Error("Selected plan refused.");
    const selected = turn(call("a"), call("b"));
    const f = fixture([selected, done()], frame === "dual-process" ? { dualProcess: {
      deriveSignal: () => ({ novelty: 0.1, confidence: 0.9, risk: "low" }),
      fast: async () => selected, slow: async () => selected
    } } : {});
    const refuse = () => { if (("reject" as "throw" | "reject") === "throw") throw error; return Promise.reject(error); };
    const options: Options = { ["onToolPlan"]: refuse, ...(frame === "restored" ? { pendingToolTurn: pending(selected.toolCalls!) } : {}) };
    expect(await rejectsWith(f.run(options), error), "STP-13: check 01 rejects with original error").toBe(true);
    expect(sameFixture(f.executed, []), "STP-13: check 02 fixture structure expectation").toBe(true);
    expect(sameFixture(await f.store.list({ taskId: "selected-plan-run" }), []), "STP-13: check 03 fixture structure expectation").toBe(true);
    expect((f.trace.events.filter((event) => event.kind === "run.failed")).length === 1, "STP-13: check 04 collection length expectation").toBe(true);
    expect(f.trace.events.some((event) => event.kind === "tool.started") === false, "STP-13: check 05 identity or scalar expectation").toBe(true);
  });

  // onToolPlan reject fails closed for a dual-process plan and preserves the original error
  it("STP-14", async () => {
    const frame = "dual-process" as "fresh" | "restored" | "dual-process";
    const error = new Error("Selected plan refused.");
    const selected = turn(call("a"), call("b"));
    const f = fixture([selected, done()], frame === "dual-process" ? { dualProcess: {
      deriveSignal: () => ({ novelty: 0.1, confidence: 0.9, risk: "low" }),
      fast: async () => selected, slow: async () => selected
    } } : {});
    const refuse = () => { if (("reject" as "throw" | "reject") === "throw") throw error; return Promise.reject(error); };
    const options: Options = { ["onToolPlan"]: refuse, ...(frame === "restored" ? { pendingToolTurn: pending(selected.toolCalls!) } : {}) };
    expect(await rejectsWith(f.run(options), error), "STP-14: check 01 rejects with original error").toBe(true);
    expect(sameFixture(f.executed, []), "STP-14: check 02 fixture structure expectation").toBe(true);
    expect(sameFixture(await f.store.list({ taskId: "selected-plan-run" }), []), "STP-14: check 03 fixture structure expectation").toBe(true);
    expect((f.trace.events.filter((event) => event.kind === "run.failed")).length === 1, "STP-14: check 04 collection length expectation").toBe(true);
    expect(f.trace.events.some((event) => event.kind === "tool.started") === false, "STP-14: check 05 identity or scalar expectation").toBe(true);
  });

  // onSelectedToolPlan throw fails closed for a fresh plan and preserves the original error
  it("STP-15", async () => {
    const frame = "fresh" as "fresh" | "restored" | "dual-process";
    const error = new Error("Selected plan refused.");
    const selected = turn(call("a"), call("b"));
    const f = fixture([selected, done()], frame === "dual-process" ? { dualProcess: {
      deriveSignal: () => ({ novelty: 0.1, confidence: 0.9, risk: "low" }),
      fast: async () => selected, slow: async () => selected
    } } : {});
    const refuse = () => { if (("throw" as "throw" | "reject") === "throw") throw error; return Promise.reject(error); };
    const options: Options = { ["onSelectedToolPlan"]: refuse, ...(frame === "restored" ? { pendingToolTurn: pending(selected.toolCalls!) } : {}) };
    expect(await rejectsWith(f.run(options), error), "STP-15: check 01 rejects with original error").toBe(true);
    expect(sameFixture(f.executed, []), "STP-15: check 02 fixture structure expectation").toBe(true);
    expect(sameFixture(await f.store.list({ taskId: "selected-plan-run" }), []), "STP-15: check 03 fixture structure expectation").toBe(true);
    expect((f.trace.events.filter((event) => event.kind === "run.failed")).length === 1, "STP-15: check 04 collection length expectation").toBe(true);
    expect(f.trace.events.some((event) => event.kind === "tool.started") === false, "STP-15: check 05 identity or scalar expectation").toBe(true);
  });

  // onSelectedToolPlan throw fails closed for a restored plan and preserves the original error
  it("STP-16", async () => {
    const frame = "restored" as "fresh" | "restored" | "dual-process";
    const error = new Error("Selected plan refused.");
    const selected = turn(call("a"), call("b"));
    const f = fixture([selected, done()], frame === "dual-process" ? { dualProcess: {
      deriveSignal: () => ({ novelty: 0.1, confidence: 0.9, risk: "low" }),
      fast: async () => selected, slow: async () => selected
    } } : {});
    const refuse = () => { if (("throw" as "throw" | "reject") === "throw") throw error; return Promise.reject(error); };
    const options: Options = { ["onSelectedToolPlan"]: refuse, ...(frame === "restored" ? { pendingToolTurn: pending(selected.toolCalls!) } : {}) };
    expect(await rejectsWith(f.run(options), error), "STP-16: check 01 rejects with original error").toBe(true);
    expect(sameFixture(f.executed, []), "STP-16: check 02 fixture structure expectation").toBe(true);
    expect(sameFixture(await f.store.list({ taskId: "selected-plan-run" }), []), "STP-16: check 03 fixture structure expectation").toBe(true);
    expect((f.trace.events.filter((event) => event.kind === "run.failed")).length === 1, "STP-16: check 04 collection length expectation").toBe(true);
    expect(f.trace.events.some((event) => event.kind === "tool.started") === false, "STP-16: check 05 identity or scalar expectation").toBe(true);
  });

  // onSelectedToolPlan throw fails closed for a dual-process plan and preserves the original error
  it("STP-17", async () => {
    const frame = "dual-process" as "fresh" | "restored" | "dual-process";
    const error = new Error("Selected plan refused.");
    const selected = turn(call("a"), call("b"));
    const f = fixture([selected, done()], frame === "dual-process" ? { dualProcess: {
      deriveSignal: () => ({ novelty: 0.1, confidence: 0.9, risk: "low" }),
      fast: async () => selected, slow: async () => selected
    } } : {});
    const refuse = () => { if (("throw" as "throw" | "reject") === "throw") throw error; return Promise.reject(error); };
    const options: Options = { ["onSelectedToolPlan"]: refuse, ...(frame === "restored" ? { pendingToolTurn: pending(selected.toolCalls!) } : {}) };
    expect(await rejectsWith(f.run(options), error), "STP-17: check 01 rejects with original error").toBe(true);
    expect(sameFixture(f.executed, []), "STP-17: check 02 fixture structure expectation").toBe(true);
    expect(sameFixture(await f.store.list({ taskId: "selected-plan-run" }), []), "STP-17: check 03 fixture structure expectation").toBe(true);
    expect((f.trace.events.filter((event) => event.kind === "run.failed")).length === 1, "STP-17: check 04 collection length expectation").toBe(true);
    expect(f.trace.events.some((event) => event.kind === "tool.started") === false, "STP-17: check 05 identity or scalar expectation").toBe(true);
  });

  // onSelectedToolPlan reject fails closed for a fresh plan and preserves the original error
  it("STP-18", async () => {
    const frame = "fresh" as "fresh" | "restored" | "dual-process";
    const error = new Error("Selected plan refused.");
    const selected = turn(call("a"), call("b"));
    const f = fixture([selected, done()], frame === "dual-process" ? { dualProcess: {
      deriveSignal: () => ({ novelty: 0.1, confidence: 0.9, risk: "low" }),
      fast: async () => selected, slow: async () => selected
    } } : {});
    const refuse = () => { if (("reject" as "throw" | "reject") === "throw") throw error; return Promise.reject(error); };
    const options: Options = { ["onSelectedToolPlan"]: refuse, ...(frame === "restored" ? { pendingToolTurn: pending(selected.toolCalls!) } : {}) };
    expect(await rejectsWith(f.run(options), error), "STP-18: check 01 rejects with original error").toBe(true);
    expect(sameFixture(f.executed, []), "STP-18: check 02 fixture structure expectation").toBe(true);
    expect(sameFixture(await f.store.list({ taskId: "selected-plan-run" }), []), "STP-18: check 03 fixture structure expectation").toBe(true);
    expect((f.trace.events.filter((event) => event.kind === "run.failed")).length === 1, "STP-18: check 04 collection length expectation").toBe(true);
    expect(f.trace.events.some((event) => event.kind === "tool.started") === false, "STP-18: check 05 identity or scalar expectation").toBe(true);
  });

  // onSelectedToolPlan reject fails closed for a restored plan and preserves the original error
  it("STP-19", async () => {
    const frame = "restored" as "fresh" | "restored" | "dual-process";
    const error = new Error("Selected plan refused.");
    const selected = turn(call("a"), call("b"));
    const f = fixture([selected, done()], frame === "dual-process" ? { dualProcess: {
      deriveSignal: () => ({ novelty: 0.1, confidence: 0.9, risk: "low" }),
      fast: async () => selected, slow: async () => selected
    } } : {});
    const refuse = () => { if (("reject" as "throw" | "reject") === "throw") throw error; return Promise.reject(error); };
    const options: Options = { ["onSelectedToolPlan"]: refuse, ...(frame === "restored" ? { pendingToolTurn: pending(selected.toolCalls!) } : {}) };
    expect(await rejectsWith(f.run(options), error), "STP-19: check 01 rejects with original error").toBe(true);
    expect(sameFixture(f.executed, []), "STP-19: check 02 fixture structure expectation").toBe(true);
    expect(sameFixture(await f.store.list({ taskId: "selected-plan-run" }), []), "STP-19: check 03 fixture structure expectation").toBe(true);
    expect((f.trace.events.filter((event) => event.kind === "run.failed")).length === 1, "STP-19: check 04 collection length expectation").toBe(true);
    expect(f.trace.events.some((event) => event.kind === "tool.started") === false, "STP-19: check 05 identity or scalar expectation").toBe(true);
  });

  // onSelectedToolPlan reject fails closed for a dual-process plan and preserves the original error
  it("STP-20", async () => {
    const frame = "dual-process" as "fresh" | "restored" | "dual-process";
    const error = new Error("Selected plan refused.");
    const selected = turn(call("a"), call("b"));
    const f = fixture([selected, done()], frame === "dual-process" ? { dualProcess: {
      deriveSignal: () => ({ novelty: 0.1, confidence: 0.9, risk: "low" }),
      fast: async () => selected, slow: async () => selected
    } } : {});
    const refuse = () => { if (("reject" as "throw" | "reject") === "throw") throw error; return Promise.reject(error); };
    const options: Options = { ["onSelectedToolPlan"]: refuse, ...(frame === "restored" ? { pendingToolTurn: pending(selected.toolCalls!) } : {}) };
    expect(await rejectsWith(f.run(options), error), "STP-20: check 01 rejects with original error").toBe(true);
    expect(sameFixture(f.executed, []), "STP-20: check 02 fixture structure expectation").toBe(true);
    expect(sameFixture(await f.store.list({ taskId: "selected-plan-run" }), []), "STP-20: check 03 fixture structure expectation").toBe(true);
    expect((f.trace.events.filter((event) => event.kind === "run.failed")).length === 1, "STP-20: check 04 collection length expectation").toBe(true);
    expect(f.trace.events.some((event) => event.kind === "tool.started") === false, "STP-20: check 05 identity or scalar expectation").toBe(true);
  });

  // propagates a non-allocating plan rejection before another model turn or tool dispatch
  it("STP-21", async () => {
    const error = new Error("Selected plan refused.");
    const f = fixture([{ ...turn(call("cut")), raw: { finishReason: "length" } }, turn(call("later")), done()]);
    expect(await rejectsWith(f.run({ onSelectedToolPlan: () => Promise.reject(error) }), error), "STP-21: check 01 rejects with original error").toBe(true);
    expect(sameFixture(f.executed, []), "STP-21: check 02 fixture structure expectation").toBe(true);
  });

  // leaves existing hooks, checkpoint mutability and dispatch unchanged when absent
  it("STP-22", async () => {
    const f = fixture([turn(call("old")), done()]);
    const allocations = observeAllocations(f.events);
    await f.run({ onToolPlan: () => { f.events.push("plan"); } });
    expect(sameFixture(f.events, ["plan", "allocated", "execute:effect"]), "STP-22: check 01 fixture structure expectation").toBe(true);
    expect(Object.isFrozen(allocations.mock.results[0]?.value.checkpoint) === false, "STP-22: check 02 identity or scalar expectation").toBe(true);
  });
});

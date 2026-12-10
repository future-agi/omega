import { describe, expect, it } from "vitest";
import * as Framework from "./framework.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import type { JsonObject, Message, ModelProvider, ToolCall } from "./types.js";
import type { RuntimePendingToolTurn } from "./runtime.js";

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
type Options = Framework.OmegaAppRunOptions & { readonly onSelectedToolPlan?: (envelope: SelectedPlan) => void | Promise<void> };
const call = (id: string, name = "effect"): ToolCall => ({ id, name, arguments: {} });
function fixture(suspend = false) {
  const executed: string[] = [];
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const suspended = new Error("Approval suspended.");
  const providers: ModelProvider[] = ["first", "second"].map((id) => ({
    id, supports: ["text"], generate: async (request) => {
      if (!request.messages.some((message) => message.role === "tool" && message.toolCallId === id)) {
        return { content: id, toolCalls: [call(id, id === "second" && suspend ? "gate" : "effect")] };
      }
      return id === "first" ? { content: "Continue.", handoff: { toAgentId: "second", reason: "Continue." } } : { content: "Done." };
    }
  }));
  const app = Framework.createOmega({
    providers, autoTracing: false, streaming: "off", defaultAgent: "first",
    agents: [
      { id: "first", name: "First", instructions: "Work.", model: "first", tools: ["effect"], handoffs: ["second"], sandbox: { mode: "none" } },
      { id: "second", name: "Second", instructions: "Work.", model: "second", tools: ["effect", "gate"], sandbox: { mode: "none" } }
    ],
    tools: ["effect", "gate"].map((name) => ({
      name, description: "Scripted effect.", inputSchema: { type: "object" as const, properties: {} },
      ...(name === "gate" ? { annotations: { approval: { mode: "always" as const } } } : {}),
      execute: () => { executed.push(name); return { ok: true }; }
    })),
    approveTool: () => { if (suspend) throw suspended; return { approved: true }; }
  });
  const run = (options: Options = {}) => app.run("Work.", {
    sessionId: "selected-handoff-session", maxHandoffs: 1,
    journal: { store, runId: "selected-handoff-run" }, ...options
  });
  return { run, executed, store, suspended };
}

// selected plan across native routed frames
describe("STPH", () => {
  // forwards the envelope through a fresh producer and a real routed handoff
  it("STPH-01", async () => {
    const restored = false;
    const f = fixture();
    const seen: SelectedPlan[] = [];
    const plannedAgents: string[] = [];
    const saved: RuntimePendingToolTurn = { index: 0, messages: [
      { role: "system", content: "Work." }, { role: "user", content: "Work." },
      { role: "assistant", content: "first", toolCalls: [call("first")] }
    ] };
    const output = await f.run({
      ...(restored ? { pendingToolTurn: saved } : {}),
      metadata: { handoffFrom: ["caller-spoof"] },
      onToolPlan: (_calls, context) => { plannedAgents.push(context.agent.id); },
      onSelectedToolPlan: (envelope) => {
        expect((f.executed).length === seen.length, "STPH-01: check 01 collection length expectation").toBe(true);
        seen.push(envelope);
        expect(Object.getPrototypeOf(envelope) === null, "STPH-01: check 02 null prototype expectation").toBe(true);
        expect(Object.isFrozen(envelope) === true, "STPH-01: check 03 identity or scalar expectation").toBe(true);
        expect(Object.isFrozen(envelope.transcript) === true, "STPH-01: check 04 identity or scalar expectation").toBe(true);
      }
    });
    expect(sameFixture(seen.map((envelope) => envelope.frame), [restored ? "restored" : "fresh", "routed"]), "STPH-01: check 05 fixture structure expectation").toBe(true);
    expect(seen.every((envelope) => envelope.allocating) === true, "STPH-01: check 06 identity or scalar expectation").toBe(true);
    expect(sameFixture(seen.map((envelope) => envelope.transcript.at(-1)?.toolCalls), [[call("first")], [call("second")]]), "STPH-01: check 07 fixture structure expectation").toBe(true);
    expect(sameFixture(seen[0]?.checkpoint?.occurrences, []), "STPH-01: check 08 fixture structure expectation").toBe(true);
    expect(singleOccurrence(seen[1]?.checkpoint?.occurrences), "STPH-01: check 09 fixture structure expectation").toBe(true);
    expect(sameFixture(plannedAgents, ["first", "second"]), "STPH-01: check 10 fixture structure expectation").toBe(true);
    expect(sameFixture(f.executed, ["effect", "effect"]), "STPH-01: check 11 fixture structure expectation").toBe(true);
    expect(sameFixture(output.metadata?.handoffChain, ["first", "second"]), "STPH-01: check 12 fixture structure expectation").toBe(true);
  });

  // forwards the envelope through a restored producer and a real routed handoff
  it("STPH-02", async () => {
    const restored = true;
    const f = fixture();
    const seen: SelectedPlan[] = [];
    const plannedAgents: string[] = [];
    const saved: RuntimePendingToolTurn = { index: 0, messages: [
      { role: "system", content: "Work." }, { role: "user", content: "Work." },
      { role: "assistant", content: "first", toolCalls: [call("first")] }
    ] };
    const output = await f.run({
      ...(restored ? { pendingToolTurn: saved } : {}),
      metadata: { handoffFrom: ["caller-spoof"] },
      onToolPlan: (_calls, context) => { plannedAgents.push(context.agent.id); },
      onSelectedToolPlan: (envelope) => {
        expect((f.executed).length === seen.length, "STPH-02: check 01 collection length expectation").toBe(true);
        seen.push(envelope);
        expect(Object.getPrototypeOf(envelope) === null, "STPH-02: check 02 null prototype expectation").toBe(true);
        expect(Object.isFrozen(envelope) === true, "STPH-02: check 03 identity or scalar expectation").toBe(true);
        expect(Object.isFrozen(envelope.transcript) === true, "STPH-02: check 04 identity or scalar expectation").toBe(true);
      }
    });
    expect(sameFixture(seen.map((envelope) => envelope.frame), [restored ? "restored" : "fresh", "routed"]), "STPH-02: check 05 fixture structure expectation").toBe(true);
    expect(seen.every((envelope) => envelope.allocating) === true, "STPH-02: check 06 identity or scalar expectation").toBe(true);
    expect(sameFixture(seen.map((envelope) => envelope.transcript.at(-1)?.toolCalls), [[call("first")], [call("second")]]), "STPH-02: check 07 fixture structure expectation").toBe(true);
    expect(sameFixture(seen[0]?.checkpoint?.occurrences, []), "STPH-02: check 08 fixture structure expectation").toBe(true);
    expect(singleOccurrence(seen[1]?.checkpoint?.occurrences), "STPH-02: check 09 fixture structure expectation").toBe(true);
    expect(sameFixture(plannedAgents, ["first", "second"]), "STPH-02: check 10 fixture structure expectation").toBe(true);
    expect(sameFixture(f.executed, ["effect", "effect"]), "STPH-02: check 11 fixture structure expectation").toBe(true);
    expect(sameFixture(output.metadata?.handoffChain, ["first", "second"]), "STPH-02: check 12 fixture structure expectation").toBe(true);
  });

  // shares the routed frame's checkpoint object with its approval suspension
  it("STPH-03", async () => {
    const f = fixture(true);
    const seen: SelectedPlan[] = [];
    let checkpoint: unknown;
    expect(await rejectsWith(f.run({
      onSelectedToolPlan: (envelope) => { seen.push(envelope); },
      onToolApprovalPending: ({ messages }) => { checkpoint = messages.at(-1)?.metadata?.omegaRuntimeToolJournalCheckpoint; }
    }), f.suspended), "STPH-03: check 01 rejects with original error").toBe(true);
    expect(sameFixture(seen.map((envelope) => envelope.frame), ["fresh", "routed"]), "STPH-03: check 02 fixture structure expectation").toBe(true);
    expect(checkpoint === seen[1]?.checkpoint, "STPH-03: check 03 identity or scalar expectation").toBe(true);
    expect(sameFixture(f.executed, ["effect"]), "STPH-03: check 04 fixture structure expectation").toBe(true);
  });

  // throw refuses every tool of the routed plan, not the completed producer
  it("STPH-04", async () => {
    const failure = "throw" as "throw" | "reject";
    const f = fixture();
    const error = new Error("Routed plan refused.");
    expect(await rejectsWith(f.run({ onSelectedToolPlan: (envelope) => {
      if (envelope.frame !== "routed") return;
      if (failure === "throw") throw error;
      return Promise.reject(error);
    } }), error), "STPH-04: check 01 rejects with original error").toBe(true);
    expect(sameFixture(f.executed, ["effect"]), "STPH-04: check 02 fixture structure expectation").toBe(true);
    expect((await f.store.list({ taskId: "selected-handoff-run", status: "succeeded" })).length === 1, "STPH-04: check 03 collection length expectation").toBe(true);
  });

  // reject refuses every tool of the routed plan, not the completed producer
  it("STPH-05", async () => {
    const failure = "reject" as "throw" | "reject";
    const f = fixture();
    const error = new Error("Routed plan refused.");
    expect(await rejectsWith(f.run({ onSelectedToolPlan: (envelope) => {
      if (envelope.frame !== "routed") return;
      if (failure === "throw") throw error;
      return Promise.reject(error);
    } }), error), "STPH-05: check 01 rejects with original error").toBe(true);
    expect(sameFixture(f.executed, ["effect"]), "STPH-05: check 02 fixture structure expectation").toBe(true);
    expect((await f.store.list({ taskId: "selected-handoff-run", status: "succeeded" })).length === 1, "STPH-05: check 03 collection length expectation").toBe(true);
  });
});

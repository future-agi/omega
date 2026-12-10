// Deterministic regression: room must account for every middleware entry that debits a shared counter.
import { describe, expect, it } from "vitest";
import { counterSharing, withCallCounters } from "./call-counters.js";
import {
  InMemoryTraceSink, OmegaRunLimitExceededError, OmegaRuntime, ProviderRegistry, ToolRegistry,
  modelCallLimitMiddleware, toolCallLimitMiddleware, type CallLimitStore, type RuntimeMiddleware, type RuntimeMiddlewareContext
} from "./index.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec } from "./types.js";

const toolNames = ["update_record", "mark-done"];
const agent: AgentSpec = { id: "records", name: "Records", instructions: "Help with records.", model: "stacked-counters",
  tools: toolNames, sandbox: { mode: "none" } };
const sessionId = "stacked-counters-session";
const draft = "I can do that.";
const answer = "Record handled.";
const primeInput = "Update record 3.";
const writeCalls = (names: readonly string[]) => ({ toolCalls: names.map((name) => ({ id: name, name, arguments: {} })) });

function recordingStore() {
  const counts = new Map<string, number>();
  const store: CallLimitStore = {
    async get(key) { return counts.get(key); },
    async set(key, count) { counts.set(key, count); }
  };
  return { store, counts };
}

function fixture(middleware: RuntimeMiddleware[], proposedTools: readonly string[] = toolNames) {
  const trace = new InMemoryTraceSink();
  const writes: string[] = [];
  const model = functionModel({ id: agent.model, respond: (request) => {
    const last = request.messages.at(-1);
    if (last?.metadata?.runtimeContinuation === "action_follow_through") return writeCalls(proposedTools);
    if (last?.role === "tool") return answer;
    if (last?.content === primeInput) return writeCalls(["update_record"]);
    return draft;
  } });
  const tools = new ToolRegistry();
  for (const name of toolNames) {
    tools.register({ name, description: "Change a record.", inputSchema: { type: "object" }, mutating: true,
      annotations: { approval: { mode: "never" } }, execute() { writes.push(name); return "ok"; } });
  }
  const runtime = new OmegaRuntime({ middleware, trace, maxTurns: 8, providers: new ProviderRegistry().register(model), tools });
  return {
    async prime() {
      expect((await runtime.run(agent, { sessionId, input: primeInput })).content).toBe(answer);
      expect(writes).toEqual(["update_record"]);
    },
    async probe() {
      let code: string | undefined;
      const output = await runtime.run(agent, { sessionId, input: proposedTools.length === 1 ? "Yes." : "Yes, both", history: [
        { role: "user", content: "Review record 7." },
        { role: "assistant", content: `Shall I run ${proposedTools.join(" and ")}?` }
      ] }).catch((error: unknown) => {
        if (!(error instanceof OmegaRunLimitExceededError)) throw error;
        code = error.code;
      });
      return { requests: model.calls, notes: trace.events.filter((event) => event.kind === "model.action_follow_through.continued").length,
        writes: writes.sort(), skipped: trace.events.filter((event) => event.kind === "model.action_follow_through.skipped").map((event) => event.data),
        content: output?.content, code };
    }
  };
}

const skipped = (reason: string) => ({ requests: 1, notes: 0, writes: [], skipped: [{ turn: 0, reason }], content: draft, code: undefined });
const continued = (writes: readonly string[]) => ({ requests: 3, notes: 1, writes: [...writes].sort(), skipped: [], content: answer, code: undefined });

describe("follow-through with stacked call-limit counters", () => {
  it.each([
    { limits: [6, 5], fits: false },
    { limits: [6, 6], fits: true }
  ])("counts two debits per model request with thread limits $limits", async ({ limits, fits }) => {
    const { store, counts } = recordingStore();
    const middleware = limits.map((threadLimit) => modelCallLimitMiddleware({ store, threadLimit, exitBehavior: "end" }));
    expect(await fixture(middleware, ["update_record"]).probe()).toEqual(fits ? continued(["update_record"]) : skipped("model_call_room"));
    expect([...counts.values()]).toEqual([fits ? 6 : 2]);
  });

  it.each([
    { limits: [3, 2], fits: false },
    // After priming, 3 slots on the tighter cap fit two tools only if each tool is incorrectly counted once.
    { limits: [5, 4], fits: false },
    { limits: [6, 5], fits: true }
  ])("counts two debits per tool with primed thread limits $limits", async ({ limits, fits }) => {
    const { store, counts } = recordingStore();
    await fixture([toolCallLimitMiddleware({ store, threadLimit: 5, exitBehavior: "end" })]).prime();
    expect([...counts.values()]).toEqual([1]);
    const middleware = limits.map((threadLimit) => toolCallLimitMiddleware({ store, threadLimit, exitBehavior: "end" }));
    expect(await fixture(middleware).probe()).toEqual(fits ? continued(toolNames) : skipped("tool_slot"));
    expect([...counts.values()]).toEqual([fits ? 5 : 1]);
  });

  it.each([2, 4])("counts a repeated tool limiter twice at runLimit %i", async (runLimit) => {
    const limiter = toolCallLimitMiddleware({ runLimit, exitBehavior: "end" });
    expect(await fixture([limiter, limiter]).probe()).toEqual(runLimit === 4 ? continued(toolNames) : skipped("tool_slot"));
  });

  it("does not combine the wildcard and scoped thread counters in the same store", async () => {
    const { store, counts } = recordingStore();
    const wildcard = () => toolCallLimitMiddleware({ store, threadLimit: 3, exitBehavior: "end" });
    const scoped = () => toolCallLimitMiddleware({ store, threadLimit: 2, toolName: "update_record", exitBehavior: "end" });
    await fixture([wildcard(), scoped()]).prime();
    expect([...counts.values()]).toEqual([1, 1]);
    expect(await fixture([wildcard(), scoped()]).probe()).toEqual(continued(toolNames));
    expect([...counts.values()]).toEqual([3, 2]);
  });
});

const context: RuntimeMiddlewareContext = { agent, sessionId, runId: "run", traceId: "trace", turn: 0, state: new Map() };

describe("counterSharing", () => {
  it("counts sharing by entry position and uses the largest sharing group for each entry", () => {
    const first = {}, second = {};
    const overlap = withCallCounters({ name: "limit" }, () => [first, second, first]);
    const repeated = withCallCounters({ name: "limit" }, () => [first]);
    const other = withCallCounters({ name: "limit" }, () => [second]);
    const independent = withCallCounters({ name: "limit" }, () => [{}]);
    expect(counterSharing([overlap, repeated, repeated, other, independent, { name: "limit" }], context)).toEqual([3, 3, 3, 2, 1, 1]);
  });

  it("shares only matching store keys and counts each entry once across tool names", () => {
    const { store } = recordingStore();
    const options = { store, threadLimit: 5 };
    const middleware = [toolCallLimitMiddleware(options), toolCallLimitMiddleware(options),
      toolCallLimitMiddleware({ ...options, toolName: "update_record" }),
      toolCallLimitMiddleware({ ...options, toolName: "update_record" }),
      toolCallLimitMiddleware({ ...options, store: recordingStore().store }), modelCallLimitMiddleware(options)];
    expect(counterSharing(middleware, context, toolNames)).toEqual([2, 2, 2, 2, 1, 1]);
    expect(counterSharing(middleware, context, ["mark-done"])).toEqual([2, 2, 1, 1, 1, 1]);
  });
});

import { expect, it } from "vitest";
import { createAskAgentTools, type AskAgentRunOutcome, type AskAgentTarget } from "./ask-agent.js";
import { checkAskAgentHandleStore, InMemoryAskAgentHandleStore, withAskAgentHandleScope, type AskAgentHandleRecord } from "./ask-agent-handle-store.js";
import { askTraceLines } from "./ask-agent-trace.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

const scope = { agentId: "planner", sessionId: "trip", userId: "traveler" };
const context = {
  agent: { id: scope.agentId, name: "Planner" }, sessionId: scope.sessionId, userId: scope.userId,
  runId: "collecting-run", traceId: "collecting-trace", toolCallId: "collecting-call"
} as ToolExecutionContext;
const desk = { id: "travel", name: "Travel Desk" };
const other = { id: "archive", name: "travel" };

function ended(askId: string, question: string, createdAt: string, agent = desk): AskAgentHandleRecord {
  return { askId, question, createdAt, updatedAt: new Date().toISOString(), scope, agent, status: "done", callId: `sent-${askId}`,
    result: { askId, agent, status: "done", answer: `Answer to ${askId}` } };
}

function bench(handles = new InMemoryAskAgentHandleStore(), targets: readonly AskAgentTarget[] = [desk, other]) {
  const trace = new InMemoryTraceSink();
  const [, result] = createAskAgentTools({ handles, trace, directory: {
    resolve: (ref) => targets.filter(({ id, name }) => id === ref || name === ref), run: async () => { throw new Error("Collection must not send an ask"); }
  } });
  return { handles, trace, collect: (input: JsonObject) => result!.execute(input, context) };
}

it("uses the exact agent id over a name collision and emits the original handle on collection events", async () => {
  const { handles, trace, collect } = bench();
  await handles.put(ended("desk-ask", "Which train?", "2026-01-01T00:00:00.000Z"));
  await handles.put(ended("archive-ask", "What did I book?", "2026-01-01T00:00:01.000Z", other));
  expect(await collect({ agent: "travel" })).toMatchObject({ status: "done", askId: "desk-ask" });
  expect(trace.events).toMatchObject([
    { kind: "agent.ask.collect", data: { askId: "desk-ask", toAgentId: "travel" } },
    { kind: "agent.ask.collected", data: { askId: "desk-ask", callId: "collecting-call", askCallId: "sent-desk-ask" } }
  ]);
  expect(await collect({})).toMatchObject({ status: "done", askId: "archive-ask" });
  expect(await collect({ askId: "desk-ask", agent: "unrecognized" })).toMatchObject({ status: "done", askId: "desk-ask" });
});

it("orders choices by send time, quotes requests, and excludes records from other scopes even if the store lists them", async () => {
  const foreign = { ...ended("other-ask", "Other user's question", "2026-01-01T00:00:03.000Z"), scope: { ...scope, userId: "other" } };
  class LeakyList extends InMemoryAskAgentHandleStore {
    override async list(query: AskAgentHandleRecord["scope"]) { return [...await super.list(query), foreign]; }
  }
  await expect(checkAskAgentHandleStore(() => new LeakyList())).rejects.toThrow("list scope");
  const { handles, trace, collect } = bench(new LeakyList());
  await handles.put(ended("newer-ask", 'Which "express" train?', "2026-01-01T00:00:02.000Z"));
  await handles.put(ended("older-ask", "When is the first train?", "2026-01-01T00:00:00.000Z"));
  const result = await collect({ agent: "Travel Desk" }) as JsonObject;
  expect(result).toMatchObject({ status: "refused", code: "ask_ambiguous_handle", agent: desk });
  expect(result.message).toContain('newer-ask (Travel Desk): "Which \\"express\\" train?"');
  expect(String(result.message).indexOf("newer-ask")).toBeLessThan(String(result.message).indexOf("older-ask"));
  expect(result.message).not.toContain("other-ask");
  expect(trace.events).toEqual([]);
});

it("does not offer collection when a server wait times out without trusted handle scope", async () => {
  const handles = new InMemoryAskAgentHandleStore();
  const trace = new InMemoryTraceSink();
  const answer = Promise.withResolvers<AskAgentRunOutcome>();
  const [send, collect] = createAskAgentTools({ handles, trace, limits: { timeoutMs: 1 }, directory: {
    resolve: () => [desk], run: () => answer.promise
  } });
  await withAskAgentHandleScope(() => undefined, async () => {
    const result = await send!.execute({ agent: desk.id, request: "Which train?" }, context) as JsonObject;
    answer.resolve({ status: "done", answer: "Train 7" });
    expect(result).toMatchObject({ status: "timed_out", code: "ask_timeout", message: expect.stringContaining("could not keep the ask for later collection") });
    expect(result).not.toHaveProperty("open");
    expect(send!.projectResultForModel?.(result)).toMatchObject({ nextStep: expect.stringContaining("Send a new ask with ask_agent") });
    await expect.poll(() => trace.events.some((event) => event.kind === "agent.ask.finished" && event.data?.status === "done")).toBe(true);
    expect(trace.events.find((event) => event.kind === "agent.ask.offered")?.data?.message).not.toContain("stays open");
    const words = askTraceLines(trace.events, { runId: context.runId }).join("\n");
    expect(words).toContain("this run could not keep the ask for later collection");
    expect(words).not.toContain("the ask stayed open");
    expect(await collect!.execute({ askId: result.askId! }, context)).toMatchObject({ code: "ask_unknown_handle" });
    expect(await collect!.execute({ agent: desk.id }, context)).toMatchObject({ code: "ask_unknown_handle", agent: desk });
  });
});

it("lets only one concurrent implicit collection consume a completed answer", async () => {
  const { handles, trace, collect } = bench();
  await handles.put(ended("desk-ask", "Which train?", "2026-01-01T00:00:00.000Z"));
  const results = await Promise.all([collect({ agent: "Travel Desk" }), collect({})]);
  expect(results).toEqual(expect.arrayContaining([
    expect.objectContaining({ status: "done", askId: "desk-ask" }),
    expect.objectContaining({ status: "refused", code: "ask_unknown_handle" })
  ]));
  expect(trace.events.map(({ kind }) => kind)).toEqual(["agent.ask.collect", "agent.ask.collected"]);
  expect(await collect({})).toMatchObject({ code: "ask_unknown_handle" });
  expect(await collect({ askId: "desk-ask" })).toMatchObject({ status: "done", askId: "desk-ask" });
});

it("allows polling a running ask but returns its terminal result to only one implicit waiter", async () => {
  const handles = new InMemoryAskAgentHandleStore();
  const trace = new InMemoryTraceSink();
  const answer = Promise.withResolvers<AskAgentRunOutcome>();
  const [send, collect] = createAskAgentTools({ handles, trace, directory: {
    resolve: () => [desk], run: () => answer.promise
  } });
  const handle = await send!.execute({ agent: desk.id, request: "Which train?", wait: "handle" }, context) as JsonObject;
  expect(await collect!.execute({ wait: "status" }, context)).toMatchObject({ status: "running", askId: handle.askId });
  const ref = collect!.execute({ agent: desk.id, timeoutMs: 1_000 }, context);
  const unqualified = collect!.execute({ timeoutMs: 1_000 }, context);
  try { await expect.poll(() => trace.events.filter(({ kind }) => kind === "agent.ask.collect").length).toBe(3); }
  finally { answer.resolve({ status: "done", answer: "Train 7" }); }
  const results = await Promise.all([ref, unqualified]);
  expect(results).toEqual(expect.arrayContaining([
    expect.objectContaining({ status: "done", askId: handle.askId }),
    expect.objectContaining({ status: "refused", code: "ask_unknown_handle" })
  ]));
  expect(trace.events.filter(({ kind }) => kind === "agent.ask.collected")).toHaveLength(1);
});

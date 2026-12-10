// An ask that a later attempt of the same run collects (the run waited on an approval, or a suspended ask, between
// the ask_agent call and its ask_agent_result call, so the executor built new step hooks): the collecting call's
// `studio.tool.finished` still carries `collects`, with the asking call's id and the milliseconds from that call's
// start. Another run's collect of the same ask id names nothing, and a run that succeeded forgets its open asks.
import { describe, expect, it } from "vitest";
import type { AgentWorkflowStreamEvent, JsonObject } from "@omega/core";
import type { StudioToolCall } from "@omega/studio-protocol";
import { foldNodeCalls } from "./node-calls.js";
import { forgetStudioRunAsks, studioCallStepHooks } from "./step-hooks.js";

const ctxOf = (workflowRunId: string, nodeId = "concierge") => ({ workflow: { id: "w" }, workflowRunId, traceId: "tr_1", node: { id: nodeId, kind: "agent" }, agent: {} }) as never;
const TIMED_OUT: JsonObject = {
  askId: "ask_resume_1", status: "timed_out", agent: { id: "slowpoke", name: "Slowpoke" }, code: "ask_timeout", open: true,
  message: "Slowpoke was still working when Concierge stopped waiting.", asks: { sent: 1, limit: 2 }
};
const DONE: JsonObject = {
  askId: "ask_resume_1", status: "done", agent: { id: "slowpoke", name: "Slowpoke" }, answer: "Finally.", runId: "run_slow", asks: { sent: 1, limit: 2 }
};

/** One attempt's step hooks, on a shared clock and event log. */
function attempt(events: AgentWorkflowStreamEvent[], clock: { ms: number }) {
  const hooks = studioCallStepHooks({ emit: (event) => { events.push(event); }, toolOf: () => undefined, now: () => clock.ms });
  return async (runId: string, id: string, name: string, content: JsonObject) => {
    const options = hooks.agentRunOptions!(ctxOf(runId)) as {
      onToolExecutionStarted: (call: unknown) => Promise<void>; onToolExecutionSettled: (result: unknown) => Promise<void>;
    };
    await options.onToolExecutionStarted({ id, name, arguments: {} });
    clock.ms += 100;
    await options.onToolExecutionSettled({ id, name, ok: true, content });
  };
}
const collectsOf = (event: AgentWorkflowStreamEvent | undefined) => (event as unknown as { metadata: { toolCall: StudioToolCall } }).metadata.toolCall.collects;

describe("an open ask collected in a later attempt of the same run", () => {
  it("the collecting call in the second attempt carries collects with the first attempt's call id and afterMs from its start", async () => {
    const events: AgentWorkflowStreamEvent[] = [];
    const clock = { ms: 1_000 };
    await attempt(events, clock)("wr_resume_1", "call-1", "ask_agent", TIMED_OUT);
    clock.ms += 5_000; // the run waits on an approval, then resumes in a new attempt
    await attempt(events, clock)("wr_resume_1", "call-4", "ask_agent_result", DONE);
    // call-1 started at 1000; call-4 settled at 1000 + 100 + 5000 + 100.
    expect(collectsOf(events.at(-1))).toEqual({ callId: "call-1", afterMs: 5_200 });
  });

  it("the first collect is the one named: a second collect in a third attempt carries none", async () => {
    const events: AgentWorkflowStreamEvent[] = [];
    const clock = { ms: 0 };
    await attempt(events, clock)("wr_resume_2", "call-1", "ask_agent", TIMED_OUT);
    await attempt(events, clock)("wr_resume_2", "call-4", "ask_agent_result", DONE);
    await attempt(events, clock)("wr_resume_2", "call-5", "ask_agent_result", DONE);
    expect(collectsOf(events.at(-3))).toEqual({ callId: "call-1", afterMs: 200 });
    expect(collectsOf(events.at(-1))).toBeUndefined();
  });

  it("measures the latencies of two nodes that reuse a model call id independently", async () => {
    const events: AgentWorkflowStreamEvent[] = [];
    let ms = 0;
    const hooks = studioCallStepHooks({ emit: (event) => { events.push(event); }, toolOf: () => undefined, now: () => ms });
    const agent = (id: string) => hooks.agentRunOptions!(ctxOf("wr_parallel", id)) as {
      onToolExecutionStarted: (call: unknown) => Promise<void>; onToolExecutionSettled: (result: unknown) => Promise<void>;
    };
    const first = agent("first");
    const second = agent("second");
    await first.onToolExecutionStarted({ id: "shared", name: "ask_agent", arguments: {} });
    ms = 10;
    await second.onToolExecutionStarted({ id: "shared", name: "ask_agent", arguments: {} });
    ms = 50;
    await first.onToolExecutionSettled({ id: "shared", name: "ask_agent", ok: true, content: TIMED_OUT });
    ms = 60;
    await second.onToolExecutionSettled({ id: "shared", name: "ask_agent", ok: true, content: { ...TIMED_OUT, askId: "ask_resume_2" } });
    ms = 100;
    await second.onToolExecutionSettled({ id: "collect-first", name: "ask_agent_result", ok: true, content: DONE });
    expect(collectsOf(events.at(-1))).toEqual({ callId: "shared", afterMs: 100 });
    ms = 200;
    await first.onToolExecutionSettled({ id: "shared", name: "ask_agent_result", ok: true, content: { ...DONE, askId: "ask_resume_2" } });
    expect(collectsOf(events.at(-1))).toEqual({ callId: "shared", afterMs: 190 });
  });

  it("a refused result does not take the open ask from a later successful collection", async () => {
    const events: AgentWorkflowStreamEvent[] = [];
    const clock = { ms: 0 };
    await attempt(events, clock)("wr_refusal", "ask", "ask_agent", TIMED_OUT);
    await attempt(events, clock)("wr_refusal", "refused", "ask_agent_result", { ...TIMED_OUT, status: "refused", code: "ask_unknown_handle", open: false });
    expect(collectsOf(events.at(-1))).toBeUndefined();
    await attempt(events, clock)("wr_refusal", "collect", "ask_agent_result", DONE);
    expect(collectsOf(events.at(-1))).toEqual({ callId: "ask", afterMs: 300 });
  });

  it.each([{}, { open: false }])("collects an ask and its poll when the target hits its time limit (%j)", async (open) => {
    const events: AgentWorkflowStreamEvent[] = [];
    const clock = { ms: 1_000 };
    const run = attempt(events, clock);
    await run("wr_target_limit", "ask", "ask_agent", TIMED_OUT);
    await run("wr_target_limit", "poll", "ask_agent_result", TIMED_OUT);
    expect(collectsOf(events.at(-1))).toBeUndefined();
    const { open: _open, ...terminal } = TIMED_OUT;
    await run("wr_target_limit", "collect", "ask_agent_result", { ...terminal, ...open });
    expect(events.at(-1)).toMatchObject({ metadata: { toolCall: {
      askId: "ask_resume_1", ask: { status: "timed_out", open: false }, collects: { callId: "ask", afterMs: 300 }
    } } });
    const calls = foldNodeCalls(events.map((event, index) => ({ seq: index + 1, event: event as unknown as JsonObject })), "concierge", []).calls;
    for (const row of calls.slice(0, 2)) {
      expect(row).toMatchObject({ call: {
        ask: { status: "timed_out", open: false, collectedBy: { callId: "collect", afterMs: 300 } },
        result: { status: "timed_out", open: false, collectedBy: { callId: "collect", afterMs: 300 } }
      } });
    }
  });

  it("another run's collect of the same ask id names nothing", async () => {
    const events: AgentWorkflowStreamEvent[] = [];
    const clock = { ms: 0 };
    await attempt(events, clock)("wr_resume_3", "call-1", "ask_agent", TIMED_OUT);
    await attempt(events, clock)("wr_other", "call-4", "ask_agent_result", DONE);
    expect(collectsOf(events.at(-1))).toBeUndefined();
  });

  it("a run whose open asks were forgotten (it succeeded) names nothing on a later collect", async () => {
    const events: AgentWorkflowStreamEvent[] = [];
    const clock = { ms: 0 };
    await attempt(events, clock)("wr_resume_4", "call-1", "ask_agent", TIMED_OUT);
    forgetStudioRunAsks("wr_resume_4");
    await attempt(events, clock)("wr_resume_4", "call-4", "ask_agent_result", DONE);
    expect(collectsOf(events.at(-1))).toBeUndefined();
  });
});

it("keeps a running collect's join key only for an open handle from the same run", async () => {
  const events: AgentWorkflowStreamEvent[] = [];
  const clock = { ms: 1_000 };
  await attempt(events, clock)("wr_running_link", "ask-1", "ask_agent", TIMED_OUT);
  const hooks = studioCallStepHooks({ emit: (event) => { events.push(event); }, toolOf: () => undefined, now: () => clock.ms });
  const start = async (runId: string, askId: JsonObject["askId"]) => {
    const agent = hooks.agentRunOptions!(ctxOf(runId)) as { onToolExecutionStarted: (call: unknown) => Promise<void> };
    await agent.onToolExecutionStarted({ id: "collect-1", name: "ask_agent_result", arguments: { askId } });
    return (events.at(-1) as unknown as { metadata: { toolCall: StudioToolCall } }).metadata.toolCall.askId;
  };
  expect(await start("another_run", TIMED_OUT.askId)).toBeUndefined();
  expect(await start("wr_running_link", "not-a-known-handle")).toBeUndefined();
  expect(await start("wr_running_link", TIMED_OUT.askId)).toBe(TIMED_OUT.askId);
});

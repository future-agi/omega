import { describe, expect, it } from "vitest";
import { InMemoryTraceSink, traceEvent, type TraceEvent } from "@omega/core";
import { createChatCommandTurnTrace } from "./run-turn.js";

describe("chat turn trace /why attribution", () => {
  it.each([
    { observer: "records events", throws: false },
    { observer: "throws on every event", throws: true },
  ])("preserves the plain sink's complete event sequence when the observer $observer", async ({ throws }) => {
    const sharedTraceSink = new InMemoryTraceSink();
    const plainTraceSink = new InMemoryTraceSink();
    const turnActivityTrace = createChatCommandTurnTrace(sharedTraceSink);
    const observed: TraceEvent[] = [];
    const foregroundRunId = "foreground-run";
    const traceId = "turn-trace";
    const beforeTurn = traceEvent("previous-trace", "previous-run", "run.finished", { turn: 0 });
    const turnEvents = [
      traceEvent(traceId, foregroundRunId, "run.started", { agentId: "foreground-agent" }),
      traceEvent(traceId, foregroundRunId, "model.requested", { turn: 0, model: "fixture" }),
      // A member can share the trace without sharing the foreground runId. /why still needs it.
      traceEvent(traceId, "member-run", "run.started", { agentId: "member-agent" }),
      traceEvent(traceId, "member-run", "model.responded", { turn: 0, hasToolCalls: false }),
      traceEvent(traceId, "member-run", "run.finished", { status: "completed" }),
      traceEvent(traceId, foregroundRunId, "model.responded", { turn: 0, hasToolCalls: false }),
      traceEvent(traceId, foregroundRunId, "run.finished", { status: "completed" }),
    ];
    // Even the foreground run's events must still reach storage after its observer scope ends.
    const afterTurn = traceEvent(traceId, foregroundRunId, "model.responded", { late: true });
    const sequence = [beforeTurn, ...turnEvents, afterTurn];

    // Replay the exact same runtime events into the unwrapped sink as the storage oracle.
    await plainTraceSink.record(beforeTurn);
    const plainPreTurnTraceLen = plainTraceSink.events.length;
    for (const event of turnEvents) await plainTraceSink.record(event);
    const plainTurnEvents = plainTraceSink.events.slice(plainPreTurnTraceLen);
    await plainTraceSink.record(afterTurn);

    await turnActivityTrace.record(beforeTurn);
    // Match chat-command.ts: snapshot before run(...), then slice the shared sink on settlement.
    const preTurnTraceLen = sharedTraceSink.events.length;
    await turnActivityTrace.run((event) => {
      observed.push(event);
      if (throws) throw new Error("presentation observer failed");
    }, async () => {
      for (const event of turnEvents) await turnActivityTrace.record(event);
    });
    const attributedTurnEvents = sharedTraceSink.events.slice(preTurnTraceLen);
    await turnActivityTrace.record(afterTurn);

    expect(plainTraceSink.events).toEqual(sequence);
    // Full deep equality catches dropped, duplicated, changed, or reordered storage events.
    expect(sharedTraceSink.events).toEqual(plainTraceSink.events);
    expect(attributedTurnEvents).toEqual(plainTurnEvents);
    expect(observed).toEqual(turnEvents.filter((event) => event.runId === foregroundRunId));
    expect(await turnActivityTrace.list()).toEqual(await plainTraceSink.list());
    expect(await turnActivityTrace.list(traceId)).toEqual(await plainTraceSink.list(traceId));
  });
});

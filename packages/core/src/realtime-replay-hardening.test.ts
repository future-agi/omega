import { describe, expect, it } from "vitest";
import { buildRealtimeReplay, summarizeRealtimeTransportDiagnostics, type RealtimeReplayEvent } from "./realtime-replay.js";

/**
 * The replay recorder over the logs a real session can leave: no turns, malformed events, events recorded out of
 * order or with mixed offsets, a retransmitted event, a duplicated commit, interrupted turns.
 */
let n = 0;
function ev(kind: RealtimeReplayEvent["kind"], timestamp: string, data: Record<string, unknown> = {}, id?: string): RealtimeReplayEvent {
  n += 1;
  return { id: id ?? `e${n}`, sessionId: "s1", kind, timestamp, data: data as RealtimeReplayEvent["data"] };
}
const t = (sec: number) => new Date(Date.UTC(2026, 0, 1, 10, 0, sec)).toISOString();

function oneTurn(): RealtimeReplayEvent[] {
  return [
    ev("realtime.session.started", t(0)),
    ev("realtime.turn.committed", t(1), { turnId: "turn1", turnIndex: 1, inputParts: [{ type: "text", text: "hi" }] }),
    ev("realtime.response.started", t(2), { turnId: "turn1" }),
    ev("realtime.response.delta", t(3), { turnId: "turn1", textDelta: "hel" }),
    ev("realtime.response.delta", t(4), { turnId: "turn1", textDelta: "lo" }),
    ev("realtime.response.completed", t(5), { turnId: "turn1", runId: "run1", output: { text: "hello" } }),
    ev("realtime.session.closed", t(6))
  ];
}

describe("realtime replay hardening", () => {
  it("no events and a session with no turns replay as empty, and the summary has no NaN", () => {
    const empty = buildRealtimeReplay([]);
    expect(empty).toMatchObject({ sessionId: "unknown", status: "idle", turns: [], signals: [], timeline: [] });
    const quiet = buildRealtimeReplay([ev("realtime.session.started", t(0)), ev("realtime.session.closed", t(9))]);
    expect(quiet).toMatchObject({ status: "closed", startedAt: t(0), closedAt: t(9), turns: [] });
    for (const summary of [summarizeRealtimeTransportDiagnostics([]), summarizeRealtimeTransportDiagnostics(quiet.timeline)]) {
      expect(summary.turnCount).toBe(0);
      expect(summary).not.toHaveProperty("averageLatencyMs");
      expect(JSON.stringify(summary)).not.toContain("NaN");
    }
    expect(summarizeRealtimeTransportDiagnostics([]).findings).toContain("No realtime events recorded.");
  });

  it("malformed events are skipped without throwing: no data, a non-string turn id, bad parts and index", () => {
    const events = [
      ...oneTurn(),
      { id: "bad1", sessionId: "s1", kind: "realtime.response.delta", timestamp: t(4) } as unknown as RealtimeReplayEvent,
      { id: "bad2", sessionId: "s1", kind: "realtime.turn.committed", timestamp: t(4), data: null } as unknown as RealtimeReplayEvent,
      ev("realtime.response.delta", t(4), { turnId: 42, textDelta: "x" }),
      ev("realtime.turn.committed", t(7), { turnId: "turn2", turnIndex: "two", inputParts: "not a list" }),
      ev("realtime.turn.signal", t(7), { actions: "nope" })
    ];
    const replay = buildRealtimeReplay(events);
    expect(replay.turns.map((turn) => turn.turnId)).toEqual(["turn1", "turn2"]);
    expect(replay.turns[0]!.responseDeltas).toHaveLength(2);
    expect(replay.turns[1]).toMatchObject({ turnIndex: 2, inputParts: [] });
    expect(replay.signals).toHaveLength(1);
    expect(() => summarizeRealtimeTransportDiagnostics(events)).not.toThrow();
  });

  it("an event timestamped before its turn's commit (clock skew) is applied once the commit arrives", () => {
    const events = oneTurn();
    const delta = { ...events[3]!, timestamp: "2026-01-01T09:59:59.000Z" };
    const replay = buildRealtimeReplay([events[0]!, delta, events[1]!, events[2]!, events[4]!, events[5]!]);
    expect(replay.turns[0]!.responseDeltas.map((d) => d.textDelta)).toEqual(["hel", "lo"]);
    expect(replay.turns[0]!.responseCompletedAt).toBe(t(5));
  });

  it("orders by instant, not text: a +05:30 commit before a Z completion", () => {
    const events = [
      ev("realtime.turn.committed", "2026-01-01T15:30:01.000+05:30", { turnId: "turn1", turnIndex: 1 }), // 10:00:01Z
      ev("realtime.response.completed", "2026-01-01T10:00:05.000Z", { turnId: "turn1", runId: "r" })
    ];
    const replay = buildRealtimeReplay([events[1]!, events[0]!]);
    expect(replay.timeline.map((e) => e.kind)).toEqual(["realtime.turn.committed", "realtime.response.completed"]);
    expect(replay.turns[0]).toMatchObject({ runId: "r", responseCompletedAt: "2026-01-01T10:00:05.000Z" });
  });

  it("an event with an unreadable timestamp keeps its recorded place", () => {
    const events = oneTurn();
    const broken = { ...events[4]!, timestamp: "not a time" };
    const replay = buildRealtimeReplay([...events.slice(0, 4), broken, ...events.slice(5)]);
    expect(replay.timeline.map((e) => e.id)).toEqual(events.map((e) => e.id));
    expect(replay.turns[0]!.responseDeltas.map((d) => d.textDelta)).toEqual(["hel", "lo"]);
  });

  it("a retransmitted event (same id) is counted once", () => {
    const events = oneTurn();
    const replay = buildRealtimeReplay([...events, { ...events[3]! }, { ...events[3]! }]);
    expect(replay.turns[0]!.responseDeltas).toHaveLength(2);
    expect(replay.timeline).toHaveLength(events.length);
    expect(summarizeRealtimeTransportDiagnostics([...events, { ...events[3]! }]).eventCount).toBe(events.length);
  });

  it("a second commit of a turn does not wipe what the turn already recorded", () => {
    const events = oneTurn();
    const recommit = ev("realtime.turn.committed", t(4), { turnId: "turn1", turnIndex: 9, inputParts: [] });
    const replay = buildRealtimeReplay([...events.slice(0, 5), recommit, ...events.slice(5)]);
    expect(replay.turns).toHaveLength(1);
    expect(replay.turns[0]).toMatchObject({ turnIndex: 1, committedAt: t(1), runId: "run1" });
    expect(replay.turns[0]!.inputParts).toEqual([{ type: "text", text: "hi" }]);
    expect(replay.turns[0]!.responseDeltas).toHaveLength(2);
  });

  it("an interrupted turn: barge-in then cancel, and barge-in then a completion that says interrupted", () => {
    const cancelled = buildRealtimeReplay([
      ev("realtime.session.started", t(0)),
      ev("realtime.turn.committed", t(1), { turnId: "a", turnIndex: 1 }),
      ev("realtime.response.interrupted", t(2), { turnId: "a", source: "user", reason: "barge-in" }),
      ev("realtime.response.cancelled", t(3), { turnId: "a", error: "aborted" })
    ]);
    expect(cancelled.turns[0]).toMatchObject({ interrupted: true, responseCancelledAt: t(3), error: "aborted" });
    expect(cancelled.turns[0]!.interruptions).toHaveLength(1);
    expect(cancelled.status).toBe("active");
    const completed = [
      ev("realtime.turn.committed", t(1), { turnId: "b", turnIndex: 1 }),
      ev("realtime.response.interrupted", t(2), { turnId: "b", source: "vad" }),
      ev("realtime.response.completed", t(3), { turnId: "b", interrupted: true })
    ];
    expect(buildRealtimeReplay(completed).turns[0]).toMatchObject({ interrupted: true, responseCompletedAt: t(3) });
    const summary = summarizeRealtimeTransportDiagnostics([...cancelled.timeline]);
    expect(summary).toMatchObject({ interruptedTurnCount: 1, failedTurnCount: 0 });
  });

  it("property: any record order of a session with distinct timestamps replays the same", () => {
    const events = [
      ...oneTurn().slice(0, 6),
      ev("realtime.turn.committed", t(10), { turnId: "turn2", turnIndex: 2 }),
      ev("realtime.response.interrupted", t(11), { turnId: "turn2", source: "user" }),
      ev("realtime.response.failed", t(12), { turnId: "turn2", error: "x" })
    ];
    const reference = JSON.stringify(buildRealtimeReplay(events));
    let seed = 5;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let round = 0; round < 100; round += 1) {
      const shuffled = [...events].sort(() => rand() - 0.5);
      expect(JSON.stringify(buildRealtimeReplay(shuffled))).toBe(reference);
    }
  });
});

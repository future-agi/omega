import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  OMEGA_REALTIME_ROOM_PROVIDER_PROTOCOL,
  OMEGA_REALTIME_ROOM_STATE_RECORD_PROTOCOL,
  OMEGA_REALTIME_TURN_COORDINATOR_PROTOCOL
} from "./constants.js";
import { isRealtimeRoomError } from "./errors.js";
import { InMemoryRealtimeRoomProvider } from "./in-memory-provider.js";
import type { RealtimeRoomStateRecord } from "./provider.js";
import {
  createRealtimeRoomJsonlStateStore,
  createRealtimeRoomSqliteStateStore
} from "./state-store.js";
import { createRealtimeTurnCoordinator } from "./turn-coordinator.js";
import type { RealtimeTurnCoordinator } from "./turn-coordinator.js";
import type { RealtimeRoomEvent, RealtimeRoomEventKind, RealtimeRoomSession } from "./types.js";

function counterIdFactory(): (prefix: string) => string {
  const counters = new Map<string, number>();
  return (prefix: string) => {
    const next = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, next);
    return `${prefix}-${next}`;
  };
}

function fixedClock(): () => number {
  let tick = 0;
  return () => Date.UTC(2026, 0, 1) + ++tick * 1000;
}

function coordinator(): RealtimeTurnCoordinator {
  return createRealtimeTurnCoordinator({
    sessionId: "sess-1",
    clock: fixedClock(),
    idFactory: counterIdFactory()
  });
}

/** A signal + context that make the endpointer commit a human turn. */
function commitSignal(): Parameters<RealtimeTurnCoordinator["observe"]> {
  return [{ kind: "manual.commit" }, { pendingInputCount: 1, activeResponse: false, turnId: "turn-1", participantId: "p-1" }];
}

/** A sustained speech signal that the evaluator flags as an interruption of an active response. */
function bargeInSignal(text?: string): Parameters<RealtimeTurnCoordinator["observe"]> {
  const base = { kind: "speech" as const, probability: 0.95, ...(text !== undefined ? { text } : {}) };
  return [base, { activeResponse: true, turnId: "turn-1", participantId: "p-2" }];
}

function scratchDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "omega-turn-coordinator-"));
}

describe("7D turn coordinator - endpointing", () => {
  it("commits a human turn: listening -> endpointed with an endpoint receipt", () => {
    const coord = coordinator();
    expect(coord.phase).toBe("listening");

    const outcome = coord.observe(...commitSignal());
    expect(coord.phase).toBe("endpointed");
    expect(outcome.transitioned).toBe(true);
    expect(outcome.endpointReceipt?.protocol).toBe("omega-realtime-endpoint-receipt/v0");
    expect(outcome.endpointReceipt?.decision).toBe("commit");
    expect(outcome.endpointReceipt?.turnId).toBe("turn-1");
    expect(outcome.endpointReceipt?.confidence).toBeGreaterThan(0);
    expect(outcome.endpointReceipt?.evidence).toBeDefined();
  });
});

describe("7D turn coordinator - speculation", () => {
  it("commits a speculation with NEGATIVE effective latency", () => {
    const coord = coordinator();
    coord.observe(...commitSignal());

    const speculationId = coord.beginSpeculation({
      turnId: "turn-1",
      predictedSummary: "weather answer",
      partialInput: "what's the wea",
      startAt: 1_000,
      predictedEndAt: 1_000
    });
    expect(coord.phase).toBe("speculating");

    const receipt = coord.resolveSpeculation(speculationId, true, { actualEndAt: 2_000 });
    expect(receipt.protocol).toBe("omega-realtime-speculation-receipt/v0");
    expect(receipt.outcome).toBe("committed");
    expect(receipt.effectiveLatencyMs).toBe(-1_000); // ready 1s before the human finished
    expect(receipt.predictedSummary).toBe("weather answer");
    expect(coord.phase).toBe("responding");
  });

  it("rolls a speculation back to listening on a contradiction", () => {
    const coord = coordinator();
    coord.observe(...commitSignal());
    const speculationId = coord.beginSpeculation({ turnId: "turn-1", startAt: 1_000, predictedEndAt: 1_000 });

    const receipt = coord.resolveSpeculation(speculationId, false, { actualEndAt: 1_500 });
    expect(receipt.outcome).toBe("rolled_back");
    expect(receipt.reason).toBe("contradicting_partial");
    expect(receipt.effectiveLatencyMs).toBeUndefined();
    expect(coord.phase).toBe("listening");
  });
});

describe("7D turn coordinator - barge-in and backchannel", () => {
  it("a real barge-in during responding -> interrupted, emits the interruption receipt", () => {
    const coord = coordinator();
    coord.observe(...commitSignal());
    coord.beginResponse();
    expect(coord.phase).toBe("responding");

    const outcome = coord.observe(...bargeInSignal());
    expect(outcome.interruptionReceipt?.protocol).toBe("omega-realtime-interruption-receipt/v0");
    expect(outcome.backchannelReceipt).toBeUndefined();
    expect(coord.phase).toBe("listening"); // interrupted -> listening (ready for the next turn)
  });

  it("a real barge-in during speculating rolls the speculation back", () => {
    const coord = coordinator();
    coord.observe(...commitSignal());
    coord.beginSpeculation({ turnId: "turn-1", startAt: 1_000, predictedEndAt: 1_000 });

    const outcome = coord.observe(...bargeInSignal());
    expect(outcome.speculationReceipts).toHaveLength(1);
    expect(outcome.speculationReceipts?.[0]?.outcome).toBe("rolled_back");
    expect(outcome.speculationReceipts?.[0]?.reason).toBe("barge_in");
    expect(coord.phase).toBe("listening");
  });

  it("a backchannel during responding is suppressed: stays responding, no interruption", () => {
    const coord = coordinator();
    coord.observe(...commitSignal());
    coord.beginResponse();

    const outcome = coord.observe(...bargeInSignal("yeah"));
    expect(outcome.backchannelReceipt?.protocol).toBe("omega-realtime-backchannel-receipt/v0");
    expect(outcome.backchannelReceipt?.reason).toBe("backchannel_lexicon");
    expect(outcome.interruptionReceipt).toBeUndefined();
    expect(outcome.transitioned).toBe(false);
    expect(coord.phase).toBe("responding");
  });
});

describe("7D turn coordinator - legal phases only", () => {
  it("rejects an illegal phase transition with a typed error", () => {
    const coord = coordinator();
    // listening -> speculating is not a legal step (must endpoint first).
    let thrown: unknown;
    try {
      coord.beginSpeculation({ turnId: "turn-1" });
    } catch (error) {
      thrown = error;
    }
    expect(isRealtimeRoomError(thrown)).toBe(true);
    expect(coord.phase).toBe("listening");
  });

  it("rejects completing a response before one is active", () => {
    const coord = coordinator();
    expect(() => coord.completeResponse()).toThrow();
  });

  it("rejects resolving an unknown speculation", () => {
    const coord = coordinator();
    expect(() => coord.resolveSpeculation("nope", true)).toThrow();
  });

  it("reset re-initializes to listening for the next turn", () => {
    const coord = coordinator();
    coord.observe(...commitSignal());
    coord.beginResponse();
    coord.completeResponse();
    expect(coord.phase).toBe("completed");
    expect(coord.reset()).toBe("listening");
    expect(coord.protocol).toBe(OMEGA_REALTIME_TURN_COORDINATOR_PROTOCOL);
  });
});

describe("7D turn coordinator - determinism", () => {
  it("two coordinators with the same clock + id factory produce byte-identical receipts", () => {
    const run = (coord: RealtimeTurnCoordinator): string => {
      const endpoint = coord.observe(...commitSignal()).endpointReceipt;
      const speculationId = coord.beginSpeculation({ turnId: "turn-1", startAt: 1_000, predictedEndAt: 1_000 });
      const speculation = coord.resolveSpeculation(speculationId, true, { actualEndAt: 2_000 });
      return JSON.stringify({ endpoint, speculation });
    };
    expect(run(coordinator())).toBe(run(coordinator()));
  });
});

describe("7D turn coordinator - durable store accepts new event kinds", () => {
  const NEW_KINDS: readonly RealtimeRoomEventKind[] = ["turn.endpointed", "turn.speculation", "turn.backchannel"];

  async function sampleSession(): Promise<RealtimeRoomSession> {
    const provider = new InMemoryRealtimeRoomProvider({ clock: fixedClock(), idFactory: counterIdFactory() });
    await provider.createRoom({ sessionId: "rt-sess", roomId: "rt-room" });
    return provider.getSession("rt-sess");
  }

  function recordFor(session: RealtimeRoomSession, kind: RealtimeRoomEventKind, seq: number): RealtimeRoomStateRecord {
    const timestamp = new Date(Date.UTC(2026, 0, 1) + seq * 1000).toISOString();
    const event: RealtimeRoomEvent = {
      protocol: OMEGA_REALTIME_ROOM_PROVIDER_PROTOCOL,
      id: `evt-${kind}-${seq}`,
      sessionId: session.sessionRef.id,
      roomId: session.roomId,
      kind,
      sequence: seq,
      timestamp,
      data: { projected: kind }
    };
    return { protocol: OMEGA_REALTIME_ROOM_STATE_RECORD_PROTOCOL, event, session, recordedAt: timestamp };
  }

  it("round-trips turn.endpointed / turn.speculation / turn.backchannel through the JSONL store", async () => {
    const dir = scratchDir();
    try {
      const session = await sampleSession();
      const writer = createRealtimeRoomJsonlStateStore({ rootDir: dir });
      NEW_KINDS.forEach((kind, index) => writer.append(recordFor(session, kind, index + 1)));

      // A fresh reader proves durability (not just in-memory state).
      const reader = createRealtimeRoomJsonlStateStore({ rootDir: dir });
      const loaded = reader.load();
      expect(loaded.map((record) => record.event.kind)).toEqual(NEW_KINDS);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("round-trips a new event kind through the SQLite store", async () => {
    const dir = scratchDir();
    try {
      const session = await sampleSession();
      const dbPath = path.join(dir, "rooms.sqlite");
      const store = createRealtimeRoomSqliteStateStore({ databasePath: dbPath });
      store.append(recordFor(session, "turn.speculation", 1));
      const loaded = store.load();
      store.close?.();
      expect(loaded).toHaveLength(1);
      expect(loaded[0]?.event.kind).toBe("turn.speculation");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

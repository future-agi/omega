/**
 * 7D turn-receipt recorder - the honest-loop closure test.
 *
 * The whole point: coordinator receipts must land in the SAME durable, sequenced event log the
 * evals and /os/realtime read routes consume - recorded through the provider (which mints the
 * sequence and persists), never seeded by hand. The round-trip test drives a real session through
 * the coordinator + recorder, closes it, re-opens the durable JSONL log with a SECOND provider,
 * and scores the recorded events with `evaluateRealtimeRoomSession` - asserting the axes score
 * REAL recorded receipts.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { evaluateRealtimeRoomSession } from "./evals.js";
import { InMemoryRealtimeRoomProvider } from "./in-memory-provider.js";
import { isRealtimeRoomError, type RealtimeRoomError } from "./errors.js";
import type { RealtimeRoomProvider } from "./provider.js";
import { createRealtimeRoomJsonlStateStore } from "./state-store.js";
import { createRealtimeTurnCoordinator, type RealtimeTurnCoordinator } from "./turn-coordinator.js";
import { createRealtimeTurnRecorder, projectTurnCoordinatorReceipt } from "./turn-recorder.js";

function counterIdFactory(): (prefix: string) => string {
  const counters = new Map<string, number>();
  return (prefix: string) => {
    const next = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, next);
    return `${prefix}-${next}`;
  };
}

function deterministicClock(): () => number {
  let tick = 0;
  return () => 1_700_000_000_000 + ++tick * 1000;
}

const SESSION = "rec-session";
const scratchDirs: string[] = [];

function scratchDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omega-turn-recorder-"));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function provider(filePath?: string): InMemoryRealtimeRoomProvider {
  return new InMemoryRealtimeRoomProvider({
    clock: deterministicClock(),
    idFactory: counterIdFactory(),
    ...(filePath !== undefined ? { stateStore: createRealtimeRoomJsonlStateStore({ filePath }) } : {})
  });
}

function coordinator(): RealtimeTurnCoordinator {
  return createRealtimeTurnCoordinator({
    sessionId: SESSION,
    clock: deterministicClock(),
    idFactory: counterIdFactory()
  });
}

/** Drive one full coordinated turn (endpoint -> committed speculation -> response -> backchannel). */
async function driveSession(room: InMemoryRealtimeRoomProvider): Promise<void> {
  await room.createRoom({ sessionId: SESSION, roomId: "rec-room" });
  await room.joinParticipant(SESSION, { participantId: "agent-1", identity: "agent", kind: "agent" });
  await room.joinParticipant(SESSION, { participantId: "human-1", identity: "operator" });
  const turn = await room.startTurn(SESSION, { participantId: "human-1" });

  const coord = coordinator();
  const recorder = createRealtimeTurnRecorder(room);

  // Endpoint commit: listening -> endpointed, carries the endpoint receipt.
  const endpointed = coord.observe(
    { kind: "manual.commit" },
    { pendingInputCount: 1, activeResponse: false, turnId: turn.id, participantId: "human-1" }
  );
  await recorder.recordOutcome(SESSION, endpointed);

  // Committed speculation with a negative effective latency (ready before the turn ended).
  const speculationId = coord.beginSpeculation({ turnId: turn.id, startAt: 1_000, predictedEndAt: 2_000 });
  const committed = coord.resolveSpeculation(speculationId, true, { actualEndAt: 3_000 });
  await recorder.recordSpeculation(SESSION, committed);

  // A committed speculation auto-enters `responding`; a suppressed backchannel ("yeah") follows.
  const backchannel = coord.observe(
    { kind: "speech", probability: 0.95, text: "yeah" },
    { activeResponse: true, turnId: turn.id, participantId: "human-1" }
  );
  await recorder.recordOutcome(SESSION, backchannel);

  await room.endTurn(SESSION, turn.id);
  await room.closeSession(SESSION, { reason: "test-complete" });
}

describe("7D turn-receipt recorder", () => {
  it("round-trips coordinator receipts through the durable log and the evals score them", async () => {
    const filePath = path.join(scratchDir(), "realtime", "rooms.jsonl");
    const first = provider(filePath);
    await driveSession(first);
    first.close();

    // Re-open the durable log with a SECOND provider: the recorded receipts must be there.
    const second = provider(filePath);
    const events = await second.events(SESSION);
    const kinds = events.map((event) => event.kind);
    expect(kinds).toContain("turn.endpointed");
    expect(kinds).toContain("turn.speculation");
    expect(kinds).toContain("turn.backchannel");

    // The evals score the REAL recorded receipts, not seeded fixtures.
    const report = evaluateRealtimeRoomSession(events, {});
    expect(report.speculationHitRate.hitRate).toBe(1);
    expect(report.backchannelHandling.suppressed).toBe(1);
    expect(report.latency.samples).toBe(1);
    // predictedEndAt 2000 vs actualEndAt 3000: the agent was ready BEFORE the turn ended.
    expect(report.latency.answeredEarly).toBe(1);
    second.close();
  });

  it("records deterministically (same drive => byte-identical event payloads)", async () => {
    const runs: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const room = provider();
      await driveSession(room);
      const events = await room.events(SESSION);
      runs.push(
        JSON.stringify(
          events
            .filter((event) => event.kind.startsWith("turn."))
            .map((event) => ({ kind: event.kind, data: event.data }))
        )
      );
      room.close();
    }
    expect(runs[0]).toBe(runs[1]);
  });

  it("fails closed on a provider without recordTurnReceipt (typed error, no silent drop)", async () => {
    const room = provider();
    await room.createRoom({ sessionId: SESSION, roomId: "rec-room" });
    const bare = Object.create(room, { recordTurnReceipt: { value: undefined } }) as RealtimeRoomProvider;
    const recorder = createRealtimeTurnRecorder(bare);
    const coord = coordinator();
    const outcome = coord.observe(
      { kind: "manual.commit" },
      { pendingInputCount: 1, activeResponse: false, turnId: "turn-x", participantId: "human-1" }
    );
    await expect(recorder.recordOutcome(SESSION, outcome)).rejects.toSatisfy((error: unknown) => {
      return isRealtimeRoomError(error) && (error as RealtimeRoomError).code === "invalid_input";
    });
    room.close();
  });

  it("projects each receipt kind to the authoritative event contract", () => {
    const coord = coordinator();
    const outcome = coord.observe(
      { kind: "manual.commit" },
      { pendingInputCount: 1, activeResponse: false, turnId: "turn-1", participantId: "human-1" }
    );
    const endpoint = outcome.endpointReceipt;
    expect(endpoint).toBeDefined();
    const projected = projectTurnCoordinatorReceipt(endpoint!);
    expect(projected.kind).toBe("turn.endpointed");
    expect(projected.data).toMatchObject({ turnId: "turn-1", participantId: "human-1", decision: "commit" });
  });
});

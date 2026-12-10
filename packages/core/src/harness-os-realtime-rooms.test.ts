import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  InMemoryRealtimeRoomProvider,
  OMEGA_REALTIME_ROOM_INTERRUPTION_RECEIPT_PROTOCOL,
  OMEGA_REALTIME_ROOM_PROVIDER_PROTOCOL,
  RealtimeRoomError,
  createRealtimeRoomInterruptionReceipt,
  createRealtimeRoomJsonlStateStore,
  createRealtimeRoomSqliteStateStore,
  isRealtimeRoomError,
  runRealtimeRoomConformance
} from "./harness-os-realtime-rooms.js";
import type {
  RealtimeRoomDispatchJob,
  RealtimeRoomErrorCode,
  RealtimeRoomEvent,
  RealtimeRoomEventKind
} from "./harness-os-realtime-rooms.js";

const require = createRequire(import.meta.url);

interface TestSqliteDatabase {
  prepare(sql: string): { get(): unknown };
  close(): void;
}

interface TestSqliteModule {
  readonly DatabaseSync: new (databasePath: string) => TestSqliteDatabase;
}

function scratchDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "omega-realtime-room-"));
}

function sqliteCount(databasePath: string, table: string): number {
  const { DatabaseSync } = require("node:sqlite") as TestSqliteModule;
  const db = new DatabaseSync(databasePath);
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { readonly n: number };
    return row.n;
  } finally {
    db.close();
  }
}

function deterministicIdFactory(): (prefix: string) => string {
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

function deterministicProvider(): InMemoryRealtimeRoomProvider {
  return new InMemoryRealtimeRoomProvider({
    clock: deterministicClock(),
    idFactory: deterministicIdFactory()
  });
}

async function expectRoomError(action: () => Promise<unknown>, code: RealtimeRoomErrorCode): Promise<void> {
  try {
    await action();
  } catch (error) {
    expect(isRealtimeRoomError(error)).toBe(true);
    expect((error as RealtimeRoomError).code).toBe(code);
    return;
  }
  throw new Error(`expected RealtimeRoomError with code ${code}, but nothing threw`);
}

function catchThrow(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected the function to throw, but it did not");
}

describe("InMemoryRealtimeRoomProvider conformance", () => {
  it("passes the production-grade lifecycle and emits real OS refs", async () => {
    const report = await runRealtimeRoomConformance(deterministicProvider());

    expect(report.ok).toBe(true);
    expect(report.failedStep).toBeUndefined();
    expect(report.protocol).toBe(OMEGA_REALTIME_ROOM_PROVIDER_PROTOCOL);
    expect(report.steps.every((step) => step.ok)).toBe(true);
    for (const step of report.steps) {
      expect(step.expected.length).toBeGreaterThan(0);
      expect(step.observed.length).toBeGreaterThan(0);
    }

    expect(report.sessionRef?.protocol).toBe("omega-realtime-session-ref/v0");

    // both participants got an open realtime memory scope, distinct ids
    expect(report.participantScopes).toHaveLength(2);
    for (const scope of report.participantScopes) {
      expect(scope.scope).toBe("realtime");
      expect(scope.protocol).toBe("omega-memory-scope-ref/v0");
      expect(scope.sessionId).toBe(report.sessionRef?.id);
    }
    expect(report.participantScopes[0]?.id).not.toBe(report.participantScopes[1]?.id);

    // dispatched + redispatched jobs each produced a distinct realtime process ref
    expect(report.dispatchedProcessRef?.protocol).toBe("omega-agent-process-ref/v0");
    expect(report.dispatchedProcessRef?.kind).toBe("realtime");
    expect(report.redispatchedProcessRef?.kind).toBe("realtime");
    expect(report.redispatchedProcessRef?.id).not.toBe(report.dispatchedProcessRef?.id);

    expect(report.interruptionReceipt?.protocol).toBe(OMEGA_REALTIME_ROOM_INTERRUPTION_RECEIPT_PROTOCOL);

    // close ground-truth receipt: simulation oracle, medium trust, cross-checked counts
    expect(report.receipt?.protocol).toBe("omega-ground-truth-receipt/v0");
    expect(report.receipt?.status).toBe("passed");
    expect(report.receipt?.verifier.kind).toBe("simulation");
    expect(report.receipt?.verifier.trustTier).toBe("medium");
    expect(report.receipt?.verifier.independent).toBe(false);
    expect(report.receipt?.subject.kind).toBe("realtime_session");
    const assertions = report.receipt?.checks.flatMap((check) => check.assertions) ?? [];
    expect(assertions).toContain("participants=2");
    expect(assertions).toContain("activeParticipants=1");
    expect(assertions).toContain("tracks=1");
    expect(assertions).toContain("turns=1");
    expect(assertions).toContain("interruptions=1");
    expect(assertions).toContain("dataMessages=1");
    expect(assertions).toContain("jobs=2");

    expect(report.summary).toMatchObject({
      participants: 2,
      activeParticipants: 1,
      tracks: 1,
      turns: 1,
      interruptions: 1,
      dataMessages: 1,
      jobs: 2
    });
  });

  it("emits an ordered, monotonic event log across the full lifecycle", async () => {
    const provider = deterministicProvider();
    await runRealtimeRoomConformance(provider);
    const events = await provider.events();

    expect(events.map((event) => event.kind)).toEqual([
      "room.created",
      "participant.joined",
      "participant.joined",
      "track.published",
      "data.sent",
      "turn.started",
      "interruption",
      "turn.ended",
      "job.dispatched",
      "job.accepted",
      "job.running",
      "job.crashed",
      "job.dispatched",
      "job.redispatched",
      "job.accepted",
      "job.running",
      "job.drained",
      "participant.left",
      "session.closed"
    ]);
    expect(events.map((event) => event.sequence)).toEqual(events.map((_event, index) => index + 1));
    for (const event of events) {
      expect(event.protocol).toBe(OMEGA_REALTIME_ROOM_PROVIDER_PROTOCOL);
    }
  });

  it("close receipt counts cross-check independently against the event log", async () => {
    const provider = deterministicProvider();
    const report = await runRealtimeRoomConformance(provider);
    const sessionId = report.sessionRef?.id ?? "";
    const events = await provider.events(sessionId);
    const count = (kind: RealtimeRoomEventKind): number => events.filter((event) => event.kind === kind).length;
    const assertions = report.receipt?.checks.flatMap((check) => check.assertions) ?? [];
    expect(assertions).toContain(`participants=${count("participant.joined")}`);
    expect(assertions).toContain(`tracks=${count("track.published")}`);
    expect(assertions).toContain(`turns=${count("turn.started")}`);
    expect(assertions).toContain(`interruptions=${count("interruption")}`);
    expect(assertions).toContain(`dataMessages=${count("data.sent")}`);
    expect(assertions).toContain(`jobs=${count("job.dispatched")}`);
  });

  it("is deterministic under an injected clock and id factory", async () => {
    const runA = deterministicProvider();
    const runB = deterministicProvider();
    await runRealtimeRoomConformance(runA);
    await runRealtimeRoomConformance(runB);
    expect(JSON.stringify(await runB.events())).toBe(JSON.stringify(await runA.events()));
  });

  it("keeps the close receipt readable via getSession after close", async () => {
    const provider = deterministicProvider();
    const report = await runRealtimeRoomConformance(provider);
    const sessionId = report.sessionRef?.id ?? "";
    const snapshot = await provider.getSession(sessionId);
    expect(snapshot.status).toBe("closed");
    expect(snapshot.closeReceipt?.id).toBe(report.receipt?.id);
  });
});

describe("RealtimeRoomProvider durable local state stores", () => {
  it("rehydrates active and closed room state from JSONL", async () => {
    const dir = scratchDir();
    try {
      const filePath = path.join(dir, "realtime", "rooms.jsonl");
      const first = new InMemoryRealtimeRoomProvider({
        clock: deterministicClock(),
        idFactory: deterministicIdFactory(),
        provider: "harness-os",
        stateStore: createRealtimeRoomJsonlStateStore({ filePath })
      });
      await first.createRoom({ sessionId: "jsonl-session", roomId: "jsonl-room", roomName: "Durable JSONL" });
      await first.joinParticipant("jsonl-session", { participantId: "human-1", identity: "operator" });
      await first.sendData("jsonl-session", { fromParticipantId: "human-1", topic: "probe", byteLength: 5 });
      first.close();

      expect(existsSync(filePath)).toBe(true);

      const second = new InMemoryRealtimeRoomProvider({
        clock: deterministicClock(),
        idFactory: deterministicIdFactory(),
        provider: "harness-os",
        stateStore: createRealtimeRoomJsonlStateStore({ filePath })
      });
      const active = await second.getSession("jsonl-session");
      expect(active.status).toBe("active");
      expect(active.summary).toMatchObject({ participants: 1, dataMessages: 1 });
      expect((await second.events("jsonl-session")).map((event) => event.sequence)).toEqual([1, 2, 3]);

      const receipt = await second.closeSession("jsonl-session", { reason: "operator-shutdown" });
      expect(receipt.status).toBe("passed");
      second.close();

      const third = new InMemoryRealtimeRoomProvider({
        stateStore: createRealtimeRoomJsonlStateStore({ filePath })
      });
      const closed = await third.getSession("jsonl-session");
      expect(closed.status).toBe("closed");
      expect(closed.closeReceipt?.id).toBe(receipt.id);
      expect((await third.events("jsonl-session")).map((event) => event.sequence)).toEqual([1, 2, 3, 4]);
      third.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stores realtime room state in SQLite without a JSONL sidecar", async () => {
    const dir = scratchDir();
    try {
      const sqlitePath = path.join(dir, "realtime", "rooms.sqlite");
      const jsonlPath = path.join(dir, "realtime", "rooms.jsonl");
      const first = new InMemoryRealtimeRoomProvider({
        clock: deterministicClock(),
        idFactory: deterministicIdFactory(),
        stateStore: createRealtimeRoomSqliteStateStore({ databasePath: sqlitePath })
      });
      await first.createRoom({ sessionId: "sqlite-session", roomId: "sqlite-room" });
      await first.joinParticipant("sqlite-session", { participantId: "agent-1", identity: "worker", kind: "agent" });
      const job = await first.dispatchAgentJob("sqlite-session", { jobId: "job-1", agentName: "worker" });
      expect(job.status).toBe("dispatched");
      first.close();

      expect(existsSync(sqlitePath)).toBe(true);
      expect(existsSync(jsonlPath)).toBe(false);
      expect(sqliteCount(sqlitePath, "omega_realtime_room_state_records")).toBe(3);

      const second = new InMemoryRealtimeRoomProvider({
        stateStore: createRealtimeRoomSqliteStateStore({ databasePath: sqlitePath })
      });
      expect((await second.getSession("sqlite-session")).summary).toMatchObject({ participants: 1, jobs: 1 });
      expect((await second.getJob("sqlite-session", "job-1")).processRef.kind).toBe("realtime");
      await second.acceptAgentJob("sqlite-session", "job-1");
      second.close();

      expect(sqliteCount(sqlitePath, "omega_realtime_room_state_records")).toBe(4);
      expect(existsSync(jsonlPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("RealtimeRoomProvider negative conformance", () => {
  it("fails at the interrupt step when a provider skips the interruption event", async () => {
    const report = await runRealtimeRoomConformance(new SkipInterruptionEventProvider());
    expect(report.ok).toBe(false);
    expect(report.failedStep).toBe("interrupt");
    const failing = report.steps.find((step) => step.step === "interrupt");
    expect(failing?.ok).toBe(false);
    expect(report.interruptionReceipt?.protocol).toBe(OMEGA_REALTIME_ROOM_INTERRUPTION_RECEIPT_PROTOCOL);
  });

  it("fails at the throwing step and records the error in observed", async () => {
    const report = await runRealtimeRoomConformance(new ThrowOnDispatchProvider());
    expect(report.ok).toBe(false);
    expect(report.failedStep).toBe("dispatchAgentJob");
    const failing = report.steps.find((step) => step.step === "dispatchAgentJob");
    expect(failing?.observed).toContain("threw");
  });
});

describe("realtime room session state machine (typed error codes)", () => {
  it("rejects joining an unknown session", async () => {
    const provider = deterministicProvider();
    await expectRoomError(() => provider.joinParticipant("nope", { identity: "a" }), "session_not_found");
  });

  it("rejects a duplicate session id", async () => {
    const provider = deterministicProvider();
    await provider.createRoom({ sessionId: "s1" });
    await expectRoomError(() => provider.createRoom({ sessionId: "s1" }), "session_already_exists");
  });

  it("rejects joining a closed room", async () => {
    const provider = deterministicProvider();
    const session = await provider.createRoom();
    const sessionId = session.sessionRef.id;
    await provider.closeSession(sessionId);
    await expectRoomError(() => provider.joinParticipant(sessionId, { identity: "late" }), "session_not_active");
  });

  it("rejects a double close", async () => {
    const provider = deterministicProvider();
    const session = await provider.createRoom();
    await provider.closeSession(session.sessionRef.id);
    await expectRoomError(() => provider.closeSession(session.sessionRef.id), "session_already_closed");
  });

  it("rejects a duplicate participant and a double leave", async () => {
    const provider = deterministicProvider();
    const session = await provider.createRoom();
    const sessionId = session.sessionRef.id;
    await provider.joinParticipant(sessionId, { participantId: "p1", identity: "a" });
    await expectRoomError(
      () => provider.joinParticipant(sessionId, { participantId: "p1", identity: "b" }),
      "participant_already_joined"
    );
    await provider.leaveParticipant(sessionId, "p1");
    await expectRoomError(() => provider.leaveParticipant(sessionId, "p1"), "participant_already_left");
  });

  it("closes the participant memory scope on leave and records it in the event log", async () => {
    const provider = deterministicProvider();
    const session = await provider.createRoom();
    const sessionId = session.sessionRef.id;
    const joined = await provider.joinParticipant(sessionId, { participantId: "p1", identity: "a" });
    expect(joined.memoryScopeStatus).toBe("open");
    const left = await provider.leaveParticipant(sessionId, "p1", { reason: "hangup" });
    expect(left.status).toBe("left");
    expect(left.memoryScopeStatus).toBe("closed");
    const events = await provider.events(sessionId);
    const leftEvent = events.find((event) => event.kind === "participant.left");
    expect(leftEvent?.data).toMatchObject({ memoryScopeId: joined.memoryScopeRef.id, memoryScopeStatus: "closed" });
  });

  it("rejects publishing or sending on behalf of a left or unknown participant", async () => {
    const provider = deterministicProvider();
    const session = await provider.createRoom();
    const sessionId = session.sessionRef.id;
    await provider.joinParticipant(sessionId, { participantId: "p1", identity: "a" });
    await provider.leaveParticipant(sessionId, "p1");
    await expectRoomError(
      () => provider.publishTrack(sessionId, { participantId: "p1", kind: "audio" }),
      "participant_left"
    );
    await expectRoomError(() => provider.sendData(sessionId, { fromParticipantId: "p1" }), "participant_left");
    await expectRoomError(() => provider.sendData(sessionId, { fromParticipantId: "ghost" }), "participant_not_found");
  });

  it("enforces track lifecycle codes", async () => {
    const provider = deterministicProvider();
    const session = await provider.createRoom();
    const sessionId = session.sessionRef.id;
    await provider.joinParticipant(sessionId, { participantId: "p1", identity: "a" });
    const track = await provider.publishTrack(sessionId, { participantId: "p1", kind: "video" });
    await provider.unpublishTrack(sessionId, track.id);
    await expectRoomError(() => provider.unpublishTrack(sessionId, track.id), "track_already_unpublished");
    await expectRoomError(() => provider.unpublishTrack(sessionId, "ghost"), "track_not_found");
  });

  it("accepts audio, video, and data track kinds", async () => {
    const provider = deterministicProvider();
    const session = await provider.createRoom();
    const sessionId = session.sessionRef.id;
    await provider.joinParticipant(sessionId, { participantId: "p1", identity: "a" });
    for (const kind of ["audio", "video", "data"] as const) {
      const track = await provider.publishTrack(sessionId, { participantId: "p1", kind });
      expect(track.kind).toBe(kind);
    }
  });

  it("enforces turn lifecycle codes and no-active-turn on interrupt", async () => {
    const provider = deterministicProvider();
    const session = await provider.createRoom();
    const sessionId = session.sessionRef.id;
    await provider.joinParticipant(sessionId, { participantId: "p1", identity: "a" });
    await expectRoomError(() => provider.interrupt(sessionId), "no_active_turn");
    const turn = await provider.startTurn(sessionId, { participantId: "p1" });
    await provider.endTurn(sessionId, turn.id);
    await expectRoomError(() => provider.endTurn(sessionId, turn.id), "turn_already_ended");
    await expectRoomError(() => provider.endTurn(sessionId, "ghost"), "turn_not_found");
    await expectRoomError(() => provider.interrupt(sessionId, { turnId: turn.id }), "no_active_turn");
  });

  it("marks the active turn interrupted on barge-in", async () => {
    const provider = deterministicProvider();
    const session = await provider.createRoom();
    const sessionId = session.sessionRef.id;
    await provider.joinParticipant(sessionId, { participantId: "p1", identity: "a" });
    const turn = await provider.startTurn(sessionId, { participantId: "p1" });
    const receipt = await provider.interrupt(sessionId, { participantId: "p1" });
    expect(receipt.turnId).toBe(turn.id);
    const after = await provider.getSession(sessionId);
    expect(after.turns.find((candidate) => candidate.id === turn.id)?.interrupted).toBe(true);
  });
});

describe("realtime room agent job lifecycle", () => {
  async function jobSession(): Promise<{ provider: InMemoryRealtimeRoomProvider; sessionId: string }> {
    const provider = deterministicProvider();
    const session = await provider.createRoom();
    return { provider, sessionId: session.sessionRef.id };
  }

  it("walks the graceful lifecycle dispatched -> accepted -> running -> completed", async () => {
    const { provider, sessionId } = await jobSession();
    const job = await provider.dispatchAgentJob(sessionId, { agentName: "worker" });
    expect(job.status).toBe("dispatched");
    expect(job.processRef.kind).toBe("realtime");
    expect((await provider.acceptAgentJob(sessionId, job.id)).status).toBe("accepted");
    const running = await provider.startAgentJob(sessionId, job.id);
    expect(running.status).toBe("running");
    expect(running.processRef.status).toBe("running");
    const completed = await provider.completeAgentJob(sessionId, job.id);
    expect(completed.status).toBe("completed");
    expect(completed.processRef.status).toBe("stopped");
  });

  it("supports crash then redispatch with predecessor linkage", async () => {
    const { provider, sessionId } = await jobSession();
    const job = await provider.dispatchAgentJob(sessionId, { agentName: "worker" });
    await provider.acceptAgentJob(sessionId, job.id);
    await provider.startAgentJob(sessionId, job.id);
    const crashed = await provider.crashAgentJob(sessionId, job.id, { reason: "oom" });
    expect(crashed.status).toBe("crashed");
    expect(crashed.crashReason).toBe("oom");
    expect(crashed.processRef.status).toBe("failed");

    const replacement = await provider.redispatchAgentJob(sessionId, job.id, { agentName: "worker" });
    expect(replacement.status).toBe("dispatched");
    expect(replacement.redispatchedFromJobId).toBe(job.id);
    expect(replacement.processRef.id).not.toBe(job.processRef.id);

    const superseded = await provider.getJob(sessionId, job.id);
    expect(superseded.status).toBe("redispatched");
    expect(superseded.redispatchedToJobId).toBe(replacement.id);
  });

  it("rejects illegal job transitions with typed codes", async () => {
    const { provider, sessionId } = await jobSession();
    const job = await provider.dispatchAgentJob(sessionId, { agentName: "worker" });
    await expectRoomError(() => provider.startAgentJob(sessionId, job.id), "job_invalid_transition");
    await expectRoomError(() => provider.redispatchAgentJob(sessionId, job.id), "job_invalid_transition");
    await expectRoomError(() => provider.acceptAgentJob(sessionId, "ghost"), "job_not_found");
  });

  it("rejects job signals on a closed session", async () => {
    const { provider, sessionId } = await jobSession();
    const job = await provider.dispatchAgentJob(sessionId, { agentName: "worker" });
    await provider.closeSession(sessionId);
    await expectRoomError(() => provider.acceptAgentJob(sessionId, job.id), "session_not_active");
  });
});

describe("createRealtimeRoomInterruptionReceipt", () => {
  it("stamps the protocol and requires a session id", () => {
    const receipt = createRealtimeRoomInterruptionReceipt({ sessionId: "s1", reason: "barge-in" });
    expect(receipt.protocol).toBe(OMEGA_REALTIME_ROOM_INTERRUPTION_RECEIPT_PROTOCOL);
    expect(receipt.sessionId).toBe("s1");
    expect(isRealtimeRoomError(catchThrow(() => createRealtimeRoomInterruptionReceipt({ sessionId: "  " })))).toBe(true);
  });

  it("rejects a negative atOffsetMs with invalid_input", () => {
    const error = catchThrow(() => createRealtimeRoomInterruptionReceipt({ sessionId: "s1", atOffsetMs: -1 }));
    expect(isRealtimeRoomError(error)).toBe(true);
    expect((error as RealtimeRoomError).code).toBe("invalid_input");
  });
});

/**
 * Misbehaving provider: inherits a correct fixture but strips interruption events
 * from the log. `interrupt` still returns a valid receipt, so only the event-log
 * check catches it - the case the actuation requirement names. It must fail
 * conformance precisely at the `interrupt` step.
 */
class SkipInterruptionEventProvider extends InMemoryRealtimeRoomProvider {
  override async events(sessionId?: string): Promise<readonly RealtimeRoomEvent[]> {
    const events = await super.events(sessionId);
    return events.filter((event) => event.kind !== "interruption");
  }
}

/** Misbehaving provider that throws when the runner reaches dispatch. */
class ThrowOnDispatchProvider extends InMemoryRealtimeRoomProvider {
  override dispatchAgentJob(): Promise<RealtimeRoomDispatchJob> {
    return Promise.reject(new Error("dispatch not supported by this stub"));
  }
}

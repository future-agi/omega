import { describe, expect, it } from "vitest";
import {
  OMEGA_WORKER_RECOVERY_PLAN_PROTOCOL,
  createOmegaWorkerRecoveryPlan,
  createOmegaWorkerRecoveryPlanFromSessions,
  isOmegaWorkerRecoveryPlan,
  omegaRecoverableWorkerSessionFromInteractiveSession,
  parseOmegaWorkerRecoveryPlan,
  summarizeOmegaWorkerRecoveryPlan,
  type OmegaInteractiveWorkerSession,
  type OmegaRecoverableWorkerSession
} from "./index.js";

const NOW = "2026-06-02T01:00:00.000Z";
const RECENT = "2026-06-02T00:59:00.000Z"; // 60s ago
const STALE = "2026-06-02T00:50:00.000Z"; // 600s ago

function session(over: Partial<OmegaRecoverableWorkerSession> & Pick<OmegaRecoverableWorkerSession, "id" | "status">): OmegaRecoverableWorkerSession {
  return { lastActivityAt: RECENT, ...over };
}

describe("createOmegaWorkerRecoveryPlan", () => {
  it("resumes recent active/ready workers and restarts stale (orphaned) ones, re-delivering their work", () => {
    const plan = createOmegaWorkerRecoveryPlan({
      at: NOW,
      staleAfterMs: 300_000,
      sessions: [
        session({ id: "s-recent", status: "active", lastActivityAt: RECENT }),
        session({ id: "s-stale", status: "active", lastActivityAt: STALE, deliveryRefs: ["d-1", "d-2"] })
      ]
    });
    expect(plan.protocol).toBe(OMEGA_WORKER_RECOVERY_PLAN_PROTOCOL);
    expect(plan.resume).toEqual(["s-recent"]);
    expect(plan.restart).toEqual(["s-stale"]);
    expect(plan.redeliver).toEqual(["d-1", "d-2"]);
    expect(plan.recoveryStatus).toBe("degraded");
  });

  it("classifies blocked -> needs_input and failed -> terminal", () => {
    const plan = createOmegaWorkerRecoveryPlan({
      at: NOW,
      sessions: [
        session({ id: "s-blocked", status: "blocked", lastActivityAt: RECENT }),
        session({ id: "s-failed", status: "failed", lastActivityAt: RECENT })
      ]
    });
    expect(plan.needsInput).toEqual(["s-blocked"]);
    expect(plan.terminal).toEqual(["s-failed"]);
    expect(plan.byDecision).toMatchObject({ needs_input: 1, terminal: 1, resume: 0, restart: 0 });
  });

  it("reports recoveryStatus ready when everything resumes cleanly", () => {
    const plan = createOmegaWorkerRecoveryPlan({
      at: NOW,
      sessions: [
        session({ id: "a", status: "active", lastActivityAt: RECENT }),
        session({ id: "b", status: "ready", lastActivityAt: RECENT })
      ]
    });
    expect(plan.recoveryStatus).toBe("ready");
    expect(plan.resume).toEqual(["a", "b"]);
    expect(plan.redeliver).toEqual([]);
  });

  it("reports blocked when there are no sessions or nothing recoverable", () => {
    expect(createOmegaWorkerRecoveryPlan({ at: NOW, sessions: [] }).recoveryStatus).toBe("blocked");
    const allFailed = createOmegaWorkerRecoveryPlan({
      at: NOW,
      sessions: [session({ id: "x", status: "failed" }), session({ id: "y", status: "failed" })]
    });
    expect(allFailed.recoveryStatus).toBe("blocked");
  });

  it("dedupes re-delivery ids across multiple orphaned workers", () => {
    const plan = createOmegaWorkerRecoveryPlan({
      at: NOW,
      sessions: [
        session({ id: "s1", status: "active", lastActivityAt: STALE, deliveryRefs: ["d-1", "shared"] }),
        session({ id: "s2", status: "ready", lastActivityAt: STALE, deliveryRefs: ["shared", "d-2"] })
      ]
    });
    expect(plan.redeliver).toEqual(["d-1", "d-2", "shared"]);
  });

  it("is deterministic, order-independent, and round-trips guard/parse + summary", () => {
    const sessions = [
      session({ id: "z", status: "active", lastActivityAt: RECENT }),
      session({ id: "a", status: "active", lastActivityAt: STALE, deliveryRefs: ["d"] }),
      session({ id: "m", status: "blocked" })
    ];
    const p1 = createOmegaWorkerRecoveryPlan({ at: NOW, sessions });
    const p2 = createOmegaWorkerRecoveryPlan({ at: NOW, sessions: [...sessions].reverse() });
    expect(p2.fingerprint).toBe(p1.fingerprint);
    expect(p2.planId).toBe(p1.planId);
    expect(isOmegaWorkerRecoveryPlan(p1)).toBe(true);
    expect(parseOmegaWorkerRecoveryPlan(p1)).toBe(p1);
    expect(summarizeOmegaWorkerRecoveryPlan(p1)).toMatchObject({ recoveryStatus: p1.recoveryStatus, totalSessions: 3 });
    expect(() => parseOmegaWorkerRecoveryPlan({ protocol: "nope" })).toThrow();
  });
});

describe("recovery plan from durable interactive-worker-session snapshots", () => {
  // Minimal real-shaped session: the bridge reads only sessionId/workers/status/capturedAt/turns.
  function workerSession(over: Record<string, unknown>): OmegaInteractiveWorkerSession {
    return {
      sessionId: "sess-1",
      capturedAt: "2026-06-02T00:40:00.000Z",
      status: "active",
      workers: [{ id: "worker-a" }],
      turns: [],
      ...over
    } as unknown as OmegaInteractiveWorkerSession;
  }
  function turn(over: Record<string, unknown>) {
    return { deliveryId: "d", at: "2026-06-02T00:41:00.000Z", requiresAck: true, acknowledgementStatus: undefined, ...over };
  }

  it("derives lastActivityAt from the latest turn and in-flight deliveries from unacked turns", () => {
    const session = workerSession({
      turns: [
        turn({ deliveryId: "d-1", at: "2026-06-02T00:42:00.000Z", requiresAck: true, acknowledgementStatus: "handled" }), // resolved
        turn({ deliveryId: "d-2", at: "2026-06-02T00:55:00.000Z", requiresAck: true, acknowledgementStatus: "received" }), // in-flight
        turn({ deliveryId: "d-3", at: "2026-06-02T00:50:00.000Z", requiresAck: false, acknowledgementStatus: undefined }) // no ack required
      ]
    });
    const mapped = omegaRecoverableWorkerSessionFromInteractiveSession(session);
    expect(mapped.id).toBe("sess-1");
    expect(mapped.workerId).toBe("worker-a");
    expect(mapped.status).toBe("active");
    expect(mapped.lastActivityAt).toBe("2026-06-02T00:55:00.000Z"); // latest turn, not capturedAt
    expect(mapped.deliveryRefs).toEqual(["d-2"]); // only the unacked, ack-required turn
  });

  it("plans recovery directly from sessions: a stale active worker is restarted with its in-flight work re-delivered", () => {
    const sessions = [
      workerSession({ sessionId: "fresh", status: "active", capturedAt: "2026-06-02T00:59:30.000Z", turns: [] }),
      workerSession({
        sessionId: "orphan",
        status: "active",
        capturedAt: "2026-06-02T00:30:00.000Z",
        turns: [turn({ deliveryId: "lost-1", at: "2026-06-02T00:30:00.000Z", requiresAck: true, acknowledgementStatus: "received" })]
      })
    ];
    const plan = createOmegaWorkerRecoveryPlanFromSessions(sessions, { at: "2026-06-02T01:00:00.000Z", staleAfterMs: 300_000 });
    expect(plan.protocol).toBe(OMEGA_WORKER_RECOVERY_PLAN_PROTOCOL);
    expect(plan.resume).toEqual(["fresh"]);
    expect(plan.restart).toEqual(["orphan"]);
    expect(plan.redeliver).toEqual(["lost-1"]);
    expect(plan.recoveryStatus).toBe("degraded");
  });
});

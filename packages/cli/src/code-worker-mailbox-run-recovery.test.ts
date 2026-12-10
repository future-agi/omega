import { describe, expect, it } from "vitest";
import {
  type JsonObject,
  type OmegaDelegatedWorkArtifactRecord
} from "@omega/core";
import {
  codeWorkerMailboxRunRecoveryAppliedPacket,
  codeWorkerMailboxRunRecoveryApplyRequest,
  codeWorkerMailboxRunRecoveryPlanFromResponse,
  codeWorkerMailboxRunRecoveryPlanRequest,
  codeWorkerMailboxRunRecoveryPlannedPacket,
  codeWorkerMailboxRunRecoveryPreflightRequested,
  codeWorkerMailboxRunRecoverySessionLimit,
  codeWorkerMailboxRunRecoveryShouldApply,
  codeWorkerMailboxRunRecoverySkippedPacket
} from "./code-worker-mailbox-run-recovery.js";

describe("code-worker mailbox-run recovery helpers", () => {
  it("detects recovery request and apply policy aliases", () => {
    expect(codeWorkerMailboxRunRecoveryPreflightRequested([])).toBe(false);
    expect(codeWorkerMailboxRunRecoveryPreflightRequested(["--recovery-preflight"])).toBe(true);
    expect(codeWorkerMailboxRunRecoveryPreflightRequested(["--recover-before-run"])).toBe(true);
    expect(codeWorkerMailboxRunRecoveryPreflightRequested(["--recover-stale-workers"])).toBe(true);
    expect(codeWorkerMailboxRunRecoveryPreflightRequested(["--apply-recovery"])).toBe(true);
    expect(codeWorkerMailboxRunRecoveryPreflightRequested(["--apply-recovery-before-run"])).toBe(true);
    expect(codeWorkerMailboxRunRecoveryShouldApply(["--recovery-preflight"])).toBe(false);
    expect(codeWorkerMailboxRunRecoveryShouldApply(["--apply-recovery"])).toBe(true);
    expect(codeWorkerMailboxRunRecoveryShouldApply(["--apply-recovery-before-run"])).toBe(true);
  });

  it("builds plan requests and clamps session limits", () => {
    const request = codeWorkerMailboxRunRecoveryPlanRequest({
      args: [
        "--recovery-stale-after-ms",
        "5000",
        "--recovery-at",
        "2026-06-05T00:00:00.000Z",
        "--recovery-plan-id",
        "plan-1"
      ],
      sessionId: "session-1",
      sessionRecords: [delegatedRecord("record-1")]
    });

    expect(codeWorkerMailboxRunRecoverySessionLimit([])).toBe(100);
    expect(codeWorkerMailboxRunRecoverySessionLimit(["--recovery-session-limit", "0"])).toBe(1);
    expect(codeWorkerMailboxRunRecoverySessionLimit(["--recovery-session-limit", "7"])).toBe(7);
    expect(request).toMatchObject({
      interactiveSessions: [expect.objectContaining({ sessionId: "session-1" })],
      staleAfterMs: 5000,
      at: "2026-06-05T00:00:00.000Z",
      planId: "plan-1",
      metadata: {
        source: "omega-cli",
        surface: "code-worker-recovery-preflight",
        mailboxSessionId: "session-1"
      }
    });
  });

  it("builds skipped and planned packets from hosted recovery state", () => {
    const recoveryPlan = { protocol: "omega-worker-recovery-plan/v0", planId: "plan-1" } as unknown as JsonObject;
    const planResponse = {
      recoveryPlan,
      source: "interactive_worker_sessions"
    } as unknown as JsonObject;

    expect(codeWorkerMailboxRunRecoverySkippedPacket({
      serverUrl: "http://omega.server",
      sessionId: "session-1"
    })).toEqual({
      status: "skipped",
      reason: "no_interactive_worker_sessions",
      serverUrl: "http://omega.server",
      sessionId: "session-1",
      interactiveSessionRecordIds: []
    });
    expect(codeWorkerMailboxRunRecoveryPlanFromResponse(planResponse)).toBe(recoveryPlan);
    expect(() => codeWorkerMailboxRunRecoveryPlanFromResponse({})).toThrow("Expected object response field: recoveryPlan");
    expect(codeWorkerMailboxRunRecoveryPlannedPacket({
      serverUrl: "http://omega.server",
      sessionId: "session-1",
      planResponse,
      sessionRecords: [delegatedRecord("record-1"), delegatedRecord("record-2")],
      recoveryPlan
    })).toEqual({
      status: "planned",
      serverUrl: "http://omega.server",
      sessionId: "session-1",
      source: "interactive_worker_sessions",
      interactiveSessionRecordIds: ["record-1", "record-2"],
      recoveryPlan
    });
  });

  it("builds apply requests and applied packets", () => {
    const recoveryPlan = { protocol: "omega-worker-recovery-plan/v0", planId: "plan-1" } as unknown as JsonObject;
    const applyRequest = codeWorkerMailboxRunRecoveryApplyRequest({
      args: [
        "--recovery-now",
        "2026-06-05T00:01:00.000Z",
        "--recovery-record-id",
        "recovery-record",
        "--recovery-record-source",
        "omega-cli:test-recovery",
        "--recovery-record-tag",
        "daemon",
        "--recovery-record-tag",
        " daemon "
      ],
      sessionId: "session-1",
      recoveryPlan
    });

    expect(applyRequest).toEqual({
      plan: recoveryPlan,
      now: "2026-06-05T00:01:00.000Z",
      saveRecord: true,
      recordId: "recovery-record",
      recordSource: "omega-cli:test-recovery",
      recordTags: ["code-worker", "recovery-preflight", "session-1", "daemon"]
    });
    expect(codeWorkerMailboxRunRecoveryApplyRequest({
      args: ["--save-recovery-record"],
      sessionId: "session-1",
      recoveryPlan
    })).toMatchObject({
      saveRecord: true,
      recordSource: "omega-cli:code-worker-recovery-preflight"
    });
    expect(codeWorkerMailboxRunRecoveryAppliedPacket({
      serverUrl: "http://omega.server",
      sessionId: "session-1",
      planResponse: { source: "interactive_worker_sessions", recoveryPlan } as unknown as JsonObject,
      sessionRecords: [delegatedRecord("record-1")],
      recoveryPlan,
      applyResponse: {
        execution: { id: "execution-1" },
        record: { id: "recovery-record" }
      } as unknown as JsonObject
    })).toEqual({
      status: "applied",
      serverUrl: "http://omega.server",
      sessionId: "session-1",
      source: "interactive_worker_sessions",
      interactiveSessionRecordIds: ["record-1"],
      recoveryPlan,
      execution: { id: "execution-1" },
      record: { id: "recovery-record" }
    });
  });
});

function delegatedRecord(id: string): OmegaDelegatedWorkArtifactRecord {
  return {
    id,
    artifactId: `${id}-artifact`,
    protocol: "omega-interactive-worker-session/v0",
    kind: "interactive_worker_session",
    status: "ready",
    createdAt: "2026-06-05T00:00:00.000Z",
    artifactCreatedAt: "2026-06-05T00:00:00.000Z",
    fingerprint: `${id}-fingerprint`,
    tags: [],
    summary: {},
    artifact: {
      protocol: "omega-interactive-worker-session/v0",
      receiptId: `${id}-receipt`,
      sessionId: "session-1"
    }
  } as unknown as OmegaDelegatedWorkArtifactRecord;
}

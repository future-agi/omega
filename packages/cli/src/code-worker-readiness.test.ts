import { describe, expect, it } from "vitest";
import {
  codeWorkerBriefBlockers,
  codeWorkerBriefStatus,
  codeWorkerReadinessCheckExitCode
} from "./code-worker-readiness.js";
import {
  type AgentMailboxSnapshot,
  type OmegaInteractiveWorkerSession,
  type OmegaInteractiveWorkerSessionEval
} from "@omega/core";

describe("code-worker readiness helpers", () => {
  it("classifies continuity readiness with fail-closed precedence", () => {
    expect(codeWorkerBriefStatus({ latestSession: undefined, latestEval: undefined, mailbox: undefined })).toBe("not_started");
    expect(codeWorkerBriefStatus({ latestSession: session({ status: "blocked" }), latestEval: evaluation("passed"), mailbox: mailbox(0) })).toBe("needs_attention");
    expect(codeWorkerBriefStatus({ latestSession: session(), latestEval: evaluation("failed"), mailbox: mailbox(0) })).toBe("needs_attention");
    expect(codeWorkerBriefStatus({ latestSession: session(), latestEval: evaluation("passed"), mailbox: mailbox(1) })).toBe("needs_response");
    expect(codeWorkerBriefStatus({ latestSession: session({ unresolvedWorkerAsks: 1 }), latestEval: evaluation("passed"), mailbox: mailbox(0) })).toBe("needs_response");
    expect(codeWorkerBriefStatus({ latestSession: session(), latestEval: undefined, mailbox: mailbox(0) })).toBe("needs_eval");
    expect(codeWorkerBriefStatus({ latestSession: session(), latestEval: evaluation("warning"), mailbox: mailbox(0) })).toBe("needs_attention");
    expect(codeWorkerBriefStatus({ latestSession: session(), latestEval: evaluation("passed"), mailbox: mailbox(0) })).toBe("ready");
  });

  it("surfaces operator blockers from readiness evidence", () => {
    expect(codeWorkerBriefBlockers("not_started", undefined, undefined, undefined)).toEqual([
      "No interactive code-worker session exists yet."
    ]);
    expect(codeWorkerBriefBlockers("needs_response", evaluation("warning"), mailbox(2), session({ unresolvedWorkerAsks: 1 }))).toEqual([
      "Latest interactive session eval has warnings that need review.",
      "Mailbox has 2 pending deliveries.",
      "Latest interactive code-worker session has 1 unresolved worker supervisor ask."
    ]);
  });

  it("makes --check fail unless readiness is ready", () => {
    expect(codeWorkerReadinessCheckExitCode(["--check"], "needs_response")).toBe(1);
    expect(codeWorkerReadinessCheckExitCode(["--check"], "ready")).toBe(0);
    expect(codeWorkerReadinessCheckExitCode([], "needs_response")).toBe(0);
  });
});

function session(input: {
  readonly status?: "active" | "ready" | "blocked" | "failed";
  readonly unresolvedWorkerAsks?: number;
} = {}): OmegaInteractiveWorkerSession {
  return {
    status: input.status ?? "ready",
    metrics: {
      unresolvedWorkerAsks: input.unresolvedWorkerAsks ?? 0
    }
  } as unknown as OmegaInteractiveWorkerSession;
}

function evaluation(status: "passed" | "warning" | "failed"): OmegaInteractiveWorkerSessionEval {
  return { status } as unknown as OmegaInteractiveWorkerSessionEval;
}

function mailbox(pendingCount: number): AgentMailboxSnapshot {
  return {
    summary: {
      pendingCount
    }
  } as unknown as AgentMailboxSnapshot;
}

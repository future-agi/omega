import { describe, expect, it } from "vitest";
import { type JsonObject } from "@omega/core";
import { codeWorkerBriefBlockers, codeWorkerBriefStatus } from "./code-worker-readiness.js";
import {
  CODE_WORKER_REPL_FIELD_MISSING,
  formatCodeWorkerReplBrief,
  formatCodeWorkerReplCommandOutput
} from "./code-worker-repl-output-format.js";

/** The `--json` shape `omega code-worker brief` prints, built the way the command builds it. */
function briefPayload(input: {
  readonly hasSession: boolean;
  readonly evalStatus?: "passed" | "failed" | "warning";
  readonly pendingCount?: number;
  readonly unresolvedWorkerAsks?: number;
}): JsonObject {
  const latestSession = input.hasSession
    ? ({
        status: "completed",
        metrics: { unresolvedWorkerAsks: input.unresolvedWorkerAsks ?? 0, evidenceCoverageRate: 1 }
      } as never)
    : undefined;
  const latestEval = input.evalStatus !== undefined ? ({ status: input.evalStatus, score: 1 } as never) : undefined;
  const mailbox = ({ summary: { pendingCount: input.pendingCount ?? 0 }, session: { id: "s" } } as never);
  const status = codeWorkerBriefStatus({ latestSession, latestEval, mailbox });
  const blockers = codeWorkerBriefBlockers(status, latestEval, mailbox, latestSession);
  return {
    brief: {
      protocol: "omega-code-worker-continuity-brief/v0",
      status,
      blockers,
      // The booleans object the old formatter mistakenly read the verdict out of.
      readiness: { hasInteractiveSession: input.hasSession, hasEval: latestEval !== undefined, mailboxFound: true }
    },
    caseFile: { status, blockers }
  };
}

describe("the compact /brief line never contradicts its own readiness result", () => {
  it("THE DEFECT: a needs_eval result with one blocker never renders as unknown/0", () => {
    const line = formatCodeWorkerReplBrief(briefPayload({ hasSession: true }));
    expect(line).toBe("Brief: readiness=needs_eval; blockers=1");
    expect(line).not.toContain("unknown");
    expect(line).not.toContain("blockers=0");
  });

  it("agrees with the detailed result for EVERY readiness status the brief can carry", () => {
    const cases = [
      briefPayload({ hasSession: false }),
      briefPayload({ hasSession: true }),
      briefPayload({ hasSession: true, evalStatus: "passed" }),
      briefPayload({ hasSession: true, evalStatus: "failed" }),
      briefPayload({ hasSession: true, evalStatus: "warning" }),
      briefPayload({ hasSession: true, evalStatus: "passed", pendingCount: 2 }),
      briefPayload({ hasSession: true, evalStatus: "passed", unresolvedWorkerAsks: 3 })
    ];
    const seen = new Set<string>();
    for (const payload of cases) {
      const brief = payload.brief as JsonObject;
      const status = String(brief.status);
      const blockers = (brief.blockers as unknown[]).length;
      seen.add(status);
      expect(formatCodeWorkerReplBrief(payload)).toBe(`Brief: readiness=${status}; blockers=${blockers}`);
      // A status that names a blocker can never be summarized as having none.
      if (status !== "ready") {
        expect(blockers).toBeGreaterThan(0);
      }
    }
    expect(seen).toEqual(new Set(["not_started", "needs_eval", "needs_attention", "needs_response", "ready"]));
  });

  it("reports a ready brief as ready with no blockers", () => {
    expect(formatCodeWorkerReplBrief(briefPayload({ hasSession: true, evalStatus: "passed" })))
      .toBe("Brief: readiness=ready; blockers=0");
  });

  it("falls back to the case file's blockers, which are the same array", () => {
    const payload = briefPayload({ hasSession: true });
    delete (payload.brief as JsonObject).blockers;
    expect(formatCodeWorkerReplBrief(payload)).toBe("Brief: readiness=needs_eval; blockers=1");
  });

  it("says a field was unreported rather than inventing a placid default", () => {
    // A receipt missing the verdict is a contract violation. Rendering it as `unknown; blockers=0`
    // is indistinguishable from a healthy brief, which is the failure this defect was.
    const line = formatCodeWorkerReplBrief({ brief: { protocol: "omega-code-worker-continuity-brief/v0" } });
    expect(line).toBe(`Brief: readiness=${CODE_WORKER_REPL_FIELD_MISSING}; blockers=${CODE_WORKER_REPL_FIELD_MISSING}`);
    expect(line).not.toContain("blockers=0");
  });

  it("routes /brief through the command formatter the REPL calls", () => {
    expect(formatCodeWorkerReplCommandOutput("brief", briefPayload({ hasSession: true })))
      .toBe("Brief: readiness=needs_eval; blockers=1");
  });
});

describe("the other compact lines keep their shapes", () => {
  it("status", () => {
    expect(formatCodeWorkerReplCommandOutput("status", {
      started: false, interactiveSessions: { count: 0 }, mailbox: { summary: { pendingCount: 0, acknowledgedCount: 0 } }
    })).toBe("Status: not started; sessions=0; pending=0; acknowledged=0");
  });

  it("eval", () => {
    expect(formatCodeWorkerReplCommandOutput("eval", { evaluation: { status: "passed", score: 1 } }))
      .toBe("Eval: passed score=1.000");
  });

  it("proof", () => {
    expect(formatCodeWorkerReplCommandOutput("proof", { proof: { status: "passed", readinessStatus: "ready" } }))
      .toBe("Proof: passed readiness=ready");
  });

  it("fresh returns the turn content", () => {
    expect(formatCodeWorkerReplCommandOutput("fresh", { content: "Echo: do a thing" })).toBe("Echo: do a thing");
  });
});

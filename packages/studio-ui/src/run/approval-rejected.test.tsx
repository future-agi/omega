// A run that a rejected approval failed reads as "Rejected", not as a generic failure: the run bar's word, and the turn's
// line with who rejected it (the decision's receipt actor in words) and why. Who decided reads the same everywhere.
import { renderToStaticMarkup } from "react-dom/server";
import type { StudioInterrupt, StudioRunView } from "@omega/studio-protocol/client";
import { describe, expect, it } from "vitest";
import { actorWords } from "../interrupts/decision-words.js";
import { runLine } from "../story/run-line.js";
import { stepRows } from "../story/step-rows.js";
import { RunBar } from "./RunBar.js";
import type { RunModel } from "./run-model.js";
import { gateRejection, rejectedGate } from "./status.js";

const view = (metadata: Record<string, unknown> | undefined) => ({
  steps: [
    { nodeId: "draft", kind: "agent", status: "succeeded" },
    { nodeId: "review", kind: "approval", status: "failed", error: "Approval review-gate was rejected: Not today", ...(metadata === undefined ? {} : { metadata }) }
  ]
}) as unknown as StudioRunView;

const REJECTED = { failure: "approval_rejected", approvalId: "review-gate" };

const bar = (run: RunModel) => renderToStaticMarkup(
  <RunBar title="Probe" run={run} inputOpen={false} busy={false} reconnecting={false} problem={undefined}
    onOpenInput={() => undefined} onCancel={() => undefined} onContinue={() => undefined} onNewRun={() => undefined} />
);

describe("a rejected approval", () => {
  it("names who decided in words: you, the access token, a schedule, a signed-in user", () => {
    expect(["local", "token", "cron", "user:ana", "someone-else"].map(actorWords)).toEqual(["you", "the access token", "a schedule", "ana", "someone-else"]);
  });

  it("finds the gate from its failed step's approval_rejected metadata, and nothing on another failure", () => {
    expect(rejectedGate(view(REJECTED))).toEqual({ nodeId: "review", approvalId: "review-gate" });
    expect(rejectedGate(view(undefined))).toBeUndefined();
    expect(rejectedGate(view({ failure: "timeout", approvalId: "review-gate" }))).toBeUndefined();
    expect(rejectedGate(undefined)).toBeUndefined();
  });

  it("reads as Rejected at the gate, by whom and why, on the turn's line; any other failure still reads Failed at", () => {
    expect(runLine({ status: "failed", totals: undefined, failedAt: "Approve reply", rejected: { by: "the access token", reason: "Not today" } }).word)
      .toBe("Rejected at Approve reply by the access token: Not today");
    expect(runLine({ status: "failed", totals: undefined, failedAt: "Approve reply", rejected: { by: undefined, reason: "  " } }).word)
      .toBe("Rejected at Approve reply");
    expect(runLine({ status: "failed", totals: undefined, failedAt: "Approve reply" }).word).toBe("Failed at Approve reply");
  });

  it("shows Rejected in the run bar for a run its rejected approval failed, and Failed for any other failed run", () => {
    const rejected = bar({ runId: "run-1", status: "failed", view: view(REJECTED) } as unknown as RunModel);
    expect(rejected).toContain("Rejected");
    expect(rejected).toContain('data-rejected="true"');
    expect(rejected).not.toContain(">Failed<");
    const failed = bar({ runId: "run-2", status: "failed", view: view(undefined) } as unknown as RunModel);
    expect(failed).toContain(">Failed<");
    expect(failed).not.toContain("data-rejected");
  });

  it("takes who rejected it and why from the decision on that exact approval, never another approval on the same node", () => {
    const gate = { nodeId: "review", approvalId: "a1" };
    const first = decision("a1", "reject", "user:ana", "first");
    const later = { ...decision("a2", "reject", "token", "second"), createdAt: "2026-11-16T10:00:09.000Z" };
    expect(gateRejection(gate, [first, later])).toMatchObject({ actor: "user:ana", reason: "first" });
    expect(gateRejection(gate, [later])).toBeUndefined();
    expect(gateRejection(gate, [{ ...first, nodeId: "elsewhere" }])).toBeUndefined();
    expect(gateRejection(gate, [decision("a1", "approve", "token", null)])).toBeUndefined();
  });

  it("names an approver whose id holds replacement patterns exactly as recorded", () => {
    const approved = { ...decision("a1", "approve", "user:a$&b$'c", null), nodeId: "reply" };
    const ran = { steps: [{ nodeId: "input", kind: "input", status: "succeeded", superstep: 0, startedAt: "2026-11-16T10:00:00.000Z",
      endedAt: "2026-11-16T10:00:01.000Z", input: null }, { nodeId: "reply", kind: "agent", status: "succeeded", superstep: 1,
      startedAt: "2026-11-16T10:00:02.000Z", endedAt: "2026-11-16T10:00:03.000Z", input: null }], checkpoints: [] } as unknown as StudioRunView;
    const rows = stepRows({ view: ran, graph: undefined, totals: undefined, decisions: [approved] });
    expect(rows.find((row) => row.kind === "wait")?.title).toBe("Approved by a$&b$'c");
  });
});

function decision(key: string, verdict: "approve" | "reject", actor: string, reason: string | null): StudioInterrupt {
  return {
    id: `r:approval:${key}`, runId: "r", threadId: null, entryId: null, workflowId: "w", kind: "approval", nodeId: "review", label: null, key,
    checkpointId: "cp", reason: "", input: null, answerSchema: null, breakpoint: null, decisions: ["approve", "reject"], status: "resolved",
    createdAt: "2026-11-16T10:00:05.000Z", updatedAt: "2026-11-16T10:00:06.000Z", expiresAt: null,
    resolution: { decision: verdict, reason, answer: null, actor, resolvedAt: "2026-11-16T10:00:06.000Z", receiptId: `rc-${key}` }
  };
}

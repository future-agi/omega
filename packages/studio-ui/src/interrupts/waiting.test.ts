// The page's waiting list and decision words, pure: the change stream's frames keep the pending list and the "waiting
// for you" count right, a server path names its form field, and a 409 from a losing decision says who won.
import { describe, expect, it } from "vitest";
import { StudioClientError, type StudioInterrupt } from "@omega/studio-protocol/client";
import { answerProblemsOf, decidedFrom, decidedLine, pointerOfPath } from "./decision-words.js";
import { EMPTY_PROJECT_STORE, withDecided, withFrame, withLive } from "../changes/project-store.js";
import { studioErrorOf } from "../changes/ProjectProvider.js";

const interrupt = (
  id: string, kind: StudioInterrupt["kind"], status: StudioInterrupt["status"], updatedAt = "2026-10-13T10:00:00.000Z"
): StudioInterrupt => ({
  id, runId: "run_1", threadId: null, entryId: "approval-pair", workflowId: "approval-pair", kind, nodeId: id, label: null, key: id,
  checkpointId: "cp", reason: "why", input: null, answerSchema: null, breakpoint: null, decisions: [], status,
  createdAt: "2026-10-13T10:00:00.000Z", updatedAt, expiresAt: null, resolution: null
});

describe("waiting list (the project store)", () => {
  const snapshot = (interrupts: StudioInterrupt[]) => ({ kind: "studio.snapshot" as const, epoch: "e", seq: 0, runs: [], threads: [], interrupts });
  const change = (seq: number, interrupts: StudioInterrupt[], removedInterruptIds: string[] = []) => ({
    kind: "studio.changes" as const, epoch: "e", seq, runs: [], removedRunIds: [], threads: [], removedThreadIds: [], interrupts, removedInterruptIds
  });

  it("counts decisions, not breakpoint pauses, and follows each change of the stream", () => {
    let state = withFrame(EMPTY_PROJECT_STORE, snapshot([interrupt("refund", "approval", "pending"), interrupt("pause", "breakpoint", "pending")]));
    expect(state.decisions.map((item) => item.id)).toEqual(["refund"]);
    expect(state.pending).toHaveLength(2);
    expect([state.ready, state.live]).toEqual([true, true]);
    state = withFrame(state, change(1, [interrupt("discount", "approval", "pending")]));
    expect(state.decisions.map((item) => item.id)).toEqual(["discount", "refund"]);
    state = withFrame(state, change(2, [interrupt("refund", "approval", "resolved", "2026-10-13T10:01:00.000Z")], ["pause"]));
    expect(state.decisions.map((item) => item.id)).toEqual(["discount"]);
    expect(state.pending.map((item) => item.id)).toEqual(["discount"]);
    expect(state.known.refund?.status).toBe("resolved");
  });

  it("a reconnect's snapshot drops what no longer waits; a decision made here is recorded, not taken off the list", () => {
    let state = withFrame(EMPTY_PROJECT_STORE, snapshot([interrupt("refund", "approval", "pending"), interrupt("discount", "approval", "pending")]));
    state = withLive(state, false);
    expect(state.live).toBe(false);
    state = withFrame(state, snapshot([interrupt("discount", "approval", "pending")]));
    expect([state.live, state.pending.map((item) => item.id), state.known.refund]).toEqual([true, ["discount"], undefined]);
    state = withDecided(state, interrupt("discount", "approval", "resolved", "2026-10-13T10:02:00.000Z"));
    expect([state.decisions.length, state.known.discount?.status]).toEqual([1, "resolved"]);
    expect(withDecided(state, interrupt("discount", "approval", "pending")).known.discount?.status).toBe("resolved");
    // The stream's copy from before the decision (held, still pending) arrives after it: the page keeps the decision.
    state = withFrame(state, change(3, [interrupt("discount", "approval", "pending", "2026-10-13T10:01:30.000Z")]));
    expect(state.known.discount?.status).toBe("resolved");
    state = withFrame(state, change(4, [interrupt("discount", "approval", "resolved", "2026-10-13T10:02:01.000Z")]));
    expect([state.known.discount?.status, state.decisions.length]).toEqual(["resolved", 0]);
  });
});

describe("the change stream's own words", () => {
  it("a studio.error frame says why the server could not read the project; a stream that cannot open says why too", () => {
    expect(studioErrorOf(JSON.stringify({ kind: "studio.error", runId: null, error: "database is locked" }))).toBe("database is locked");
    expect(studioErrorOf("not json")).toBe("the server could not read the project");
    expect(studioErrorOf(JSON.stringify({ error: "" }))).toBe("the server could not read the project");
    const failed = withLive(withFrame(EMPTY_PROJECT_STORE, { kind: "studio.snapshot", epoch: "e", seq: 0, runs: [], threads: [], interrupts: [] }),
      false, "database is locked");
    expect([failed.live, failed.failure]).toEqual([false, "database is locked"]);
    const back = withFrame(failed, { kind: "studio.snapshot", epoch: "e2", seq: 0, runs: [], threads: [], interrupts: [] });
    expect([back.live, back.failure]).toEqual([true, undefined]);
  });
});

describe("decision words", () => {
  it("turns a server path into a form field pointer", () => {
    expect(pointerOfPath("$")).toBe("");
    expect(pointerOfPath("$.plan")).toBe("/plan");
    expect(pointerOfPath("$.items[0].sku")).toBe("/items/0/sku");
  });

  it("reads a 422 answer's problems and a 409's winner", () => {
    const invalid = new StudioClientError(422, "invalid_answer", "bad", { problems: [{ path: "$.seats", message: "must be at least 1" }] });
    expect([...answerProblemsOf(invalid)!.entries()]).toEqual([["/seats", "$.seats must be at least 1"]]);
    const lost = new StudioClientError(409, "interrupt_already_resolved", "Already decided", {
      receiptId: "receipt_1", decision: "approve", reason: null, actor: "local", resolvedAt: "2026-10-13T10:04:00.000Z"
    });
    const winner = decidedFrom(lost)!;
    expect(winner).toMatchObject({ receiptId: "receipt_1", decision: "approve", actor: "local" });
    expect(decidedLine(winner)).toMatch(/^Decided by you at .+: Approved$/);
    expect(decidedFrom(invalid)).toBeUndefined();
  });
});

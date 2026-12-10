// Round 4 of cancel wait=false: the REAL ActiveStudioRun, not a stub whose unsubscribe is a no-op. At the deadline the cancel answers
// 503, and a rollback it was promised is applied when the abort-ignoring step finally returns (the run's finish()).
import { describe, expect, it, vi } from "vitest";
import { StudioProtocolError } from "@omega/studio-protocol";
import { ActiveStudioRun } from "../active-runs.js";
import * as cancelModule from "./cancel.js";

const DEADLINE_MS = 40;
const view = vi.hoisted(() => ({ current: { id: "r1", threadId: null, status: "running" } as unknown }));
// As the real readRunView: once a rollback deleted the run, reading it again throws not_found with details.rolledBack (the tombstone).
vi.mock("../threads/run-views.js", async (original) => ({ ...(await original<typeof import("../threads/run-views.js")>()), readRunView: async () => {
  if (view.current instanceof Error) throw view.current;
  return view.current;
} }));

function realRun(): ActiveStudioRun {
  return new ActiveStudioRun({ workflowRunId: "exec-1", workflowId: "w", traceId: "t", timestamp: "2026-01-01T00:00:00.000Z" } as never);
}
function stateFor(run: ActiveStudioRun) {
  const registry = { active: new Map([["r1", run]]), cancel: () => true };
  const deleteRuns = vi.fn(() => {
    view.current = new StudioProtocolError("not_found", "run r1 was rolled back", 404, { rolledBack: true });
    return { deleted: ["r1"], kept: [] };
  });
  const tombstone = vi.fn();
  const state = { reads: { registry }, devStore: { runStore: { index: { get: async () => undefined } }, runs: { get: async () => undefined }, deleteRuns, policies: { delete: vi.fn(), tombstone } } };
  return { state, deleteRuns, tombstone };
}

describe("cancel deadline with the real ActiveStudioRun", () => {
  it("CANCEL-REAL-RUN-DEADLINE-ROLLBACK-APPLIES: 503 at the deadline, then the real finish() applies the owed rollback once", async () => {
    const run = realRun();
    const { state, deleteRuns, tombstone } = stateFor(run);
    view.current = { id: "r1", threadId: null, status: "running" };
    await expect(cancelModule.cancelStudioRunWith(state as never, "r1", "rollback", undefined, undefined, { timeoutMs: DEADLINE_MS })).rejects.toMatchObject({ code: "run_failed", status: 503 });
    expect(deleteRuns).not.toHaveBeenCalled();
    // The abort-ignoring step returns: the run ends through its real finish().
    view.current = { id: "r1", threadId: null, status: "cancelled" };
    run.finish();
    await expect.poll(() => deleteRuns.mock.calls.length, { timeout: 2000 }).toBe(1);
    expect(deleteRuns).toHaveBeenCalledWith(["r1"]);
    expect(tombstone).toHaveBeenCalledTimes(1);
  });

  it("CANCEL-REAL-RUN-DEADLINE-NO-ROLLBACK-WITHOUT-ROLLBACK-ACTION: a plain interrupt cancel owes nothing after the deadline", async () => {
    const run = realRun();
    const { state, deleteRuns } = stateFor(run);
    view.current = { id: "r1", threadId: null, status: "running" };
    await expect(cancelModule.cancelStudioRunWith(state as never, "r1", "interrupt", undefined, undefined, { timeoutMs: DEADLINE_MS })).rejects.toMatchObject({ code: "run_failed" });
    view.current = { id: "r1", threadId: null, status: "cancelled" };
    run.finish();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(deleteRuns).not.toHaveBeenCalled();
  });

  it("CANCEL-REAL-RUN-DEADLINE-RUN-COMPLETED-NORMALLY: a run that finishes normally after the deadline is not rolled back", async () => {
    const run = realRun();
    const { state, deleteRuns } = stateFor(run);
    view.current = { id: "r1", threadId: null, status: "running" };
    await expect(cancelModule.cancelStudioRunWith(state as never, "r1", "rollback", undefined, undefined, { timeoutMs: DEADLINE_MS })).rejects.toMatchObject({ code: "run_failed" });
    view.current = { id: "r1", threadId: null, status: "completed" };
    run.finish();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(deleteRuns).not.toHaveBeenCalled();
  });

  it("CANCEL-REAL-RUN-DEADLINE-RELEASES-LISTENER-AFTER-FINISH: no finish listener stays on the run after its late finish", async () => {
    const run = realRun();
    const unsubscribed = vi.fn();
    const listen = run.listen.bind(run);
    run.listen = ((listener: Parameters<typeof run.listen>[0]) => { const off = listen(listener); return () => { unsubscribed(); off(); }; }) as typeof run.listen;
    const { state } = stateFor(run);
    view.current = { id: "r1", threadId: null, status: "running" };
    await expect(cancelModule.cancelStudioRunWith(state as never, "r1", "rollback", undefined, undefined, { timeoutMs: DEADLINE_MS })).rejects.toMatchObject({ code: "run_failed" });
    view.current = { id: "r1", threadId: null, status: "cancelled" };
    run.finish();
    await expect.poll(() => unsubscribed.mock.calls.length, { timeout: 2000 }).toBe(1);
  });

  it("CANCEL-REAL-RUN-TWO-DEADLINES-ROLL-BACK-ONCE: two cancels that both hit their deadline apply one rollback", async () => {
    const run = realRun();
    const { state, deleteRuns } = stateFor(run);
    view.current = { id: "r1", threadId: null, status: "running" };
    await expect(cancelModule.cancelStudioRunWith(state as never, "r1", "rollback", undefined, undefined, { timeoutMs: DEADLINE_MS })).rejects.toMatchObject({ code: "run_failed" });
    await expect(cancelModule.cancelStudioRunWith(state as never, "r1", "rollback", undefined, undefined, { timeoutMs: DEADLINE_MS })).rejects.toMatchObject({ code: "run_failed" });
    view.current = { id: "r1", threadId: null, status: "cancelled" };
    run.finish();
    await expect.poll(() => deleteRuns.mock.calls.length, { timeout: 2000 }).toBeGreaterThanOrEqual(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // The second continuation must not apply a second deletion (rollbackStudioRun's own idempotence is the guard).
    expect(deleteRuns.mock.calls.length).toBe(1);
  });
});

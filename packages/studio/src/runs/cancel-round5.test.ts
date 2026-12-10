// Cancel past its deadline with the REAL ActiveStudioRun: a rollback the client was promised is owed once the step returns. From the
// moment the cancel answers 503 until that rollback has been applied (or abandoned) the run's thread must stay busy for a start, so a
// new run never runs beside a run record that is about to be deleted with its thread link and policy.
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioProtocolError } from "@omega/studio-protocol";
import { ActiveStudioRun } from "../active-runs.js";
import { applyMultitaskStrategy, busyRunsOf } from "./multitask.js";
import * as cancelModule from "./cancel.js";
import { rollbackOwed } from "./owed-rollback.js";

const DEADLINE_MS = 40;
const THREAD = "thread-1";
const view = vi.hoisted(() => ({ current: { id: "r1", threadId: "thread-1", status: "running" } as unknown, gates: [] as Promise<void>[] }));
// As the real readRunView: a rolled back run reads as not_found with details.rolledBack. A queued gate holds a read open after it took its snapshot.
vi.mock("../threads/run-views.js", async (original) => ({ ...(await original<typeof import("../threads/run-views.js")>()), readRunView: async () => {
  const snapshot = view.current;
  const gate = view.gates.shift();
  if (gate !== undefined) await gate;
  if (snapshot instanceof Error) throw snapshot;
  return snapshot;
} }));

const set = (status: string) => { view.current = { id: "r1", threadId: THREAD, status }; };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const realRun = () => new ActiveStudioRun({ workflowRunId: "exec-1", workflowId: "w", traceId: "t", timestamp: "2026-01-01T00:00:00.000Z" } as never);

function stateFor(run: ActiveStudioRun) {
  const active = new Map<string, ActiveStudioRun>([["r1", run]]);
  // The registry drops the run when its attempt ends (listeners hear the end first), as the real one does.
  run.listen({ event: () => undefined, finish: () => { active.delete("r1"); } });
  const linked = new Set(["r1"]);
  const registry = { active, cancel: () => true };
  let first = true;
  const deleteRuns = vi.fn(() => {
    if (!first) return { deleted: [], kept: [] };
    first = false;
    linked.clear();
    view.current = new StudioProtocolError("not_found", "run r1 was rolled back", 404, { rolledBack: true });
    return { deleted: ["r1"], kept: [] };
  });
  const tombstone = vi.fn();
  const index = { get: async (id: string) => (id === "r1" ? { id, workflow: { metadata: {} }, status: (view.current as { status?: string }).status ?? "cancelled" } : undefined) };
  const state = { reads: { registry }, devStore: { runStore: { index }, runs: { get: async () => undefined }, threads: { runsOf: () => [...linked] }, records: { threads: { runsOf: async () => [...linked] } },
    deleteRuns, policies: { delete: vi.fn(), tombstone } } };
  return { state, deleteRuns, tombstone, linked };
}

const rejectStart = (state: unknown) => applyMultitaskStrategy(state as never, THREAD, "reject");
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
process.on("unhandledRejection", onUnhandled);
afterEach(() => { unhandled.length = 0; view.gates.length = 0; });

describe("owed rollback after the cancel deadline keeps the thread busy", () => {
  it("CANCEL-OWED-ROLLBACK-HOLDS-THREAD: a start on the thread between the late finish() and the rollback is answered busy", async () => {
    const run = realRun();
    const { state, deleteRuns } = stateFor(run);
    set("running");
    await expect(cancelModule.cancelStudioRunWith(state as never, "r1", "rollback", undefined, undefined, { timeoutMs: DEADLINE_MS })).rejects.toMatchObject({ code: "run_failed", status: 503 });
    set("cancelled");
    // Hold the continuation's read open: the window between the attempt's end and the applied rollback.
    let open!: () => void;
    view.gates.push(new Promise<void>((resolve) => { open = resolve; }));
    run.finish();
    await tick(); await tick();
    expect(deleteRuns).not.toHaveBeenCalled();
    expect(await busyRunsOf(state as never, THREAD)).toEqual(["r1"]);
    await expect(rejectStart(state)).rejects.toMatchObject({ code: "thread_busy", status: 409 });
    open();
    await expect.poll(() => deleteRuns.mock.calls.length, { timeout: 2000 }).toBe(1);
    // Applied: the thread is free again.
    await expect.poll(() => busyRunsOf(state as never, THREAD)).toEqual([]);
    await expect(rejectStart(state)).resolves.toMatchObject({ afterThread: false });
  });

  it("CANCEL-OWED-ROLLBACK-RELEASES-ON-SWALLOWED-409: the thread is free again when the rollback finds nothing to delete", async () => {
    const run = realRun();
    const { state, deleteRuns, linked } = stateFor(run);
    deleteRuns.mockImplementation(() => ({ deleted: [], kept: [] }));
    set("running");
    await expect(cancelModule.cancelStudioRunWith(state as never, "r1", "rollback", undefined, undefined, { timeoutMs: DEADLINE_MS })).rejects.toMatchObject({ code: "run_failed" });
    set("cancelled");
    run.finish();
    await expect.poll(() => deleteRuns.mock.calls.length, { timeout: 2000 }).toBe(1);
    linked.clear();
    await tick();
    await expect(rejectStart(state)).resolves.toMatchObject({ afterThread: false });
    expect(unhandled).toEqual([]);
  });

  it("CANCEL-OWED-ROLLBACK-RELEASES-WHEN-READ-THROWS: the thread is free again when the continuation's read fails", async () => {
    const run = realRun();
    const { state, deleteRuns, linked } = stateFor(run);
    set("running");
    await expect(cancelModule.cancelStudioRunWith(state as never, "r1", "rollback", undefined, undefined, { timeoutMs: DEADLINE_MS })).rejects.toMatchObject({ code: "run_failed" });
    view.current = new Error("store unavailable");
    run.finish();
    await tick(); await tick(); await tick();
    expect(deleteRuns).not.toHaveBeenCalled();
    linked.clear();
    await expect(rejectStart(state)).resolves.toMatchObject({ afterThread: false });
    expect(unhandled).toEqual([]);
  });

  it("CANCEL-OWED-ROLLBACK-TWO-CONTINUATIONS-BOTH-READ-FIRST: both reads precede the first deletion; one deletion, one tombstone, no unhandled rejection", async () => {
    const run = realRun();
    const { state, deleteRuns, tombstone } = stateFor(run);
    set("running");
    await expect(cancelModule.cancelStudioRunWith(state as never, "r1", "rollback", undefined, undefined, { timeoutMs: DEADLINE_MS })).rejects.toMatchObject({ code: "run_failed" });
    await expect(cancelModule.cancelStudioRunWith(state as never, "r1", "rollback", undefined, undefined, { timeoutMs: DEADLINE_MS })).rejects.toMatchObject({ code: "run_failed" });
    set("cancelled");
    const opens: Array<() => void> = [];
    for (let i = 0; i < 2; i += 1) view.gates.push(new Promise<void>((resolve) => { opens.push(resolve); }));
    run.finish();
    await expect.poll(() => view.gates.length, { timeout: 2000 }).toBe(0); // both continuations took their snapshot ("cancelled")
    expect(deleteRuns).not.toHaveBeenCalled();
    opens[0]!(); opens[1]!();
    await expect.poll(() => deleteRuns.mock.calls.length, { timeout: 2000 }).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(tombstone).toHaveBeenCalledTimes(1);
    expect(unhandled).toEqual([]);
  });

  it("CANCEL-OWED-ROLLBACK-NONE-FOR-INTERRUPT: a cancel that owes no rollback leaves no marker, and the thread is free once the step returns", async () => {
    const run = realRun();
    const { state } = stateFor(run);
    set("running");
    await expect(cancelModule.cancelStudioRunWith(state as never, "r1", "interrupt", undefined, undefined, { timeoutMs: DEADLINE_MS })).rejects.toMatchObject({ code: "run_failed" });
    expect(rollbackOwed(state.reads.registry, "r1")).toBe(false);
    set("cancelled");
    run.finish();
    await tick();
    expect(rollbackOwed(state.reads.registry, "r1")).toBe(false);
    expect(await busyRunsOf(state as never, THREAD)).toEqual([]);
  });
});

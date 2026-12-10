// A run or thread deleted outside the page (the API, another tab, a script) enters the page through the project store:
// a change names it, or a reconnect's snapshot no longer lists one the store held. From then on the store says it is
// deleted (a later snapshot does not bring it back), the run is shown as nothing (no status word, no action), and the
// run bar says so. A run the store has not heard of yet (one the page just started) is never taken for deleted.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  STUDIO_CHANGE_DELTA, studioChangeSnapshot, type StudioChangeBody, type StudioChangeRun, type StudioProjectState, type StudioThread
} from "@omega/studio-protocol/client";
import type { RunModel } from "../run/run-model.js";
import { RunBar, type RunBarProps } from "../run/RunBar.js";
import { shownRun } from "../run/shown-run.js";
import { EMPTY_PROJECT_STORE, withFrame } from "./project-store.js";

const AT = "2026-10-15T10:00:00.000Z";
const run = (id: string, threadId: string, status: StudioChangeRun["status"] = "paused"): StudioChangeRun => ({
  id, threadId, entryId: "support-tools", status, toolCallWaiting: false, attempt: 1, lastCheckpointId: "c1", updatedAt: AT
});
const thread = (id: string, runIds: readonly string[]): StudioThread => ({
  id, entryId: "support-tools", name: `Thread ${id}`, metadata: {}, status: "paused",
  runs: runIds.map((runId) => ({ id: runId, status: "paused", toolCallWaiting: false })), runCount: runIds.length,
  lastRunId: runIds.at(-1) ?? null, lastRunStatus: runIds.length === 0 ? null : "paused", createdAt: AT, updatedAt: AT
});
const project = (runs: readonly StudioChangeRun[], threads: readonly StudioThread[]): StudioProjectState => ({
  runs: Object.fromEntries(runs.map((item) => [item.id, item])), threads: Object.fromEntries(threads.map((item) => [item.id, item])),
  interrupts: {}
});
const change = (seq: number, body: Partial<StudioChangeBody>) => ({
  kind: STUDIO_CHANGE_DELTA, epoch: "epoch_1", seq, runs: [], removedRunIds: [], threads: [], removedThreadIds: [], interrupts: [],
  removedInterruptIds: [], ...body
} as const);
/** The page's own last read of a run: Paused, with Continue its action. */
const read = (runId: string): RunModel => ({
  runId, status: "paused", nodes: { input: "done", assist: "paused" }, checkpoints: [], view: undefined, replayed: true
});
const bar = (props: Partial<RunBarProps>) => renderToStaticMarkup(
  <RunBar title="Support tools" run={undefined} inputOpen={false} busy={false} reconnecting={false} problem={undefined}
    onOpenInput={() => undefined} onCancel={() => undefined} onContinue={() => undefined} onNewRun={() => undefined} {...props} />
);

describe("a run or thread deleted outside the page", () => {
  it("a change that deletes the thread (and its run) makes the store say both are deleted, and the run is shown as nothing", () => {
    let store = withFrame(EMPTY_PROJECT_STORE, studioChangeSnapshot(project([run("run_1", "thread_1")], [thread("thread_1", ["run_1"])]), "epoch_1", 0));
    expect(shownRun(read("run_1"), store.project.runs.run_1, store.pending, store.removedRuns.has("run_1"))?.status).toBe("paused");
    store = withFrame(store, change(1, { removedRunIds: ["run_1"], removedThreadIds: ["thread_1"] }));
    expect([store.removedRuns.has("run_1"), store.removedThreads.has("thread_1")]).toEqual([true, true]);
    // Before c5.1 the page fell back to its own last read here: Paused, with a Continue the server answers 404 to.
    expect(shownRun(read("run_1"), store.project.runs.run_1, store.pending, store.removedRuns.has("run_1"))).toBeUndefined();
  });

  it("a reconnect's snapshot that no longer lists a run and thread the store held says they were deleted; a later one keeps it", () => {
    let store = withFrame(EMPTY_PROJECT_STORE, studioChangeSnapshot(project([run("run_1", "thread_1"), run("run_2", "thread_2")],
      [thread("thread_1", ["run_1"]), thread("thread_2", ["run_2"])]), "epoch_1", 0));
    store = withFrame(store, studioChangeSnapshot(project([run("run_2", "thread_2")], [thread("thread_2", ["run_2"])]), "epoch_1", 5));
    expect([...store.removedRuns]).toEqual(["run_1"]);
    expect([...store.removedThreads]).toEqual(["thread_1"]);
    store = withFrame(store, studioChangeSnapshot(project([run("run_2", "thread_2")], [thread("thread_2", ["run_2"])]), "epoch_2", 0));
    expect([[...store.removedRuns], [...store.removedThreads]]).toEqual([["run_1"], ["thread_1"]]);
    expect(shownRun(read("run_1"), store.project.runs.run_1, store.pending, store.removedRuns.has("run_1"))).toBeUndefined();
  });

  it("a run the store has not heard of yet (one the page just started) is not deleted: the page's own read stands until it is", () => {
    let store = withFrame(EMPTY_PROJECT_STORE, studioChangeSnapshot(project([], []), "epoch_1", 0));
    store = withFrame(store, studioChangeSnapshot(project([], []), "epoch_1", 0));
    expect(store.removedRuns.size).toBe(0);
    expect(shownRun(read("run_new"), store.project.runs.run_new, store.pending, store.removedRuns.has("run_new"))?.status).toBe("paused");
    store = withFrame(store, change(1, { runs: [run("run_new", "thread_9", "running")] }));
    expect(store.removedRuns.size).toBe(0);
    expect(shownRun(read("run_new"), store.project.runs.run_new, store.pending, false)?.status).toBe("running");
  });

  it("a change that deletes nothing keeps the very same removed sets (no view reads anything new)", () => {
    const store = withFrame(withFrame(EMPTY_PROJECT_STORE, studioChangeSnapshot(project([run("run_1", "thread_1")], [thread("thread_1", ["run_1"])]), "e", 0)),
      change(1, { removedRunIds: ["run_1"], removedThreadIds: ["thread_1"] }));
    const next = withFrame(store, change(2, { runs: [run("run_2", "thread_2", "running")] }));
    expect([next.removedRuns === store.removedRuns, next.removedThreads === store.removedThreads]).toEqual([true, true]);
  });

  it("the run bar of a deleted run says so, with no status word, no run action but Run, no Reconnecting… and no failure", () => {
    const html = bar({ gone: "deleted" });
    expect(html).toContain('data-testid="run-gone"');
    expect(html).toContain("This run was deleted.");
    for (const absent of ['data-testid="run-status"', 'data-testid="run-loading"', "Continue", "Cancel", "Review", "New run", "Reconnecting", "run-problem"]) {
      expect(html, absent).not.toContain(absent);
    }
    expect(html).toMatch(/data-testid="run-action"[^>]*>Run</);
    expect(bar({ gone: "not-found" })).toContain("This run was not found.");
    // A run selected and not read yet still says only that it is loading.
    expect(bar({ loading: true })).toContain("Loading the run…");
  });
});

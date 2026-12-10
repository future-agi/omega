// Every surface of the page against the server, over generated run and wait sequences (seeded; the seed and step are in
// every failure). The page holds one store fed only by the project change stream (a snapshot, then each change the
// server would send); its own read of each run is as old as the last step the page made on that run, so every step
// made elsewhere (the API, another tab, a script) leaves it stale. After every step, for every run: the header (as it
// would show the run), the rail's row and the rule over the server's records say the same word; a run waiting for a
// person has a waiting step, a stopped or finished one none running; the header offers only an action that applies to
// the run as the server has it; each thread's mark is its deciding row's word; each status filter lists exactly the
// threads that say it; the count is above zero exactly while a row says Waiting for you; and a reconnect's snapshot
// changes nothing that shows.
import { describe, expect, it } from "vitest";
import {
  diffStudioProjectState, STUDIO_CHANGE_DELTA, studioChangeSnapshot, studioShownRunStatus, type StudioProjectState, type StudioRunStatus,
  type StudioThread, type StudioThreadRun
} from "@omega/studio-protocol/client";
// The status list is not in the browser-safe client (the page needs only the type); this test runs in Node.
import { STUDIO_THREAD_STATUSES } from "@omega/studio-protocol";
import { simulatedInterrupt, simulatedProjectState, simulatedToolWaits, studioThreadSequence } from "@omega/studio-protocol/testing";
import { EMPTY_PROJECT_STORE, toolWaitingRunIds, withFrame, type ProjectStore } from "../changes/project-store.js";
import type { RunModel } from "../run/run-model.js";
import { runActionFor } from "../run/RunBar.js";
import { shownRun } from "../run/shown-run.js";
import { runStatusLook, type NodeStatus } from "../run/status.js";
import { currentThreads, railThread, railThreads } from "./shown-thread.js";

const AT = "2026-10-14T10:00:00.000Z";
const NODE_OF: Readonly<Record<StudioRunStatus, NodeStatus>> = {
  running: "running", waiting: "waiting", paused: "paused", interrupted: "interrupted", succeeded: "done", failed: "failed", cancelled: "cancelled",
  queued: "not-run", refused: "cancelled"
};
/** What each action needs the run to be, as the server has it (cancel: executing, waiting or paused; continue: stopped). */
const APPLIES = {
  cancel: (status: StudioRunStatus) => ["running", "waiting", "paused"].includes(status),
  continue: (status: StudioRunStatus) => status === "paused" || status === "interrupted"
};

/** The page's own read of a run: its status then, with its asking step in that status. */
const readOf = (runId: string, status: StudioRunStatus): RunModel => ({
  runId, status, nodes: { assist: NODE_OF[status] }, checkpoints: [], view: undefined, replayed: true
});

function checkPage(store: ProjectStore, server: StudioProjectState, reads: ReadonlyMap<string, RunModel>, where: string): number {
  const waits = toolWaitingRunIds(store.pending);
  const listed = Object.values(server.threads);
  const rail = currentThreads(listed, store.project, store.removedThreads).map((thread) => railThread(thread, waits));
  let anyRowWaiting = false;
  for (const item of rail) {
    const at = `${where}, ${item.thread.id}: ${JSON.stringify(item.runs)} -> ${item.status}`;
    for (const row of item.runs) {
      const truth = server.runs[row.id]!;
      const word = studioShownRunStatus(truth.status, truth.toolCallWaiting);
      const header = shownRun(reads.get(row.id), store.project.runs[row.id], store.pending)!;
      expect(row.status, `${at}: run ${row.id}'s row says what the server's records say`).toBe(word);
      expect(header.status, `${at}: run ${row.id}'s header says what its row says (the page read it as ${reads.get(row.id)?.status})`).toBe(word);
      const nodes = Object.values(header.nodes);
      if (header.status === "waiting") expect(nodes, `${at}: the asking step waits`).toContain("waiting");
      if (["paused", "interrupted", "cancelled", "succeeded"].includes(header.status)) expect(nodes, `${at}: no step runs`).not.toContain("running");
      const action = runActionFor(header.status, { inputOpen: false, decisionOpen: false });
      if (action === "cancel") expect(APPLIES.cancel(truth.status), `${at}: Cancel applies`).toBe(true);
      if (action === "continue") expect(APPLIES.continue(truth.status), `${at}: Continue applies`).toBe(true);
      if (action === "review") expect(store.decisions.some((decision) => decision.runId === row.id), `${at}: Review has a decision`).toBe(true);
      anyRowWaiting ||= row.status === "waiting";
    }
    const deciding = item.runs.find((row) => row.id === item.decidingRunId);
    expect(item.look?.word, `${at}: the mark is its deciding row's word`).toBe(deciding === undefined ? undefined : runStatusLook(deciding.status).word);
    expect(item.runs.some((row) => row.status === "running") === (item.status === "busy"), `${at}: Running only while a row runs`).toBe(true);
  }
  expect(store.decisions.length > 0, `${where}: the count is above zero exactly while a row says Waiting for you`).toBe(anyRowWaiting);
  const filtered: string[] = [];
  for (const status of STUDIO_THREAD_STATUSES) {
    const kept = railThreads(currentThreads(listed, store.project, store.removedThreads), waits, status);
    expect(kept.every((item) => item.status === status), `${where}: the ${status} filter lists only threads that say it`).toBe(true);
    filtered.push(...kept.map((item) => item.thread.id));
  }
  expect(filtered.sort(), `${where}: the filters split the list`).toEqual(listed.map((thread) => thread.id).sort());
  return rail.length;
}

describe("every surface says what the server says (generated sequences, changes made here and elsewhere)", () => {
  it("over 300 sequences the page's store follows the change stream, and its stale reads of runs changed elsewhere never show", () => {
    let judged = 0;
    let stale = 0;
    for (let seed = 1; seed <= 300; seed += 1) {
      const steps = studioThreadSequence(seed, { steps: 30 });
      let server = simulatedProjectState(steps[0]!, 0);
      let store = withFrame(EMPTY_PROJECT_STORE, studioChangeSnapshot(server, "epoch_1", 0));
      const reads = new Map<string, RunModel>();
      for (const [index, snapshot] of steps.entries()) {
        if (index === 0) continue;
        const next = simulatedProjectState(snapshot, index);
        const settled = (id: string) => {
          const before = server.interrupts[id];
          return before === undefined ? undefined : simulatedInterrupt(before, "withdrawn");
        };
        const body = diffStudioProjectState(server, next, settled);
        server = next;
        if (body !== undefined) store = withFrame(store, { kind: STUDIO_CHANGE_DELTA, epoch: "epoch_1", seq: index, ...body });
        // The page reads a run when it first lists it, and again only after a step it made on that run itself.
        for (const run of Object.values(server.runs)) {
          const madeHere = snapshot.by === "page" && (snapshot.runId === run.id || snapshot.runId === null);
          if (!reads.has(run.id) || madeHere) reads.set(run.id, readOf(run.id, run.status));
          if (reads.get(run.id)!.status !== run.status) stale += 1;
        }
        const where = `seed ${seed}, after "${snapshot.step}"`;
        judged += checkPage(store, server, reads, where);
        if (index % 9 === 0) {
          store = withFrame(store, studioChangeSnapshot(server, "epoch_2", index));
          judged += checkPage(store, server, reads, `${where}, after a reconnect`);
        }
      }
    }
    expect(judged).toBeGreaterThan(20_000);
    expect(stale, "runs the page read before a change made elsewhere").toBeGreaterThan(5_000);
  }, 60_000); // About 3 s on an idle machine; generous for a loaded one.

  it("a native interrupt labels the thread Interrupted while its run row remains Waiting for you", () => {
    const thread: StudioThread = {
      id: "native", entryId: "graph", name: "Native", metadata: {}, status: "interrupted",
      runs: [{ id: "run", status: "waiting", toolCallWaiting: false, nativeInterrupt: true }],
      runCount: 1, lastRunId: "run", lastRunStatus: "waiting", createdAt: AT, updatedAt: AT
    };
    const shown = railThread(thread, new Set());
    expect(shown).toMatchObject({ status: "interrupted", look: { word: "Interrupted" }, runs: [{ status: "waiting" }] });
    expect(railThreads([thread], new Set(), "interrupted")).toEqual([shown]);
  });

  it("a run continued elsewhere into a tool wait: the page read it Interrupted, the header and its row say Waiting for you and offer Review", () => {
    const interrupted = readOf("run_1", "interrupted");
    const tool = simulatedInterrupt({ id: "interrupt_1", runId: "run_1", kind: "tool" }, "pending");
    const stored = { id: "run_1", threadId: "thread_1", entryId: "support-tools", status: "running" as const, toolCallWaiting: true, attempt: 2,
      lastCheckpointId: "checkpoint_2", updatedAt: AT };
    const header = shownRun(interrupted, stored, [tool])!;
    expect(header).toMatchObject({ status: "waiting", nodes: { assist: "waiting" } });
    expect(runActionFor(header.status, { inputOpen: false, decisionOpen: false })).toBe("review");
    expect(shownRun(readOf("run_1", "paused"), { ...stored, toolCallWaiting: false }, [])).toMatchObject({ status: "running", nodes: { assist: "running" } });
    expect(shownRun(readOf("run_1", "running"), { ...stored, status: "paused", toolCallWaiting: false }, []))
      .toMatchObject({ status: "paused", nodes: { assist: "paused" } });
    // Continued here and finished before the page read it again: no node is left Paused under a Done header.
    expect(shownRun({ ...readOf("run_1", "paused"), nodes: { fast: "done", final: "paused" } }, { ...stored, status: "succeeded", toolCallWaiting: false }, []))
      .toMatchObject({ status: "succeeded", nodes: { fast: "done", final: "done" } });
    expect(shownRun({ ...readOf("run_1", "waiting"), nodes: { review: "waiting" } }, { ...stored, status: "cancelled", toolCallWaiting: false }, []))
      .toMatchObject({ status: "cancelled", nodes: { review: "cancelled" } });
    // Before the store has heard of a run the page just started, the page's own `starting` shows.
    expect(shownRun({ ...readOf("run_2", "running"), status: "starting", nodes: {} }, undefined, [])?.status).toBe("starting");
  });

  it("a thread a change said was deleted is not listed; one it changed shows as it says, before the list is read again", () => {
    const runs: StudioThreadRun[] = [{ id: "run_1", status: "running", toolCallWaiting: false }];
    const thread: StudioThread = {
      id: "thread_1", entryId: "support-tools", name: "Thread 1", metadata: {}, status: "busy", runs, runCount: 1, lastRunId: "run_1",
      lastRunStatus: "running", createdAt: AT, updatedAt: AT
    };
    const changed: StudioThread = { ...thread, status: "waiting", runs: [{ ...runs[0]!, toolCallWaiting: true }] };
    const project: StudioProjectState = { runs: {}, threads: { thread_1: changed }, interrupts: {} };
    expect(currentThreads([thread], project, new Set())).toEqual([changed]);
    expect(currentThreads([thread], project, new Set(["thread_1"]))).toEqual([]);
    // A thread made a moment ago that the stream has not told of yet is shown as listed.
    expect(currentThreads([thread], { ...project, threads: {} }, new Set())).toEqual([thread]);
    expect(railThread(changed, new Set(["run_1"]))).toMatchObject({ status: "waiting", look: { word: "Waiting for you" } });
  });

  it("a listed thread the stream has not told of yet is shown with the waits the header reads, not the list's own", () => {
    // The list was read a moment after the stream's last change: it says run_1's tool call waits; the store does not yet.
    const listed: StudioThread = {
      id: "thread_9", entryId: "support-tools", name: "Thread 9", metadata: {}, status: "waiting",
      runs: [{ id: "run_1", status: "running", toolCallWaiting: true }], runCount: 1, lastRunId: "run_1", lastRunStatus: "running", createdAt: AT, updatedAt: AT
    };
    const store = withFrame(EMPTY_PROJECT_STORE, studioChangeSnapshot({ runs: {}, threads: {}, interrupts: {} }, "epoch_1", 0));
    const [shown] = currentThreads([listed], store.project, store.removedThreads);
    const row = railThread(shown!, toolWaitingRunIds(store.pending)).runs[0]!;
    const header = shownRun(readOf("run_1", "running"), store.project.runs.run_1, store.pending)!;
    expect([row.status, header.status]).toEqual(["running", "running"]);
  });

  it("a listed thread keeps its extracted values when the change stream has a newer copy", () => {
    const t: StudioThread = { id: "thread_1", entryId: "support", name: "Thread 1", metadata: {}, status: "idle", runs: [], runCount: 0, lastRunId: null, lastRunStatus: null, createdAt: AT, updatedAt: AT };
    const store = withFrame(EMPTY_PROJECT_STORE, studioChangeSnapshot({ runs: {}, threads: { [t.id]: { ...t, name: "Renamed" } }, interrupts: {} }, "epoch_1", 0));
    expect(currentThreads([{ ...t, extracted: { shown: "billing" } }], store.project, store.removedThreads))
      .toEqual([{ ...t, name: "Renamed", extracted: { shown: "billing" } }]);
    const plain = currentThreads([t], store.project, store.removedThreads);
    expect(plain[0]!.name).toBe("Renamed");
    expect(Object.hasOwn(plain[0]!, "extracted")).toBe(false);
  });
});

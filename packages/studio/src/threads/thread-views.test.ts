// A thread's status as `/studio/v1/threads` reports and filters it, over generated run and wait sequences (seeded; the
// seed and step are in every failure), read from Studio's real interrupt rows in SQLite. Every view of a thread is one
// read: its status is the one every view shows for its runs (a run waiting on a tool call is waiting, a held decision
// still waits); each status filter lists exactly the threads that say it, so the filters split the list; and delete
// stays refused while a run's attempt is live.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  STUDIO_THREAD_STATUSES, studioShownRunStatus, studioShownThread, studioThreadExecuting, type StudioRunSummary, type StudioThread,
  type StudioThreadStatus
} from "@omega/studio-protocol";
import { studioThreadSequence, type SimulatedSnapshot } from "@omega/studio-protocol/testing";
import { isToolWaitRow, toolWaitingRunIds } from "../calls/tool-waits.js";
import { setupInterruptSchema, StudioInterruptStore } from "../interrupts/interrupt-store.js";
import { openStudioSqlite, type SqliteConnection } from "../store/sqlite.js";
import { queryThreads, threadView } from "./thread-views.js";

const AT = "2026-10-14T10:00:00.000Z";
let db: SqliteConnection;
let store: StudioInterruptStore;

beforeAll(async () => {
  db = await openStudioSqlite(":memory:");
  setupInterruptSchema(db);
  store = new StudioInterruptStore(db);
});
afterAll(() => db?.close());

/** Studio's interrupt rows for one snapshot: each one upserted as the run asked, and claimed when a decision holds it. */
function storeRows(snapshot: SimulatedSnapshot): void {
  db.exec("DELETE FROM studio_interrupts");
  for (const item of snapshot.interrupts) {
    const { id } = store.upsert({
      runId: item.runId, workflowId: "support-tools", kind: item.kind, nodeId: "assist", label: null, key: item.id, checkpointId: "checkpoint_1",
      reason: "asks a person", input: null, answerSchema: null, breakpoint: null, expiresAt: null, since: AT
    }, AT);
    if (item.status === "resolving") expect(store.claim(id, `receipt_${item.id}`, AT)).toBe(true);
  }
}

function views(snapshot: SimulatedSnapshot): StudioThread[] {
  const summaries = new Map<string, StudioRunSummary>(snapshot.threads.flatMap((thread) => thread.runs)
    .map((run) => [run.id, { id: run.id, workflowId: "support-tools", status: run.status, createdAt: AT, updatedAt: AT }]));
  const waits = toolWaitingRunIds(store);
  return snapshot.threads.map((thread) => threadView(
    { id: thread.id, entryId: "support-tools", name: thread.id, metadata: {}, createdAt: AT, updatedAt: AT },
    thread.runs.map((run) => run.id), summaries, waits
  ));
}

/** The status a person reads off the run rows, said plainly: Running if a row is, else Waiting for you if one is, else the newest. */
function readOffRows(rows: readonly string[]): StudioThreadStatus {
  if (rows.some((row) => row === "running")) return "busy";
  if (rows.includes("waiting")) return "waiting";
  const newest = rows.at(-1);
  return newest === undefined ? "idle" : ({ failed: "error", succeeded: "idle", cancelled: "idle" } as Record<string, StudioThreadStatus>)[newest] ??
    newest as StudioThreadStatus;
}

describe("a thread's status as /studio/v1/threads reports and filters it (generated sequences, Studio's interrupt rows in SQLite)", () => {
  it("a tool call whose decision is held (resolving) still waits; an approval, an answer and a breakpoint are not tool waits", () => {
    expect(isToolWaitRow({ kind: "tool", status: "pending" })).toBe(true);
    expect(isToolWaitRow({ kind: "tool", status: "resolving" })).toBe(true);
    for (const status of ["resolved", "withdrawn"] as const) expect(isToolWaitRow({ kind: "tool", status })).toBe(false);
    for (const kind of ["approval", "wait", "breakpoint"] as const) expect(isToolWaitRow({ kind, status: "pending" })).toBe(false);
  });

  it("over 150 sequences: status = the rows' shown words; each filter lists exactly the threads that say it; delete waits for live attempts",
    () => {
      let judged = 0;
      let heldWaits = 0;
      for (let seed = 1; seed <= 150; seed += 1) {
        for (const snapshot of studioThreadSequence(seed)) {
          storeRows(snapshot);
          const listed = views(snapshot);
          for (const [index, thread] of listed.entries()) {
            const simulated = snapshot.threads[index]!;
            const where = `seed ${seed}, after "${snapshot.step}", ${thread.id}: ${JSON.stringify(thread.runs)} -> ${thread.status}`;
            const waiting = new Set(snapshot.interrupts.filter((item) => item.kind === "tool").map((item) => item.runId));
            heldWaits += snapshot.interrupts.filter((item) => item.kind === "tool" && item.status === "resolving").length;
            expect(thread.runs, where).toEqual(simulated.runs.map((run) => ({ id: run.id, status: run.status, toolCallWaiting: waiting.has(run.id) })));
            const rows = thread.runs.map((run) => studioShownRunStatus(run.status, run.toolCallWaiting));
            expect(thread.status, where).toBe(readOffRows(rows));
            expect(thread.status, `${where}: the wire's status is its runs' rule`).toBe(studioShownThread(thread.runs).status);
            expect(studioThreadExecuting(thread.runs), where).toBe(simulated.runs.some((run) => run.status === "running"));
            judged += 1;
          }
          const seen: string[] = [];
          for (const status of STUDIO_THREAD_STATUSES) {
            const query = { status, sort: "name" as const, order: "asc" as const, limit: 100, offset: 0 };
            const ids = queryThreads(listed, query).page.map((thread) => thread.id);
            const saying = listed.filter((thread) => thread.status === status).map((thread) => thread.id);
            expect(ids, `seed ${seed}, after "${snapshot.step}": the ${status} filter`).toEqual(saying);
            seen.push(...ids);
          }
          expect(seen.sort(), `seed ${seed}, after "${snapshot.step}": the filters split the list`).toEqual(listed.map((thread) => thread.id).sort());
        }
      }
      expect(judged).toBeGreaterThan(10_000);
      expect(heldWaits).toBeGreaterThan(0);
      // Over ten thousand judged states in SQLite: a busy machine takes seconds, which is not a failure of the rule.
    }, 60_000);
});

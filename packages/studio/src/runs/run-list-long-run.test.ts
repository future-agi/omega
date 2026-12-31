// A list of runs costs what the list shows, not what its runs hold: a run of many rounds holds each of its checkpoints with
// every step before it, and a list, a filter, a next page or the stats must not read that. The rows say what they said when
// every record was read whole. On the dev store's own SQLite file; the Postgres store: run-list-long-run.postgres.test.ts.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  studioAuthorization,
  type JsonObject,
  type StudioRunListPage,
  type StudioRunView,
} from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LISTED_RUNS, writeListedRun } from "../../fixtures/run-list.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { listStudioRuns } from "./run-view.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function open() {
  const root = await mkdtemp(path.join(tmpdir(), "omega-studio-run-list-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  cleanups.push(() => store.close());
  const serve = async () => {
    const server = await startStudioServer({
      project: { name: "run-list", root, source: "manifest", secretValues: [], entries: [] },
      devStore: store,
    });
    cleanups.push(() => server.close());
    return async <T>(route: string): Promise<T> => {
      const response = await fetch(`${server.url}/studio/v1${route}`, {
        headers: { authorization: studioAuthorization(server.token) },
      });
      expect(response.status, route).toBe(200);
      return (await response.json()) as T;
    };
  };
  return { store, serve };
}

describe("the list of runs beside a run of 500 rounds", () => {
  it("reads no run whole for a page, a filter, the next page or the stats, and answers in under half a second", async () => {
    const { store, serve } = await open();
    await writeListedRun(store.runs, store.runStore, {
      id: "long",
      minute: 30,
      core: "failed",
      index: "failed",
      rounds: 500,
    });
    for (const run of LISTED_RUNS) await writeListedRun(store.runs, store.runStore, run);
    const get = await serve();
    const whole = [vi.spyOn(store.runs, "list"), vi.spyOn(store.runStore.index, "list")];
    const one = vi.spyOn(store.runs, "get"),
      events = vi.spyOn(store.runStore.events, "list");
    const first = await get<StudioRunListPage>("/runs?limit=5");
    expect(first).toMatchObject({ total: LISTED_RUNS.length + 1, nextOffset: 5 });
    expect(first.runs[0]).toMatchObject({
      id: "long",
      status: "failed",
      lastCheckpointId: "cp-499",
      runRecord: {
        title: "Go through the list",
        steps: { total: 500, finished: 250, failed: 250 },
      },
    });
    expect(
      (await get<StudioRunListPage>("/runs?limit=5&status=failed")).runs.map((run) => run.id),
    ).toEqual(["long", "failed"]);
    expect((await get<StudioRunListPage>("/runs?limit=5&offset=5")).runs).toHaveLength(5);
    await get("/runs/stats");
    // Not the first page either: a row's record is taken from the run without its checkpoints.
    expect(one.mock.calls.filter(([id]) => id === "long")).toEqual([]);
    for (const read of whole) expect(read).not.toHaveBeenCalled();
    // Of the event log only the kinds a record is derived from: none of the 500 checkpoints.
    for (const [id, , kinds] of events.mock.calls) expect(kinds, `events of ${id}`).toBeDefined();
    for (const { value } of events.mock.results)
      for (const { event } of (await value) as Array<{ event: { kind: string } }>)
        expect(event.kind).not.toBe("workflow.checkpointed");
    const times: number[] = [];
    for (let round = 0; round < 5; round += 1) {
      const from = performance.now();
      await get("/runs?limit=50");
      times.push(performance.now() - from);
    }
    expect(Math.min(...times)).toBeLessThan(500);
  }, 60_000);

  it("lists what it lists when every record is read whole, and each row's record is the one its run shows", async () => {
    const { store, serve } = await open();
    for (const run of LISTED_RUNS) await writeListedRun(store.runs, store.runStore, run);
    const observe = async (light: boolean) => {
      const seen: unknown[] = [],
        pending: Promise<unknown>[] = [];
      const listed = await listStudioRuns(
        {
          runs: store.runs,
          index: store.runStore.index,
          ...(light ? { coreRuns: store.coreRuns! } : {}),
        },
        (summary, workflow, lastCheckpoint, traceId) => {
          pending.push(
            lastCheckpoint().then((checkpoint) => {
              seen.push([summary.id, workflow, checkpoint, traceId]);
            }),
          );
        },
      );
      await Promise.all(pending);
      return { listed, seen: seen.map((row) => JSON.stringify(row)).sort() };
    };
    const light = await observe(true);
    expect(light).toEqual(await observe(false));
    expect(
      Object.fromEntries(
        light.listed.map((run) => [run.id, `${run.status} ${run.lastCheckpointId}`]),
      ),
    ).toEqual({
      done: "succeeded cp-1",
      failed: "failed cp-2",
      waiting: "waiting cp-1",
      paused: "paused cp-1",
      cancelled: "cancelled cp-1",
      "settled-past": "succeeded cp-3",
      "ahead-of-core": "interrupted cp-4",
      "resumed-here": "interrupted cp-1",
      "core-only": "succeeded cp-1",
      "core-only-paused": "paused cp-1",
      "index-only": "interrupted cp-1",
      disagree: "succeeded cp-1",
      "same-minute-a": "succeeded cp-1",
      "same-minute-b": "refused cp-1",
    });
    const get = await serve();
    for (let round = 0; round < 2; round += 1) {
      for (const row of (await get<StudioRunListPage>("/runs")).runs)
        expect(row.runRecord, row.id).toEqual(
          (await get<StudioRunView>(`/runs/${row.id}`)).runRecord,
        );
    }
  }, 60_000);

  it("keeps the record of a row whose run's result is nested deeper than SQLite's JSON functions read", async () => {
    const { store, serve } = await open(),
      get = await serve();
    let output: JsonObject = { text: "ready" };
    for (let level = 0; level < 1_100; level += 1) output = { in: output };
    await writeListedRun(store.runs, store.runStore, {
      id: "deep",
      minute: 1,
      core: "succeeded",
      index: "succeeded",
      output,
    });
    const [row] = (await get<StudioRunListPage>("/runs")).runs;
    expect(row?.runRecord).toMatchObject({ title: "Go through the list", steps: { total: 2 } });
    expect(row?.runRecord).toEqual((await get<StudioRunView>("/runs/deep")).runRecord);
  });

  it("shows a record another tool saved since, and forgets one that was deleted", async () => {
    const { store, serve } = await open();
    await writeListedRun(store.runs, store.runStore, {
      id: "moved",
      minute: 1,
      core: "waiting",
      index: "waiting",
    });
    await writeListedRun(store.runs, store.runStore, { id: "alone", minute: 2, core: "waiting" });
    const get = await serve(),
      page = async () =>
        (await get<StudioRunListPage>("/runs")).runs.map(
          (run) => `${run.id} ${run.status} ${run.lastCheckpointId} ${run.runRecord?.status}`,
        );
    expect(await page()).toEqual([
      "alone waiting cp-1 waiting_approval",
      "moved waiting cp-1 waiting_approval",
    ]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    for (const id of ["moved", "alone"])
      await writeListedRun(store.runs, store.runStore, {
        id,
        minute: 1,
        core: "succeeded",
        rounds: 4,
      });
    expect((await page()).sort()).toEqual([
      "alone succeeded cp-3 done",
      "moved succeeded cp-3 done",
    ]);
    store.deleteRuns(["alone"]);
    expect(await page()).toEqual(["moved succeeded cp-3 done"]);
  });
});

// The list of runs on a run store URL (run-list-long-run.test.ts says what it is about): no record crosses the network whole
// for a list, and the rows say what they say when every record is read. Runs only when OMEGA_TEST_POSTGRES_URL names a database.
import {
  studioAuthorization,
  type StudioRunListPage,
  type StudioRunView,
} from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LISTED_RUNS, writeListedRun } from "../../fixtures/run-list.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { openStudioRunStoreUrl } from "./run-store-url.js";
import { listStudioRuns } from "./run-view.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;

describe.skipIf(url === undefined || url === "")(
  "the list of runs on a run store URL (OMEGA_TEST_POSTGRES_URL)",
  () => {
    const cleanups: Array<() => unknown> = [];
    afterEach(async () => {
      vi.restoreAllMocks();
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    });

    async function open(label: string) {
      const schema = `omega_run_list_${label}_${String(process.pid)}`;
      cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
      const external = await openStudioRunStoreUrl(url!, { schema });
      const store = await StudioDevStore.open({
        location: ":memory:",
        runs: external.runs,
        runStore: { ...external.store, close: () => external.close() },
      });
      cleanups.push(() => store.close());
      const serve = async () => {
        const server = await startStudioServer({
          project: {
            name: "run-list",
            root: process.cwd(),
            source: "manifest",
            secretValues: [],
            entries: [],
          },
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

    it("reads no run whole beside a run of 500 rounds, and answers in under half a second", async () => {
      // The server first: it stamps the runs written after it, as a run it executes is.
      const { store, serve } = await open("long"),
        get = await serve();
      await writeListedRun(store.runs, store.runStore, {
        id: "long",
        minute: 30,
        core: "failed",
        index: "failed",
        rounds: 500,
      });
      for (const run of LISTED_RUNS) await writeListedRun(store.runs, store.runStore, run);
      const whole = [vi.spyOn(store.runs, "list"), vi.spyOn(store.runStore.index, "list")],
        one = vi.spyOn(store.runs, "get"),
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
      await get("/runs/stats");
      for (const read of whole) expect(read).not.toHaveBeenCalled();
      expect(one.mock.calls.filter(([id]) => id === "long")).toEqual([]);
      for (const [id, , kinds] of events.mock.calls) expect(kinds, `events of ${id}`).toBeDefined();
      const times: number[] = [];
      for (let round = 0; round < 5; round += 1) {
        const from = performance.now();
        await get("/runs?limit=50");
        times.push(performance.now() - from);
      }
      expect(Math.min(...times)).toBeLessThan(500);
    }, 120_000);

    it("lists what it lists when every record is read whole, and each row's record is the one its run shows", async () => {
      const { store, serve } = await open("same"),
        get = await serve();
      for (const run of LISTED_RUNS) await writeListedRun(store.runs, store.runStore, run);
      const observe = async (light: boolean) => {
        const seen: string[] = [],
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
                seen.push(`${summary.id} ${workflow.id} ${checkpoint?.id} ${traceId}`);
              }),
            );
          },
        );
        await Promise.all(pending);
        return { listed, seen: seen.sort() };
      };
      expect(store.coreRuns).toBeDefined();
      const light = await observe(true);
      expect(light.listed).toHaveLength(LISTED_RUNS.length);
      expect(light).toEqual(await observe(false));
      expect(light.listed.filter((run) => run.status === "paused").map((run) => run.id)).toEqual([
        "core-only-paused",
        "paused",
      ]);
      for (let round = 0; round < 2; round += 1) {
        for (const row of (await get<StudioRunListPage>("/runs")).runs)
          expect(row.runRecord, row.id).toEqual(
            (await get<StudioRunView>(`/runs/${row.id}`)).runRecord,
          );
      }
    }, 120_000);

    it("shows a record saved again since", async () => {
      const { store, serve } = await open("moved");
      await writeListedRun(store.runs, store.runStore, { id: "alone", minute: 2, core: "waiting" });
      const get = await serve(),
        page = async () =>
          (await get<StudioRunListPage>("/runs")).runs.map(
            (run) => `${run.id} ${run.status} ${run.lastCheckpointId}`,
          );
      expect(await page()).toEqual(["alone waiting cp-1"]);
      await writeListedRun(store.runs, store.runStore, {
        id: "alone",
        minute: 2,
        core: "succeeded",
        rounds: 4,
      });
      expect(await page()).toEqual(["alone succeeded cp-3"]);
    }, 60_000);
  },
);

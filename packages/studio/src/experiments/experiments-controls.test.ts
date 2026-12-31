// Experiment controls over the real HTTP routes on the fixture's `router` (scripted function model, about 1.5 s a
// run): rows run in a bounded pool (concurrency), each row runs several times (repetitions) with its scores grouped per
// row and a mean, and a split filters the rows. Compare still works on experiments with repetitions.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioClient, StudioClientError, studioExperimentTagOf, type StudioExperiment } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const TOKEN = "studio_experiment_controls_test_token_00000";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-exp-controls-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store, token: TOKEN });
  cleanups.push(() => store.close(), () => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token: TOKEN }), store };
}
type Loose = StudioExperiment & {
  concurrency?: number; repetitions?: number; split?: string; passMark?: number;
  results: Array<StudioExperiment["results"][number] & { repetition?: number }>;
  rows?: Array<{ rowId: string; index: number; scores: Array<number | null>; mean: number | null }>;
};
const start = (api: StudioClient, body: Record<string, unknown>) => api.send<Loose>("POST", "/studio/v1/experiments", body);
const STATUS = { kind: "workflow.status", params: { status: "succeeded" } };

/** Reads until the experiment ends, keeping the most results seen running at once. */
async function settle(api: StudioClient, id: string): Promise<{ experiment: Loose; peak: number }> {
  let peak = 0;
  for (const deadline = Date.now() + 90_000; Date.now() < deadline;) {
    const experiment = await api.send<Loose>("GET", `/studio/v1/experiments/${id}`);
    peak = Math.max(peak, experiment.results.filter((result) => result.status === "running").length);
    if (experiment.status !== "running") return { experiment, peak };
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`experiment ${id} did not end`);
}
async function rowsOf(api: StudioClient, name: string, rows: Array<{ input: unknown; split?: string }>): Promise<void> {
  for (const row of rows) await api.send("POST", `/studio/v1/datasets/${name}/rows`, row);
}
const question = (text: string) => ({ question: text });

describe("Experiment controls", () => {
  it("rows run one after another by default; concurrency 3 runs several at once, and every row still has its own scored run", async () => {
    const { api } = await serve();
    await rowsOf(api, "pool", [1, 2, 3, 4].map((index) => ({ input: question(`row ${index}`) })));
    const serial = await settle(api, (await start(api, { dataset: "pool", entry: "router", preset: null, evaluators: [STATUS] })).id);
    expect(serial.peak).toBe(1);
    const started = await start(api, { dataset: "pool", entry: "router", preset: null, evaluators: [STATUS], concurrency: 3 });
    expect(started).toMatchObject({ concurrency: 3, total: 4 });
    const { experiment, peak } = await settle(api, started.id);
    expect(peak).toBeGreaterThanOrEqual(2);
    expect(peak).toBeLessThanOrEqual(3);
    expect(experiment).toMatchObject({ status: "completed", done: 4, scored: 4, passed: 4, score: 1 });
    expect(new Set(experiment.results.map((result) => result.runId)).size).toBe(4);
    expect(experiment.results.map((result) => result.index)).toEqual([0, 1, 2, 3]);
    expect((await api.experiments()).experiments.find((item) => item.id === started.id)).toMatchObject({ concurrency: 3 });
  }, 120_000);

  it("repetitions run each row that many times: results carry their repetition, are grouped per row with per-repetition scores and a mean", async () => {
    const { api, store } = await serve();
    await rowsOf(api, "reps", [{ input: question("a") }, { input: question("b") }]);
    const started = await start(api, { dataset: "reps", entry: "router", preset: null, evaluators: [STATUS], repetitions: 3, concurrency: 4 });
    expect(started).toMatchObject({ repetitions: 3, total: 6 });
    const { experiment } = await settle(api, started.id);
    expect(experiment).toMatchObject({ status: "completed", total: 6, done: 6, scored: 6, passed: 6, score: 1 });
    const rows = (await api.dataset("reps")).rows;
    expect(experiment.results.map((result) => [result.rowId, result.repetition])).toEqual([
      [rows[0]!.id, 1], [rows[0]!.id, 2], [rows[0]!.id, 3], [rows[1]!.id, 1], [rows[1]!.id, 2], [rows[1]!.id, 3]
    ]);
    expect(new Set(experiment.results.map((result) => result.runId)).size).toBe(6);
    // Every repetition is its own stored run, tagged with its row and its repetition.
    for (const result of experiment.results) {
      const record = await store.runs.get(result.runId!);
      expect(studioExperimentTagOf(record!.input.metadata)).toMatchObject({ id: started.id, rowId: result.rowId, index: result.index, repetition: result.repetition });
    }
    expect(new Set((await Promise.all(experiment.results.map((result) => store.runs.get(result.runId!)))).map((record) => record!.input.sessionId)).size).toBe(6);
    expect(experiment.rows).toEqual([
      { rowId: rows[0]!.id, index: 0, scores: [1, 1, 1], mean: 1, passed: 3 },
      { rowId: rows[1]!.id, index: 1, scores: [1, 1, 1], mean: 1, passed: 3 }
    ]);
  }, 120_000);

  it("a single run keeps its shape: repetition 1, one group per row", async () => {
    const { api } = await serve();
    await rowsOf(api, "plain", [{ input: question("a") }]);
    const { experiment } = await settle(api, (await start(api, { dataset: "plain", entry: "router", preset: null, evaluators: [STATUS] })).id);
    expect(experiment.results[0]!.repetition).toBe(1);
    expect(experiment.rows).toEqual([{ rowId: experiment.results[0]!.rowId, index: 0, scores: [1], mean: 1, passed: 1 }]);
  }, 60_000);

  it("a split runs only the rows of that split; a split with no rows is a 422 at $.split before anything runs", async () => {
    const { api } = await serve();
    await rowsOf(api, "parts", [{ input: question("t1"), split: "test" }, { input: question("tr"), split: "train" }, { input: question("none") }, { input: question("t2"), split: "test" }]);
    const rows = (await api.dataset("parts")).rows;
    const started = await start(api, { dataset: "parts", entry: "router", preset: null, evaluators: [STATUS], split: "test" });
    expect(started).toMatchObject({ split: "test", total: 2 });
    const { experiment } = await settle(api, started.id);
    expect(experiment.results.map((result) => result.rowId)).toEqual([rows[0]!.id, rows[3]!.id]);
    expect(experiment).toMatchObject({ status: "completed", done: 2 });
    const none = await start(api, { dataset: "parts", entry: "router", split: "nope" }).then(() => undefined, (error: unknown) => error as StudioClientError);
    expect(none).toMatchObject({ status: 422, code: "invalid_experiment", details: { path: "$.split" } });
    expect((await api.experiments()).experiments).toHaveLength(1);
  }, 60_000);

  it("refuses more runs than one experiment keeps (rows times repetitions) with the path, before anything runs", async () => {
    const { api } = await serve();
    const body = Array.from({ length: 250 }, (_, index) => JSON.stringify({ input: index })).join("\n");
    const response = await fetch(`${(api as unknown as { base: string }).base}/studio/v1/datasets/big/rows:bulk`, {
      method: "POST", body, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/x-ndjson" }
    });
    expect(response.status).toBe(201);
    const refused = await start(api, { dataset: "big", entry: "router", repetitions: 10 }).then(() => undefined, (error: unknown) => error as StudioClientError);
    expect(refused).toMatchObject({ status: 422, code: "invalid_experiment", details: { path: "$.repetitions" } });
    expect((await api.experiments()).experiments).toEqual([]);
  });

  it("experiment compare still works when both experiments ran repetitions: every row is paired once, on its mean", async () => {
    const { api } = await serve();
    await rowsOf(api, "cmp", [{ input: question("a") }, { input: question("b") }]);
    const body = { dataset: "cmp", entry: "router", preset: null, evaluators: [STATUS], repetitions: 2, concurrency: 4 };
    const baseline = await settle(api, (await start(api, body)).id);
    const candidate = await settle(api, (await start(api, body)).id);
    const comparison = await api.send<{ rows: Array<{ rowId: string; baseline: { score: number } | null; candidate: { score: number } | null }> }>(
      "GET", `/studio/v1/experiments/${candidate.experiment.id}/compare?baseline=${baseline.experiment.id}`
    );
    expect(comparison.rows).toHaveLength(2);
    expect(comparison.rows.map((row) => [row.baseline?.score, row.candidate?.score])).toEqual([[1, 1], [1, 1]]);
  }, 120_000);

  it("a test passes with the part of its checks that the pass mark asks for, but never without a required one", async () => {
    const { api } = await serve();
    await rowsOf(api, "marks", [{ input: question("a") }]);
    const mentions = (text: string, more: object = {}) => ({ id: text, kind: "output.contains", params: { text }, ...more });
    const never = "a word no answer has", nor = "nor this one";
    const passed = async (evaluators: object[], more: object = {}) => {
      const { experiment } = await settle(api, (await start(api, { dataset: "marks", entry: "router", preset: null, evaluators, ...more })).id);
      return { passed: experiment.results[0]!.passed, score: experiment.results[0]!.score, passMark: experiment.passMark, count: experiment.passed };
    };
    const two = [STATUS, { kind: "workflow.no_failed_steps" }];
    expect(await passed([...two, mentions(never)])).toEqual({ passed: false, score: 2 / 3, passMark: undefined, count: 0 });
    expect(await passed([...two, mentions(never)], { passMark: 2 / 3 })).toEqual({ passed: true, score: 2 / 3, passMark: 2 / 3, count: 1 });
    expect(await passed([STATUS, mentions(never), mentions(nor)], { passMark: 2 / 3 })).toMatchObject({ passed: false });
    expect(await passed([...two, mentions(never, { required: true })], { passMark: 2 / 3 })).toMatchObject({ passed: false, score: 2 / 3 });
  }, 60_000);
});

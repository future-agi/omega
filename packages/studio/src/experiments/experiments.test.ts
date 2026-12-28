// Local experiments (dataset × preset) over the real HTTP routes, in one process, on the Studio fixture
// project's `router`: every row a real Studio run through the module's own app.runWorkflow, stored in
// Studio's SQLite dev store, scored by core's workflow eval judges. The only fake is the model: `route` uses
// a function model (scripted, deterministic) that answers {"route":"fast"} after 1.5 s.
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkflowEvalSuiteResult } from "@omega/core";
import {
  StudioClient, StudioClientError, studioExperimentTagOf, studioPresetRunOf, type StudioExperiment, type StudioExperimentEvaluator
} from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioLocalFolder } from "../datasets/files.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const TOKEN = "studio_experiments_test_token_0000000000000";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve(): Promise<{ api: StudioClient; store: StudioDevStore; dir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-experiments-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store, token: TOKEN });
  cleanups.push(() => store.close(), () => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token: TOKEN }), store, dir };
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(StudioClientError);
  return error as StudioClientError;
}

/** Reads the experiment until it ends, keeping every `done` count seen while it ran. */
async function settle(api: StudioClient, id: string): Promise<{ experiment: StudioExperiment; seen: number[] }> {
  const seen: number[] = [];
  for (const deadline = Date.now() + 60_000; Date.now() < deadline;) {
    const experiment = await api.experiment(id);
    if (experiment.status !== "running") return { experiment, seen };
    seen.push(experiment.done);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`experiment ${id} did not end`);
}

/** Reads the experiment until `ready` holds (it may still be running). */
async function until(api: StudioClient, id: string, ready: (experiment: StudioExperiment) => boolean): Promise<StudioExperiment> {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
    const experiment = await api.experiment(id);
    if (ready(experiment)) return experiment;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`experiment ${id} never reached the state asked for: ${JSON.stringify(await api.experiment(id))}`);
}

describe("Local experiments on router (scripted, deterministic function model)", () => {
  it("refuses a chat-turn input in any selected row before writing an experiment or starting a run", async () => {
    const { api } = await serve();
    await api.addDatasetRow("turns", { input: { question: "Which lane?" } });
    await api.addDatasetRow("turns", {
      input: { message: "Another question", history: [{ role: "assistant", content: "Earlier reply" }], chat: { turn: "chat_turn_example", after: null } }
    });
    await expect(api.startExperiment({ dataset: "turns", entry: "router" })).rejects.toMatchObject({
      status: 400, code: "invalid_request", details: { field: "input" }
    });
    expect((await api.experiments()).experiments).toEqual([]);
    expect((await api.listRuns()).runs).toEqual([]);
  });

  it("fake-detector: exactly 3 scores, each linked to a stored run whose input equals its dataset row", async () => {
    const { api, store } = await serve();
    const first = await api.run({ entry: "router", input: { question: "Which lane?" } });
    await api.addDatasetRow("lanes", { step: { runId: first.id, nodeId: "route" } });
    await api.addDatasetRow("lanes", { input: { question: "Is it busy?" }, output: { route: "fast" } });
    await api.addDatasetRow("lanes", { input: { question: "Any detours?" } });
    const rows = (await api.dataset("lanes")).rows;
    const presetA = await api.createPreset("router", { name: "A", config: { instructions: "Route: always pick a lane." } });
    const started = await api.startExperiment({
      dataset: "lanes", entry: "router", preset: { id: presetA.id },
      evaluators: [{ kind: "workflow.node.completed", params: { ids: ["route", "fast", "final"] } }]
    });
    expect(started).toMatchObject({ status: "running", total: 3, done: 0, preset: { id: presetA.id, name: "A", version: 1 } });
    expect(started.results.map((result) => result.status)).toEqual(["pending", "pending", "pending"]);
    // Meanwhile Studio answers other requests: another entry runs to the end while the experiment is still going.
    const other = await api.run({ entry: "nested", input: { question: "meanwhile" } });
    expect(other.status).toBe("succeeded");
    const { experiment, seen } = await settle(api, started.id);
    expect(seen.some((done) => done < 3)).toBe(true);
    expect(experiment).toMatchObject({ status: "completed", total: 3, done: 3, scored: 3, passed: 3, score: 1, endedAt: expect.any(String) });
    // Exactly 3 scores (one per row, deterministic), each linked to its own stored run.
    expect(experiment.results.map((result) => [result.rowId, result.status, result.score, result.passed]))
      .toEqual(rows.map((row) => [row.id, "scored", 1, true]));
    const runIds = experiment.results.map((result) => result.runId!);
    expect(new Set(runIds).size).toBe(3);
    for (const [index, result] of experiment.results.entries()) {
      const record = await store.runs.get(result.runId!);
      expect(record, result.runId!).toBeDefined();
      expect(record!.input.input).toEqual(rows[index]!.input);
      expect(studioExperimentTagOf(record!.input.metadata)).toEqual({ id: started.id, dataset: "lanes", rowId: rows[index]!.id, index });
      expect(record!.input.sessionId).toBe(`experiment-${started.id}-${rows[index]!.id}`);
      expect(studioPresetRunOf(record!.input.metadata)).toMatchObject({ id: presetA.id, version: 1 });
      expect(result.judges).toEqual([expect.objectContaining({ kind: "workflow.node.completed", score: 1, passed: true })]);
      const view = await api.getRun(result.runId!);
      expect(view).toMatchObject({ status: "succeeded", entryId: "router", threadId: null, preset: { id: presetA.id, version: 1 } });
    }
    expect((await api.experiments({ dataset: "lanes" })).experiments.map((item) => [item.id, item.done, item.total]))
      .toEqual([[started.id, 3, 3]]);
  }, 60_000);

  it("scores are core's: equal row for row to app.evaluateWorkflow on the same suite (weights, a failing judge, the pass rule)", async () => {
    const { api } = await serve();
    await api.addDatasetRow("two", { input: { question: "x" } });
    await api.addDatasetRow("two", { input: { question: "y" } });
    const evaluators: StudioExperimentEvaluator[] = [
      { kind: "workflow.status", params: { status: "succeeded" }, weight: 3 },
      { kind: "workflow.node.completed", id: "took-slow", params: { ids: ["slow"] }, required: false },
      { kind: "output.contains", params: { text: "fast" } }
    ];
    const started = await api.startExperiment({ dataset: "two", entry: "router", preset: null, evaluators });
    expect(started.preset).toBeNull();
    const { experiment } = await settle(api, started.id);
    expect(experiment.results.map((result) => [result.status, result.score, result.passed])).toEqual([["scored", 0.8, false], ["scored", 0.8, false]]);
    expect(experiment.results[0]!.judges.map((judge) => [judge.id, judge.score])).toEqual([["workflow.status", 1], ["took-slow", 0], ["output.contains", 1]]);
    // Parity: core's own app.evaluateWorkflow (the router module's app, in this process) on the identical suite.
    const router = await import(pathToFileURL(path.join(FIXTURE, "entries", "router.ts")).href) as {
      app: { evaluateWorkflow(workflow: unknown, suite: unknown): Promise<WorkflowEvalSuiteResult> }; workflow: unknown;
    };
    const rows = (await api.dataset("two")).rows;
    const core = await router.app.evaluateWorkflow(router.workflow, {
      id: "parity", cases: rows.map((row) => ({ id: row.id, input: row.input })), judges: evaluators
    });
    expect(experiment.results.map((result) => ({ rowId: result.rowId, score: result.score, passed: result.passed, judges: result.judges })))
      .toEqual(core.caseResults.map((result) => ({
        rowId: result.id, score: result.score, passed: result.passed,
        judges: result.judgeResults.map(({ id, kind, score, passed, required, weight, reason }) => ({ id, kind, score, passed, required, weight, reason }))
      })));
  }, 30_000);

  it("refuses what it cannot run before any row runs, with the path", async () => {
    const { api } = await serve();
    await api.addDatasetRow("ds", { input: { question: "x" } });
    expect((await refusal(api.startExperiment({ dataset: "missing", entry: "router" }))).code).toBe("dataset_not_found");
    expect((await refusal(api.startExperiment({ dataset: "ds", entry: "no-such" }))).status).toBe(404);
    expect((await refusal(api.startExperiment({ dataset: "ds", entry: "broken" }))).status).toBe(409);
    const traced = await refusal(api.startExperiment({ dataset: "ds", entry: "router", evaluators: [{ kind: "trace.count" as never }] }));
    expect(traced).toMatchObject({ status: 422, code: "invalid_experiment", details: { path: "$.evaluators[0].kind" } });
    const regex = await refusal(api.startExperiment({ dataset: "ds", entry: "router", evaluators: [{ kind: "output.regex", params: { pattern: "(" } }] }));
    expect(regex).toMatchObject({ status: 422, details: { path: "$.evaluators[0].params" } });
    const exact = await refusal(api.startExperiment({ dataset: "ds", entry: "router", evaluators: [{ kind: "output.exact" }] }));
    expect(exact).toMatchObject({ status: 422, details: { path: "$.evaluators[0].params" } });
    expect((await refusal(api.startExperiment({ dataset: "ds", entry: "router", preset: { id: "no-such-preset" } }))).status).toBe(404);
    const row = (await api.dataset("ds")).rows[0]!;
    await api.deleteDatasetRow("ds", row.id);
    expect(await refusal(api.startExperiment({ dataset: "ds", entry: "router" }))).toMatchObject({ status: 422, details: { path: "$.dataset" } });
    expect((await api.experiments()).experiments).toEqual([]);
  });

  it("a row whose run stops at an approval reads waiting, never scored; the experiment waits and scores it once a person answers", async () => {
    // `review-gate` (no model): the run waits at `review` until it is resumed with an approval decision.
    const { api, store } = await serve();
    await api.addDatasetRow("gate", { input: { question: "approve?" } });
    await api.addDatasetRow("gate", { input: { question: "and this one?" } });
    const started = await api.startExperiment({ dataset: "gate", entry: "review-gate", preset: null });
    const first = await until(api, started.id, (experiment) => experiment.results.every((result) => result.status === "waiting"));
    expect(first).toMatchObject({ status: "running", done: 0, scored: 0, score: null, endedAt: null });
    expect(first.results[0]).toMatchObject({ status: "waiting", runStatus: "waiting", score: null, passed: null, judges: [] });
    const runId = first.results[0]!.runId!;
    const parked = await api.getRun(runId);
    expect(parked.status).toBe("waiting");
    // A while later it still waits for both runs: no score, nothing ended.
    await new Promise((resolve) => setTimeout(resolve, 800));
    const later = await api.experiment(started.id);
    expect([later.status, later.done, later.results.map((result) => result.status)]).toEqual(["running", 0, ["waiting", "waiting"]]);
    // A person approves the first (as the canvas does): the run ends, and only then is it scored; the other one waits on.
    await api.resume(runId, { checkpointId: parked.checkpoints.at(-1)!.id, approval: { nodeId: "review", approved: true } });
    const second = await until(api, started.id, (experiment) => experiment.results[0]!.status === "scored");
    expect(second).toMatchObject({ status: "running", done: 1, scored: 1 });
    expect(second.results[1]).toMatchObject({ status: "waiting", score: null });
    expect(second.results[0]).toMatchObject({ status: "scored", runId, runStatus: "succeeded", score: 1, passed: true });
    expect((await store.runs.get(runId))!.status).toBe("succeeded");
    // A person declines the second: cancelling its run ends it without it finishing, so that row is not scored.
    const next = second.results[1]!.runId!;
    expect((await api.cancel(next)).status).toBe("cancelled");
    const { experiment } = await settle(api, started.id);
    expect(experiment).toMatchObject({ status: "completed", done: 2, scored: 1, passed: 1, score: 1 });
    expect(experiment.results.map((result) => [result.status, result.runStatus, result.score])).toEqual([["scored", "succeeded", 1], ["failed", "cancelled", null]]);
    expect(experiment.results[1]!.error).toContain("cancelled while it waited for a person");
  }, 60_000);

  it("metadata.studioExperiment is the server's: a run or a resume that carries one is refused, and no run claims a row", async () => {
    const { api, store } = await serve();
    const forged = { studioExperiment: { id: "experiment_forged", dataset: "ds", rowId: "row_forged", index: 0 } };
    const reserved = [400, "invalid_run", { field: "metadata.studioExperiment", reserved: true }];
    const run = await refusal(api.run({ entry: "router", input: { question: "forge" }, metadata: forged }));
    expect([run.status, run.code, run.details]).toEqual(reserved);
    const thread = await api.createThread();
    const onThread = await refusal(api.runOnThread(thread.id, { entry: "router", input: { question: "forge" }, metadata: forged }));
    expect([onThread.status, onThread.code, onThread.details]).toEqual(reserved);
    const parked = await api.run({ entry: "review-gate", input: { question: "x" } });
    expect(parked.status).toBe("waiting");
    const approval = { checkpointId: parked.checkpoints.at(-1)!.id, approval: { nodeId: "review", approved: true } };
    const resume = await refusal(api.resume(parked.id, { ...approval, metadata: forged }));
    expect([resume.status, resume.code, resume.details]).toEqual(reserved);
    // The refusal released the run: the same approval without the tag ends it, and it claims no experiment row.
    const resumed = await api.resume(parked.id, approval);
    expect(resumed.status).toBe("succeeded");
    expect(studioExperimentTagOf((await store.runs.get(parked.id))!.input.metadata)).toBeUndefined();
  });

  it("an experiment whose runner is gone reads as interrupted, never as still running", async () => {
    const { api, store } = await serve();
    const at = new Date().toISOString();
    const folder = studioLocalFolder(store, "experiments")!;
    await mkdir(folder, { recursive: true });
    const orphan = {
      protocol: "studio-experiments/1", id: "experiment_orphan", name: "orphan", dataset: "ds", entryId: "router", preset: null,
      status: "running", total: 2, done: 1, scored: 1, passed: 1, score: 1, createdAt: at, updatedAt: at, endedAt: null, problem: null,
      evaluators: [{ kind: "workflow.status" }],
      results: [
        { index: 0, rowId: "r0", status: "scored", runId: "run_x", runStatus: "succeeded", score: 1, passed: true, judges: [], error: null },
        { index: 1, rowId: "r1", status: "running", runId: "run_y", runStatus: null, score: null, passed: null, judges: [], error: null }
      ],
      // A process id no process has.
      owner: { pid: 2 ** 22 + 7, server: "studio_server_gone" }
    };
    await writeFile(path.join(folder, "experiment_orphan.json"), JSON.stringify(orphan));
    const read = await api.experiment("experiment_orphan");
    expect(read).toMatchObject({ status: "interrupted", done: 2, problem: expect.stringContaining("1 of 2") });
    expect(read.results[1]).toMatchObject({ status: "failed", runId: "run_y", error: expect.stringContaining("Studio stopped") });
    // A row whose run was waiting for a person when the runner went: failed, and the run can still be answered.
    await writeFile(path.join(folder, "experiment_waiting.json"), JSON.stringify({
      ...orphan, id: "experiment_waiting", results: [{ ...orphan.results[1], status: "waiting", runStatus: "waiting" }], total: 1, done: 0
    }));
    expect((await api.experiment("experiment_waiting")).results[0])
      .toMatchObject({ status: "failed", runStatus: "waiting", error: expect.stringContaining("waiting for a person") });
    expect((await refusal(api.experiment("no-such"))).status).toBe(404);
  });
});

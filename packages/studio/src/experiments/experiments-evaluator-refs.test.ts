// Real in-process HTTP routes and persisted runs; the router fixture uses a deterministic function model.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  StudioClient, StudioClientError, type StudioExperiment, type StudioExperimentEvaluator
} from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const TOKEN = "studio_experiment_refs_fixture_000000000000";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-experiment-refs-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store, token: TOKEN });
  cleanups.push(() => store.close(), () => server.close());
  const api = new StudioClient({ baseUrl: server.url, token: TOKEN });
  await api.addDatasetRow("cases", { input: { question: "Which lane?" } });
  const seed = async (name: string, judge: StudioExperimentEvaluator, version: number) => {
    const response = await fetch(new URL("/studio/v1/evaluators", server.url), {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ name, judge })
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ name, judge, version });
  };
  return { api, store, seed };
}

async function settle(api: StudioClient, id: string): Promise<StudioExperiment> {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline;) {
    const experiment = await api.experiment(id);
    if (experiment.status !== "running") return experiment;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`experiment ${id} did not finish`);
}

async function refusal(promise: Promise<unknown>, path: string, code?: string): Promise<void> {
  const caught: unknown = await promise.then(() => undefined, (error: unknown) => error);
  expect(caught).toBeInstanceOf(StudioClientError);
  expect(caught).toMatchObject({ status: 422, code: "invalid_experiment", details: { path } });
  if (code !== undefined) expect((caught as StudioClientError).message).toContain(code);
}

describe("experiments resolve registry evaluators", () => {
  it("runs the latest version, persists provenance and pins name@1 after newer versions exist", async () => {
    const { api, store, seed } = await serve();
    const v1: StudioExperimentEvaluator = { id: "first-version", kind: "workflow.status", params: { status: "failed" } };
    const v2: StudioExperimentEvaluator = { kind: "workflow.status", params: { status: "succeeded" } };
    await seed("quality", v1, 1);
    await seed("quality", v2, 2);
    const started = await api.startExperiment({ dataset: "cases", entry: "router", preset: null, evaluators: [{ ref: "quality" }] });
    expect(started.evaluators).toEqual([{ ...v2, id: "quality", source: { name: "quality", version: 2 } }]);
    // A registry edit while the run is in flight cannot change its resolved spec or recorded version.
    await seed("quality", { ...v1, id: "third-version" }, 3);
    const latest = await settle(api, started.id);
    expect(latest).toMatchObject({ status: "completed", done: 1, scored: 1, passed: 1, score: 1 });
    expect(latest.evaluators).toEqual(started.evaluators);
    expect(latest.results[0]!.judges).toEqual([expect.objectContaining({ id: "quality", score: 1, passed: true })]);
    const run = await store.runs.get(latest.results[0]!.runId!);
    expect(run).toBeDefined();
    expect(run!.input.input).toEqual({ question: "Which lane?" });
    const pinned = await api.startExperiment({ dataset: "cases", entry: "router", preset: null, evaluators: [{ ref: "quality@1" }] });
    expect(pinned.evaluators).toEqual([{ ...v1, source: { name: "quality", version: 1 } }]);
    const old = await settle(api, pinned.id);
    expect(old).toMatchObject({ status: "completed", done: 1, scored: 1, passed: 0, score: 0 });
    expect(old.results[0]!.judges).toEqual([expect.objectContaining({ id: "first-version", score: 0, passed: false })]);
    expect(old.evaluators).toEqual(pinned.evaluators);
  }, 60_000);

  it("maps unknown names and versions to indexed invalid_experiment errors without creating an experiment", async () => {
    const { api, seed } = await serve();
    await seed("quality", { kind: "workflow.status" }, 1);
    for (const [ref, code] of [["missing", "evaluator_not_found"], ["missing@1", "evaluator_not_found"], ["quality@2", "version_not_found"]]) {
      await refusal(api.startExperiment({ dataset: "cases", entry: "router", evaluators: [{ kind: "workflow.no_failed_steps" }, { ref: ref! }] }),
        "$.evaluators[1].ref", code);
    }
    expect((await api.experiments()).experiments).toEqual([]);
  });

  it("checks duplicate ids only once references have acquired registry or explicit judge ids", async () => {
    const { api, seed } = await serve();
    await seed("quality", { kind: "workflow.status" }, 1);
    await seed("other", { kind: "workflow.status", id: "quality" }, 1);
    for (const evaluators of [
      [{ ref: "quality" }, { ref: "quality@1" }],
      [{ kind: "workflow.status" as const, id: "quality" }, { ref: "quality" }],
      [{ ref: "quality" }, { ref: "other" }]
    ]) {
      await refusal(api.startExperiment({ dataset: "cases", entry: "router", evaluators }), "$.evaluators[1].id");
    }
    expect((await api.experiments()).experiments).toEqual([]);
  });

  it("passes resolved judges through existing semantic validation before starting any row", async () => {
    const { api, store, seed } = await serve();
    await seed("invalid-params", { kind: "output.exact", params: { text: "fast" } }, 1);
    // Kept before the settings were checked at Save: such a version is refused here, by the name it has on the page.
    store.sqlite.prepare("UPDATE studio_evaluators SET judge_json = ? WHERE name = ?").run(JSON.stringify({ kind: "output.exact" }), "invalid-params");
    await refusal(api.startExperiment({ dataset: "cases", entry: "router", evaluators: [{ ref: "invalid-params" }] }), "$.evaluators[0].params",
      'the check "invalid-params": output.exact needs text');
    expect((await api.experiments()).experiments).toEqual([]);
  });

  it("keeps inline specs unchanged and gives different registry names independent default ids", async () => {
    const { api, seed } = await serve();
    const judge: StudioExperimentEvaluator = { kind: "workflow.status", params: { status: "succeeded" } };
    await seed("quality", judge, 1);
    await seed("other", judge, 1);
    const started = await api.startExperiment({ dataset: "cases", entry: "router", preset: null,
      evaluators: [judge, { ref: "quality" }, { ref: "other" }] });
    expect(started.evaluators).toEqual([judge,
      { ...judge, id: "quality", source: { name: "quality", version: 1 } },
      { ...judge, id: "other", source: { name: "other", version: 1 } }]);
    const result = await settle(api, started.id);
    expect(result).toMatchObject({ status: "completed", scored: 1, passed: 1, score: 1 });
    expect(result.results[0]!.judges.map(({ id }) => id)).toEqual(["workflow.status", "quality", "other"]);
    expect(result.evaluators[0]).not.toHaveProperty("source");
  }, 30_000);
});

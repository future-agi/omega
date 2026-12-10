// Dataset versions, as-of reads, and experiment datasetVersion pinning over real HTTP routes.
import { writeFileSync, mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError, type StudioExperiment } from "@omega/studio-protocol";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioDatasetFile, studioDatasets } from "./store.js";

const textOf = (content: ModelRequest["messages"][number]["content"]) =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? part.text : "")).join("");

const echoModel = functionModel({
  id: "versions-echo-deterministic",
  respond: async (request) => {
    const asked = textOf(request.messages.filter((m) => m.role === "user").at(-1)?.content ?? "");
    return `echo:${asked}`;
  }
});
const echoAgent = agent({ id: "echo-agent", name: "Echo", model: echoModel.id, instructions: "Echo user text.", memory: false });
const workflow = defineWorkflow({ id: "echo", name: "Echo", steps: [inputStep("input"), agentStep("echo", echoAgent), outputStep("final")] });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serve(memory = false) {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-dataset-versions-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const app = createOmega({ providers: [echoModel], trace: new InMemoryTraceSink() });
  const project: StudioProject = {
    name: "dataset-versions-test",
    root: dir,
    source: "manifest",
    secretValues: [],
    entries: [{
      id: "echo",
      kind: "workflow",
      label: "Echo",
      source: { module: "./echo.ts", export: "workflow" },
      body: loadWorkflowEntry(workflow, { module: { app, workflow }, where: "./echo.ts#workflow" })
    }]
  };
  const store = await StudioDevStore.open({ location: memory ? ":memory:" : path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store });
  cleanups.push(() => store.close(), () => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token: server.token }), store, dir, url: server.url };
}

async function settle(api: StudioClient, id: string): Promise<StudioExperiment> {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 40))) {
    const exp = await api.experiment(id);
    if (exp.status !== "running") return exp;
  }
  throw new Error(`experiment ${id} did not settle`);
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(StudioClientError);
  return error as StudioClientError;
}

describe("Studio dataset versions, as-of reads, and experiment datasetVersion pinning", () => {
  it.each([false, true])("records immutable v1..v4 across add, import, update, and delete (memory=%s)", async (memory) => {
    const { api } = await serve(memory);
    const r1 = await api.addDatasetRow("cases", { input: "alpha", output: "echo:alpha" });
    const bulk = await api.addDatasetRows("cases", '{"input":"beta","output":"echo:beta"}\n{"input":"gamma","output":"echo:gamma"}\n', "jsonl");
    await api.updateDatasetRow("cases", r1.row.id, { output: "echo:alpha-edited" });
    await api.deleteDatasetRow("cases", bulk.added[1]!.id);

    const listed = await api.datasetVersions("cases");
    expect(listed.dataset).toBe("cases");
    expect(listed.currentVersion).toBe(4);
    expect(listed.versions.map((v) => [v.version, v.label, v.rows, v.operation])).toEqual([
      [1, "v1", 1, "add"],
      [2, "v2", 3, "import"],
      [3, "v3", 3, "update"],
      [4, "v4", 2, "delete"]
    ]);

    // As-of reads return exact immutable rows at each version (accepting both "v1" and 1).
    const v1 = await api.datasetVersion("cases", "v1");
    expect(v1.version).toBe(1);
    expect(v1.label).toBe("v1");
    expect(v1.rows).toEqual([r1.row]);

    const v2 = await api.datasetVersion("cases", 2);
    expect(v2.rows.map((r) => r.input)).toEqual(["alpha", "beta", "gamma"]);
    expect(v2.rows[0]!.output).toBe("echo:alpha");

    const v3 = await api.datasetVersion("cases", "v3");
    expect(v3.rows[0]!.output).toBe("echo:alpha-edited");
    expect(v3.rows).toHaveLength(3);

    const v4 = await api.datasetVersion("cases", "v4");
    expect(v4.rows.map((r) => r.input)).toEqual(["alpha", "beta"]);

    // Failed mutations never advance version numbers.
    expect((await refusal(api.deleteDatasetRow("cases", "no-such-row"))).status).toBe(404);
    expect((await api.datasetVersions("cases")).currentVersion).toBe(4);

    // Invalid version tokens and missing datasets/versions return proper 400/404 refusals.
    expect((await refusal(api.datasetVersion("cases", "v0"))).status).toBe(400);
    expect((await refusal(api.datasetVersion("cases", "abc"))).status).toBe(400);
    expect((await refusal(api.datasetVersion("cases", "v99"))).code).toBe("version_not_found");
    expect((await refusal(api.datasetVersions("no-such-dataset"))).code).toBe("dataset_not_found");
    expect((await refusal(api.datasetVersion("no-such-dataset", "v1"))).code).toBe("dataset_not_found");
  });

  it("captures pre-existing hand-written dataset files as v1 and advances to v2 on mutation", async () => {
    const { api, store } = await serve(false);
    const file = studioDatasetFile(store, "handwritten")!;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ id: "row_seed", input: "seeded", output: "echo:seeded" })}\n`, "utf8");

    const before = await api.datasetVersions("handwritten");
    expect(before.currentVersion).toBe(1);
    expect(before.versions[0]).toMatchObject({ version: 1, label: "v1", rows: 1, operation: "snapshot" });

    await api.addDatasetRow("handwritten", { input: "second", output: "echo:second" });
    const after = await api.datasetVersions("handwritten");
    expect(after.currentVersion).toBe(2);
    expect((await api.datasetVersion("handwritten", "v1")).rows.map((r) => r.input)).toEqual(["seeded"]);
    expect((await api.datasetVersion("handwritten", "v2")).rows.map((r) => r.input)).toEqual(["seeded", "second"]);
  });

  it("isolates dataset versions across tenant scopes", async () => {
    const { store } = await serve(false);
    const datasets = studioDatasets(store);
    datasets.add("shared", { input: "tenant-a", output: null, source: null }, "2026-12-01T00:00:00Z", {
      scope: { tenant: "a" },
      stamp: { tenant: "a" }
    });
    datasets.add("shared", { input: "tenant-b-1", output: null, source: null }, "2026-12-01T00:00:00Z", {
      scope: { tenant: "b" },
      stamp: { tenant: "b" }
    });
    datasets.add("shared", { input: "tenant-b-2", output: null, source: null }, "2026-12-01T00:00:01Z", {
      scope: { tenant: "b" },
      stamp: { tenant: "b" }
    });

    expect(datasets.listVersions("shared", { tenant: "a" }).currentVersion).toBe(1);
    expect(datasets.listVersions("shared", { tenant: "b" }).currentVersion).toBe(2);
    expect(datasets.getVersion("shared", "v1", { tenant: "a" }).rows.map((r) => r.input)).toEqual(["tenant-a"]);
    expect(datasets.getVersion("shared", "v1", { tenant: "b" }).rows.map((r) => r.input)).toEqual(["tenant-b-1"]);
    expect(() => datasets.getVersion("shared", "v2", { tenant: "a" })).toThrow();
  });

  it("pins datasetVersion on experiment start and supports explicit historical datasetVersion runs", async () => {
    const { api } = await serve(false);
    const r1 = await api.addDatasetRow("pinned", { input: "one", output: "echo:one" });
    await api.addDatasetRow("pinned", { input: "two", output: "echo:two" });
    // Now dataset is at v2 (2 rows). Update row 1 -> v3.
    await api.updateDatasetRow("pinned", r1.row.id, { output: "DIFFERENT" });

    // Start without explicit datasetVersion: pins latest (v3) at start time.
    const latestStart = await api.startExperiment({
      dataset: "pinned",
      entry: "echo",
      preset: null,
      evaluators: [{ kind: "output.contains", usesReference: true }]
    });
    expect(latestStart.datasetVersion).toBe(3);
    const latestDone = await settle(api, latestStart.id);
    expect(latestDone.datasetVersion).toBe(3);
    expect(latestDone.results.map((r) => r.passed)).toEqual([false, true]);

    // Mutate dataset to v4 after experiment started: experiment remains pinned at v3.
    await api.addDatasetRow("pinned", { input: "three", output: "echo:three" });
    expect((await api.experiment(latestDone.id)).datasetVersion).toBe(3);
    expect((await api.experiments({ dataset: "pinned" })).experiments.find((e) => e.id === latestDone.id)?.datasetVersion).toBe(3);

    // Start explicitly pinned to historical v1 (only 1 row with original reference "echo:one").
    const historicalStart = await api.startExperiment({
      dataset: "pinned",
      datasetVersion: 1,
      entry: "echo",
      preset: null,
      evaluators: [{ kind: "output.contains", usesReference: true }]
    });
    expect(historicalStart.datasetVersion).toBe(1);
    const historicalDone = await settle(api, historicalStart.id);
    expect(historicalDone.datasetVersion).toBe(1);
    expect(historicalDone.total).toBe(1);
    expect(historicalDone.results.map((r) => [r.rowId, r.passed])).toEqual([[r1.row.id, true]]);

    // Missing datasetVersion fails cleanly with 404 version_not_found.
    const missingVersion = await refusal(api.startExperiment({
      dataset: "pinned",
      datasetVersion: 99,
      entry: "echo",
      preset: null
    }));
    expect([missingVersion.status, missingVersion.code]).toEqual([404, "version_not_found"]);
  }, 60_000);
});

// Experiments that score against each row's reference output, over the real HTTP routes, in one process: one workflow
// entry, `triage`, whose only fake is its model, a function model (scripted, deterministic) that names the order id only
// when its instructions ask for it. A row's reference output is the answer it should get; an evaluator that declares
// `usesReference` compares the run's output with it (core's output.exact / output.contains, the expected text taken from
// the row). A row with no reference is not scored ("no reference") and the experiment still completes. Each result
// carries the run's output and the row's reference; a comparison carries both experiments' outputs and the reference.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError, type StudioExperiment, type StudioExperimentEvaluator } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const PRECISE = "Answer the customer about their order. Always name the order id.";
const RIGHT = "Order A-1001 is on its way.";
const VAGUE = "Your order is on its way.";
const MATCHES: StudioExperimentEvaluator[] = [{ kind: "output.exact", usesReference: true }];

const textOf = (content: ModelRequest["messages"][number]["content"]) =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? part.text : "")).join("");

const model = functionModel({
  id: "triage-reference-deterministic",
  respond: async (request) => {
    const system = textOf(request.messages.find((message) => message.role === "system")?.content ?? "");
    const asked = textOf(request.messages.filter((message) => message.role === "user").at(-1)?.content ?? "");
    const order = asked.match(/[A-Z]-\d+/)?.[0] ?? "unknown";
    return system.includes("name the order id") ? `Order ${order} is on its way.` : VAGUE;
  }
});
const triageAgent = agent({ id: "triage-agent", name: "Triage", model: model.id, instructions: "Answer the customer about their order.", memory: false });
const workflow = defineWorkflow({ id: "triage", name: "Triage", steps: [inputStep("input"), agentStep("triage", triageAgent), outputStep("final", { inputFrom: "nodes.triage.content" })] });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve(): Promise<{ readonly api: StudioClient; readonly url: string; readonly token: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-reference-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const project: StudioProject = {
    name: "reference-test", root: dir, source: "manifest", secretValues: [],
    entries: [{
      id: "triage", kind: "workflow", label: "Triage", source: { module: "./triage.ts", export: "workflow" },
      body: loadWorkflowEntry(workflow, { module: { app, workflow }, where: "./triage.ts#workflow" })
    }]
  };
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store });
  cleanups.push(() => store.close(), () => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token: server.token }), url: server.url, token: server.token };
}

async function settle(api: StudioClient, id: string): Promise<StudioExperiment> {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 50))) {
    const experiment = await api.experiment(id);
    if (experiment.status !== "running") return experiment;
  }
  throw new Error(`experiment ${id} did not end`);
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(StudioClientError);
  return error as StudioClientError;
}

/** Three rows: a reference the precise setting gives, one nobody gives, and none. */
async function orders(api: StudioClient): Promise<string[]> {
  await api.addDatasetRow("orders", { input: "Where is order A-1001?", output: RIGHT });
  await api.addDatasetRow("orders", { input: "Has A-1001 shipped?", output: "It shipped yesterday." });
  await api.addDatasetRow("orders", { input: "Is A-1001 late?" });
  return (await api.dataset("orders")).rows.map((row) => row.id);
}

describe("Experiments score against each row's reference output (scripted, deterministic function model)", () => {
  it("passes each row's reference to an evaluator that uses it; a row with none is not scored and the experiment completes", async () => {
    const { api } = await serve();
    const rowIds = await orders(api);
    const precise = await api.createPreset("triage", { name: "Precise", config: { instructions: PRECISE } });
    const started = await api.startExperiment({ dataset: "orders", entry: "triage", preset: { id: precise.id }, evaluators: MATCHES });
    // The reference is pinned when the experiment starts: a row without one has no reference field.
    expect(started.results.map((result) => [Object.hasOwn(result, "reference"), result.reference])).toEqual([[true, RIGHT], [true, "It shipped yesterday."], [false, undefined]]);
    const experiment = await settle(api, started.id);
    expect(experiment.status).toBe("completed");
    expect(experiment.results.map((result) => [result.rowId, result.status, result.score, result.passed])).toEqual([
      [rowIds[0], "scored", 1, true], [rowIds[1], "scored", 0, false], [rowIds[2], "failed", null, null]
    ]);
    expect(experiment.results[0]!.judges).toEqual([expect.objectContaining({ kind: "output.exact", score: 1, passed: true })]);
    expect(experiment.results[1]!.judges).toEqual([expect.objectContaining({ kind: "output.exact", score: 0, passed: false })]);
    const unscored = experiment.results[2]!;
    expect(unscored).toMatchObject({ notScored: "no_reference", runStatus: "succeeded", judges: [] });
    expect(unscored.runId).toEqual(expect.any(String));
    expect(unscored.error).toMatch(/^Not scored: no reference/);
    // Every row that ran carries its run's output.
    expect(experiment.results.map((result) => result.output)).toEqual([RIGHT, "Order A-1001 is on its way.", "Order A-1001 is on its way."]);
    expect(experiment).toMatchObject({ total: 3, done: 3, scored: 2, passed: 1, score: 0.5 });
    expect(experiment.evaluators).toEqual(MATCHES);
  }, 60_000);

  it("output.contains with usesReference holds the answer to containing the reference; evaluators that ignore it are unchanged", async () => {
    const { api } = await serve();
    await api.addDatasetRow("short", { input: "Where is order A-1001?", output: "A-1001" });
    await api.addDatasetRow("short", { input: "Where is order B-2002?" });
    const precise = await api.createPreset("triage", { name: "Precise", config: { instructions: PRECISE } });
    const experiment = await settle(api, (await api.startExperiment({
      dataset: "short", entry: "triage", preset: { id: precise.id },
      evaluators: [{ kind: "output.contains", id: "has-reference", usesReference: true }, { kind: "workflow.status", params: { status: "succeeded" } }]
    })).id);
    expect(experiment.results.map((result) => [result.status, result.score, result.notScored])).toEqual([["scored", 1, undefined], ["failed", null, "no_reference"]]);
    // Without a reference-using evaluator no row is held back, rows with no reference included.
    const plain = await settle(api, (await api.startExperiment({
      dataset: "short", entry: "triage", preset: null, evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }]
    })).id);
    expect(plain.results.map((result) => [result.status, result.score, Object.hasOwn(result, "notScored")])).toEqual([["scored", 1, false], ["scored", 1, false]]);
    expect(plain.results.map((result) => result.output)).toEqual([VAGUE, VAGUE]);
  }, 60_000);

  it("compare carries each side's output and the row's reference, and its row directions read the reference scores", async () => {
    const { api } = await serve();
    const rowIds = await orders(api);
    const precise = await api.createPreset("triage", { name: "Precise", config: { instructions: PRECISE } });
    const right = await settle(api, (await api.startExperiment({ dataset: "orders", entry: "triage", preset: { id: precise.id }, evaluators: MATCHES })).id);
    const vague = await settle(api, (await api.startExperiment({ dataset: "orders", entry: "triage", preset: null, evaluators: MATCHES })).id);
    const comparison = await api.compareExperiments(vague.id, right.id);
    expect(comparison.verdict).toBe("worse");
    expect(comparison.rows.map((row) => [row.rowId, row.direction, row.reference, row.baseline?.output, row.candidate?.output])).toEqual([
      [rowIds[0], "regressed", RIGHT, RIGHT, VAGUE],
      [rowIds[1], "unchanged", "It shipped yesterday.", RIGHT, VAGUE],
      [rowIds[2], "unchanged", undefined, RIGHT, VAGUE]
    ]);
    expect(Object.hasOwn(comparison.rows[2]!, "reference")).toBe(false);
  }, 60_000);

  it("refuses usesReference where no row gives a reference, and checks it before any row runs", async () => {
    const { api, url, token } = await serve();
    await orders(api);
    const wrongKind = await refusal(api.startExperiment({
      dataset: "orders", entry: "triage", preset: null, evaluators: [{ kind: "workflow.status", usesReference: true } as unknown as StudioExperimentEvaluator]
    }));
    expect([wrongKind.status, wrongKind.code]).toEqual([422, "invalid_experiment"]);
    expect((await api.experiments({ dataset: "orders" })).experiments).toEqual([]);
    // A run evaluation scores one run, which no dataset row stands behind: inline or from the registry, refused.
    const run = await api.run({ entry: "triage", input: "Where is order A-1001?" });
    const inline = await fetch(`${url}/studio/v1/runs/${encodeURIComponent(run.id)}/evaluations`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ evaluators: [{ kind: "output.exact", usesReference: true }] })
    });
    expect(inline.status).toBe(422);
    expect((await inline.json()).error).toMatchObject({ code: "invalid_experiment", details: { path: "$.evaluators[0].usesReference" } });
    await api.evaluators.create({ name: "matches-reference", judge: { kind: "output.exact", usesReference: true } });
    const saved = await refusal(api.runs.evaluate(run.id, { evaluators: [{ ref: "matches-reference" }] }));
    expect([saved.status, saved.code]).toEqual([422, "invalid_experiment"]);
    // The same registry judge is fine in an experiment, whose rows carry references.
    const experiment = await settle(api, (await api.startExperiment({ dataset: "orders", entry: "triage", preset: null, evaluators: [{ ref: "matches-reference" }] })).id);
    expect(experiment.evaluators).toEqual([{ kind: "output.exact", usesReference: true, id: "matches-reference", source: { name: "matches-reference", version: 1 } }]);
    expect(experiment.results.map((result) => result.status)).toEqual(["scored", "scored", "failed"]);
  }, 60_000);
});

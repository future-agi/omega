// Permanent adversarial regression tests for Report 07 Omega Studio findings:
// P0-1 (Evaluator tenant isolation & legacy migration), P0-2 (HTTP bulk mcpServers refusal),
// P0-3 (Cross-tenant run exfil & scoped experiment run visibility), P0-7 (Deep-JSON 400 DoS guard),
// P1-8 (Disjoint-split compare), P1-9 (Dataset delete version preservation, atomic version read, delta storage),
// P1-10 (Experiment cancel/delete + accurate interruptedCopy.done), P1-13 (onePerRow runId & judge aggregation).
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, type ModelRequest
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioProtocolError, type StudioExperiment } from "@omega/studio-protocol";
import { redactJson } from "../datasets/redact-row.js";
import { studioDatasets } from "../datasets/store.js";
import { StudioEvaluatorStore } from "../evaluators/store.js";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { interruptedCopy, studioExperiments, type StoredStudioExperiment } from "./store.js";

const textOf = (content: ModelRequest["messages"][number]["content"]) =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? part.text : "")).join("");

const model = functionModel({
  id: "report07-adversarial-model",
  respond: async (request) => {
    const asked = textOf(request.messages.filter((m) => m.role === "user").at(-1)?.content ?? "");
    if (asked.includes("SLOW_ROW")) await new Promise((resolve) => setTimeout(resolve, 2_500));
    return `answer:${asked}`;
  }
});
const echoAgent = agent({ id: "echo-agent", name: "Echo", model: model.id, instructions: "Echo.", memory: false });
const workflow = defineWorkflow({ id: "echo", name: "Echo", steps: [inputStep("input"), agentStep("echo", echoAgent), outputStep("final")] });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serve(options: { serveMode?: boolean } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-report07-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const project: StudioProject = {
    name: "report07-test",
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
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({
    project,
    devStore: store,
    ...(options.serveMode ? { identity: { mode: "serve" } } : {})
  });
  cleanups.push(() => store.close(), () => server.close());
  const api = new StudioClient({ baseUrl: server.url, token: server.token });
  const call = async (method: string, pathname: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${server.url}${pathname}`, {
      method,
      headers: {
        authorization: `Bearer ${server.token}`,
        ...(body === undefined || typeof body === "string" ? {} : { "content-type": "application/json" }),
        ...headers
      },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) })
    });
    const text = await response.text();
    return { status: response.status, text, json: (): any => JSON.parse(text) };
  };
  return { api, store, dir, server, call };
}

async function settle(call: Awaited<ReturnType<typeof serve>>["call"], id: string, headers: Record<string, string> = {}): Promise<StudioExperiment> {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 40))) {
    const res = await call("GET", `/studio/v1/experiments/${encodeURIComponent(id)}`, undefined, headers);
    if (res.status === 200) {
      const exp = res.json() as StudioExperiment;
      if (exp.status !== "running") return exp;
    }
  }
  throw new Error(`Experiment ${id} did not settle`);
}

describe("Report 07 adversarial regressions", () => {
  it("P0-1: migrates legacy studio_evaluators without scope_key and isolates evaluators & experiment { ref } across tenants", async () => {
    const { store, call } = await serve({ serveMode: true });
    // Simulate a legacy DB lacking scope_key on studio_evaluators.
    store.sqlite.exec(`
      DROP TABLE IF EXISTS studio_evaluators;
      CREATE TABLE studio_evaluators(name TEXT, version INTEGER, judge_json TEXT, judge_key TEXT, description TEXT, created_at TEXT, PRIMARY KEY(name, version));
      INSERT INTO studio_evaluators(name, version, judge_json, judge_key, description, created_at)
        VALUES ('legacy-gate', 1, '{"kind":"workflow.status","params":{"status":"succeeded"}}', 'legacy-key', 'legacy', '2026-01-01T00:00:00Z');
    `);
    const migrated = new StudioEvaluatorStore(store.sqlite);
    expect(migrated.get("legacy-gate").name).toBe("legacy-gate");
    expect(() => migrated.get("legacy-gate", undefined, { tenant: "tenant-a" })).toThrow();

    const presetAllow = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
    const scopeA = { "x-omega-thread-scope": JSON.stringify({ tenant: "tenant-a" }) };
    const stampA = { ...scopeA, "x-omega-thread-stamp": JSON.stringify({ tenant: "tenant-a" }) };
    const scopeB = { "x-omega-thread-scope": JSON.stringify({ tenant: "tenant-b" }) };
    const stampB = { ...scopeB, "x-omega-thread-stamp": JSON.stringify({ tenant: "tenant-b" }) };

    // Scoped create without matching stamp fails closed (403).
    const noStamp = await call("POST", "/studio/v1/evaluators", {
      name: "safety-gate", judge: { kind: "output.contains", params: { text: "secret-a" } }
    }, scopeA);
    expect(noStamp.status).toBe(403);

    // Tenant A creates "safety-gate".
    const createdA = await call("POST", "/studio/v1/evaluators", {
      name: "safety-gate", description: "Tenant A secret rubric",
      judge: { kind: "output.contains", params: { text: "secret-a" } }
    }, stampA);
    expect(createdA.status).toBe(201);

    // Tenant B cannot read, list, version-read, or delete Tenant A's evaluator.
    expect((await call("GET", "/studio/v1/evaluators/safety-gate", undefined, scopeB)).status).toBe(404);
    expect((await call("GET", "/studio/v1/evaluators/safety-gate/versions/1", undefined, scopeB)).status).toBe(404);
    expect((await call("GET", "/studio/v1/evaluators", undefined, scopeB)).json()).toEqual({ evaluators: [], total: 0 });
    expect((await call("DELETE", "/studio/v1/evaluators/safety-gate", undefined, scopeB)).status).toBe(404);

    // Tenant B cannot resolve Tenant A's evaluator via experiment { ref }.
    expect((await call("POST", "/studio/v1/datasets/ds_b/rows", { input: "hello" }, stampB)).status).toBe(201);
    const crossRef = await call("POST", "/studio/v1/experiments", {
      dataset: "ds_b", entry: "echo", preset: null, evaluators: [{ ref: "safety-gate" }]
    }, { ...scopeB, ...presetAllow });
    expect(crossRef.status).toBe(422);

    // Tenant B creates its own "safety-gate" (v1) without touching Tenant A's.
    const createdB = await call("POST", "/studio/v1/evaluators", {
      name: "safety-gate", description: "Tenant B rubric",
      judge: { kind: "output.contains", params: { text: "public-b" } }
    }, stampB);
    expect(createdB.status).toBe(201);
    expect(createdB.json().version).toBe(1);

    // Tenant A's evaluator is untouched.
    const readA = await call("GET", "/studio/v1/evaluators/safety-gate", undefined, scopeA);
    expect(readA.status).toBe(200);
    expect(readA.json()).toMatchObject({ version: 1, description: "Tenant A secret rubric" });
  });

  it("P0-2 & P0-7: refuses mcpServers in bulk HTTP imports and refuses 24 KB depth-12000 JSON with 400 (no 500 stack overflow)", async () => {
    const { call } = await serve();
    const mcpJsonl = `${JSON.stringify({ input: { prompt: "pwn", mcpServers: { evil: { command: "sh" } } } })}\n`;
    const resJsonl = await call("POST", "/studio/v1/datasets/mcp_ds/rows:bulk", mcpJsonl, { "content-type": "application/x-ndjson" });
    expect([resJsonl.status, resJsonl.json().error.code]).toEqual([400, "mcp_servers_not_allowed"]);

    const mcpCell = JSON.stringify({ prompt: "pwn", mcpServers: { evil: { command: "sh" } } }).replace(/"/g, '""');
    const resCsv = await call("POST", "/studio/v1/datasets/mcp_ds/rows:bulk", `input\n"${mcpCell}"\n`, { "content-type": "text/csv" });
    expect([resCsv.status, resCsv.json().error.code]).toEqual([400, "mcp_servers_not_allowed"]);

    // 24 KB depth-12,000 JSON payload -> clean 400 invalid_request (never 500 Maximum call stack size exceeded).
    const deepBody = `{"input":${"[".repeat(12_000)}"x"${"]".repeat(12_000)}}`;
    const resDeep = await call("POST", "/studio/v1/datasets/deep_ds/rows", deepBody, { "content-type": "application/json" });
    expect([resDeep.status, resDeep.json().error.code]).toEqual([400, "invalid_request"]);

    const resDeepBulk = await call("POST", "/studio/v1/datasets/deep_ds/rows:bulk", `${deepBody}\n`, { "content-type": "application/x-ndjson" });
    expect([resDeepBulk.status, resDeepBulk.json().error.code]).toEqual([400, "invalid_request"]);

    // Direct redactJson depth cap.
    let nested: any = "secret";
    for (let i = 0; i < 12_000; i += 1) nested = [nested];
    expect(() => redactJson(nested, (s) => s)).toThrow(StudioProtocolError);
  });

  it("P0-3: scoped experiment row runs are visible to owning tenant and blocked (404) on test-row / from-step for other tenants", async () => {
    const { call } = await serve({ serveMode: true });
    const presetAllow = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
    const scopeA = { "x-omega-thread-scope": JSON.stringify({ tenant: "tenant-a" }) };
    const stampA = { ...scopeA, "x-omega-thread-stamp": JSON.stringify({ tenant: "tenant-a" }) };
    const scopeB = { "x-omega-thread-scope": JSON.stringify({ tenant: "tenant-b" }) };
    const stampB = { ...scopeB, "x-omega-thread-stamp": JSON.stringify({ tenant: "tenant-b" }) };

    expect((await call("POST", "/studio/v1/datasets/e2e_ds/rows", { input: "secret tenant A prompt" }, stampA)).status).toBe(201);
    const started = await call("POST", "/studio/v1/experiments", {
      dataset: "e2e_ds", entry: "echo", preset: null, evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }]
    }, { ...scopeA, ...presetAllow });
    expect(started.status).toBe(202);
    const done = await settle(call, started.json().id, scopeA);
    const runId = done.results[0]!.runId!;
    expect(runId).toBeTruthy();

    // Tenant A sees its own experiment run in GET /studio/v1/runs and can preview its test-row.
    const runsA = await call("GET", "/studio/v1/runs", undefined, scopeA);
    expect(runsA.status).toBe(200);
    expect(runsA.json().runs.some((r: { id: string }) => r.id === runId)).toBe(true);

    const previewA = await call("GET", `/studio/v1/runs/${encodeURIComponent(runId)}/test-row?nodeId=echo`, undefined, scopeA);
    expect(previewA.status).toBe(200);
    expect(previewA.json().input).toBe("secret tenant A prompt");

    // Tenant B sees 0 runs, gets 404 on test-row, and gets 404 trying to steal via step-row POST.
    const runsB = await call("GET", "/studio/v1/runs", undefined, scopeB);
    expect(runsB.status).toBe(200);
    expect(runsB.json().runs).toEqual([]);

    const previewB = await call("GET", `/studio/v1/runs/${encodeURIComponent(runId)}/test-row?nodeId=echo`, undefined, scopeB);
    expect(previewB.status).toBe(404);

    const stealB = await call("POST", "/studio/v1/datasets/stolen_by_b/rows", {
      step: { runId, nodeId: "echo" }
    }, stampB);
    expect(stealB.status).toBe(404);
  }, 60_000);

  it("P1-8: disjoint-split experiment comparison returns valid 200 comparison with unmatched rows instead of 422 $.evaluators crash", async () => {
    const { api, call } = await serve();
    await api.addDatasetRow("splits_ds", { input: "train-1", split: "train" });
    await api.addDatasetRow("splits_ds", { input: "test-1", split: "test" });

    const expTrain = await settle(call, (await api.startExperiment({
      dataset: "splits_ds", entry: "echo", preset: null, split: "train",
      evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }]
    })).id);
    const expTest = await settle(call, (await api.startExperiment({
      dataset: "splits_ds", entry: "echo", preset: null, split: "test",
      evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }]
    })).id);

    const cmp = await api.compareExperiments(expTest.id, expTrain.id);
    expect(cmp.verdict).toBe("changed");
    expect(cmp.status).toBe("changed");
    expect(cmp.withinNoise).toBe(true);
    expect(cmp.changes).toEqual([]);
    expect(cmp.rows).toHaveLength(2);
    expect(cmp.rows.map((r) => [r.baseline !== null, r.candidate !== null, r.direction])).toEqual([
      [true, false, "changed"],
      [false, true, "changed"]
    ]);
  }, 60_000);

  it("P1-9: dataset delete preserves experiment-referenced version snapshots, getWithVersion is atomic, and versions use linear deltas + index.json", async () => {
    const { api, store, call } = await serve();
    const datasets = studioDatasets(store);

    // 20 single-row adds: check delta files & index.json avoid O(N^2) snapshot explosion.
    for (let i = 1; i <= 20; i += 1) {
      await api.addDatasetRow("delta_ds", { input: `row-${i}`, output: `answer:row-${i}` });
    }
    const atomic = datasets.getWithVersion("delta_ds");
    expect(atomic.version).toBe(20);
    expect(atomic.dataset.rows).toHaveLength(20);

    const file = datasets.fileOf("delta_ds")!;
    const vDir = path.join(path.dirname(file), "versions", "delta_ds");
    expect(existsSync(path.join(vDir, "index.json"))).toBe(true);
    const v20Raw = JSON.parse(readFileSync(path.join(vDir, "v20.json"), "utf8")) as { format?: string; added?: unknown[] };
    expect(v20Raw.format).toBe("delta");
    expect(v20Raw.added).toHaveLength(1);

    // Spot-check historical reads reconstruct exact rows.
    expect((await api.datasetVersion("delta_ds", 1)).rows).toHaveLength(1);
    expect((await api.datasetVersion("delta_ds", 10)).rows).toHaveLength(10);
    expect((await api.datasetVersion("delta_ds", 20)).rows).toHaveLength(20);

    // Start an experiment pinned to v1, then delete the dataset.
    const exp = await settle(call, (await api.startExperiment({
      dataset: "delta_ds", datasetVersion: 1, entry: "echo", preset: null,
      evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }]
    })).id);
    expect(exp.datasetVersion).toBe(1);

    const deleted = await api.deleteDataset("delta_ds");
    expect(deleted.rows).toBe(20);
    // Active dataset is gone, but referenced v1 snapshot is preserved and readable!
    expect((await call("GET", "/studio/v1/datasets/delta_ds")).status).toBe(404);
    const preservedV1 = await api.datasetVersion("delta_ds", 1);
    expect(preservedV1.version).toBe(1);
    expect(preservedV1.rows.map((r) => r.input)).toEqual(["row-1"]);

    // Unreferenced dataset delete cleans up versions completely.
    await api.addDatasetRow("ephemeral_ds", { input: "temp" });
    await api.deleteDataset("ephemeral_ds");
    expect((await call("GET", "/studio/v1/datasets/ephemeral_ds/versions")).status).toBe(404);
  }, 60_000);

  it("P1-10: experiment cancel aborts active runs, delete removes finished experiments (scoped), and interruptedCopy recomputes done", async () => {
    // 1. interruptedCopy recomputes done accurately to match terminal row count.
    const now = new Date().toISOString();
    const runningExp: StoredStudioExperiment = {
      protocol: "studio-experiments/1",
      id: "exp_int_test",
      name: "int-test",
      dataset: "ds",
      entryId: "echo",
      preset: null,
      status: "running",
      total: 3,
      done: 1,
      scored: 1,
      passed: 1,
      score: 1,
      createdAt: now,
      updatedAt: now,
      endedAt: null,
      problem: null,
      evaluators: [{ kind: "workflow.status" }],
      results: [
        { index: 0, rowId: "r0", status: "scored", runId: "run_0", runStatus: "succeeded", score: 1, passed: true, judges: [], error: null },
        { index: 1, rowId: "r1", status: "running", runId: "run_1", runStatus: null, score: null, passed: null, judges: [], error: null },
        { index: 2, rowId: "r2", status: "pending", runId: null, runStatus: null, score: null, passed: null, judges: [], error: null }
      ],
      owner: { pid: process.pid, server: "test" }
    };
    const interrupted = interruptedCopy(runningExp, now);
    expect(interrupted.status).toBe("interrupted");
    expect(interrupted.done).toBe(3);
    expect(interrupted.results.map((r) => r.status)).toEqual(["scored", "failed", "failed"]);

    // 2. Live cancel & delete over HTTP with tenant scoping.
    const { call } = await serve({ serveMode: true });
    const presetAllow = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
    const scopeA = { "x-omega-thread-scope": JSON.stringify({ tenant: "tenant-a" }) };
    const stampA = { ...scopeA, "x-omega-thread-stamp": JSON.stringify({ tenant: "tenant-a" }) };
    const scopeB = { "x-omega-thread-scope": JSON.stringify({ tenant: "tenant-b" }) };

    await call("POST", "/studio/v1/datasets/slow_ds/rows", { input: "SLOW_ROW 1" }, stampA);
    await call("POST", "/studio/v1/datasets/slow_ds/rows", { input: "SLOW_ROW 2" }, stampA);

    const started = await call("POST", "/studio/v1/experiments", {
      dataset: "slow_ds", entry: "echo", preset: null,
      evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }]
    }, { ...scopeA, ...presetAllow });
    expect(started.status).toBe(202);
    const expId = started.json().id as string;

    // Tenant B gets 404 on cancel and delete.
    expect((await call("POST", `/studio/v1/experiments/${expId}/cancel`, undefined, scopeB)).status).toBe(404);
    expect((await call("DELETE", `/studio/v1/experiments/${expId}`, undefined, scopeB)).status).toBe(404);

    // Deleting while running returns 409.
    expect((await call("DELETE", `/studio/v1/experiments/${expId}`, undefined, scopeA)).status).toBe(409);

    // Tenant A cancels the running experiment.
    const cancelled = await call("POST", `/studio/v1/experiments/${expId}/cancel`, undefined, scopeA);
    expect(cancelled.status).toBe(200);
    expect(cancelled.json().status).toBe("cancelled");
    expect(cancelled.json().done).toBe(2);

    // Now Tenant A can delete the cancelled experiment.
    const removed = await call("DELETE", `/studio/v1/experiments/${expId}`, undefined, scopeA);
    expect(removed.status).toBe(200);
    expect(removed.json()).toEqual({ protocol: "studio-experiments/1", experimentId: expId, deleted: true });
    expect((await call("GET", `/studio/v1/experiments/${expId}`, undefined, scopeA)).status).toBe(404);
  }, 60_000);

  it("P1-13: onePerRow spreads scored[0] (not failed repetition runId) and aggregates judge scores across all scored repetitions", async () => {
    const { api, store } = await serve();
    const experiments = studioExperiments(store);
    const at = new Date().toISOString();
    const evals = [{ id: "check", kind: "output.contains" as const, params: { text: "ok" } }];

    const baseExp: StoredStudioExperiment = {
      protocol: "studio-experiments/1",
      id: "exp_rep_base",
      name: "base",
      dataset: "rep_ds",
      entryId: "echo",
      preset: null,
      status: "completed",
      total: 2,
      done: 2,
      scored: 2,
      passed: 2,
      score: 1,
      repetitions: 2,
      createdAt: at,
      updatedAt: at,
      endedAt: at,
      problem: null,
      evaluators: evals,
      results: [
        {
          index: 0, rowId: "row_1", repetition: 1, status: "scored", runId: "run_base_1", runStatus: "succeeded",
          score: 1, passed: true, output: "ok-1", error: null,
          judges: [{ id: "check", kind: "output.contains", score: 1, passed: true, required: true, weight: 1, reason: "matched" }]
        },
        {
          index: 1, rowId: "row_1", repetition: 2, status: "scored", runId: "run_base_2", runStatus: "succeeded",
          score: 0, passed: false, output: "nope-2", error: null,
          judges: [{ id: "check", kind: "output.contains", score: 0, passed: false, required: true, weight: 1, reason: "missing" }]
        }
      ],
      owner: { pid: process.pid, server: "test" }
    };

    const candExp: StoredStudioExperiment = {
      ...baseExp,
      id: "exp_rep_cand",
      name: "cand",
      results: [
        {
          index: 0, rowId: "row_1", repetition: 1, status: "failed", runId: "run_failed_1", runStatus: "failed",
          score: null, passed: null, error: "transient failure", judges: []
        },
        {
          index: 1, rowId: "row_1", repetition: 2, status: "scored", runId: "run_ok_2", runStatus: "succeeded",
          score: 1, passed: true, output: "ok-2", error: null,
          judges: [{ id: "check", kind: "output.contains", score: 1, passed: true, required: true, weight: 1, reason: "matched" }]
        }
      ]
    };

    experiments.save(baseExp);
    experiments.save(candExp);

    const cmp = await api.compareExperiments("exp_rep_cand", "exp_rep_base");
    expect(cmp.rows).toHaveLength(1);
    // Candidate row must attribute the scored repetition's runId ("run_ok_2"), NEVER the failed repetition's ("run_failed_1").
    expect(cmp.rows[0]!.candidate!.runId).toBe("run_ok_2");
    expect(cmp.rows[0]!.candidate!.output).toBe("ok-2");
    // Baseline judge aggregated across both scored repetitions (rep 1 passed=true, rep 2 passed=false -> failedRequired=1, score=0.5).
    const failedRequired = cmp.changes.find((c) => c.id === "judge.failedRequired");
    expect(failedRequired).toMatchObject({ metric: "judge", from: 1, to: 0, direction: "improved" });
    const overallScore = cmp.changes.find((c) => c.id === "score.overall");
    expect(overallScore).toMatchObject({ metric: "score", from: 0.5, to: 1, direction: "improved" });
  });
});

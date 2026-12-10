// Experiment comparison cost/tokens/duration enrichment and honest withinNoise classification over HTTP.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { setPrice, StudioClient, type StudioExperiment, type StudioExperimentEvaluator } from "@omega/studio-protocol";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const CHECK: StudioExperimentEvaluator[] = [{ kind: "output.contains", params: { text: "OK" } }];

const textOf = (content: ModelRequest["messages"][number]["content"]) =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? part.text : "")).join("");

const pricedModel = functionModel({
  id: "compare-metrics-priced",
  respond: async (request) => {
    const system = textOf(request.messages.find((m) => m.role === "system")?.content ?? "");
    const asked = textOf(request.messages.filter((m) => m.role === "user").at(-1)?.content ?? "");
    const mode = system.includes("MODE:BETTER") ? "better" : system.includes("MODE:NOISY") ? "noisy" : "base";
    if (mode === "better") {
      return {
        content: `OK:${asked}`,
        usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 }
      };
    }
    if (mode === "noisy") {
      // Flips odd/even rows so mean delta is 0 while individual rows swing +/-1 (within noise).
      const even = asked.includes("2") || asked.includes("4");
      return {
        content: even ? `OK:${asked}` : `MISS:${asked}`,
        usage: { inputTokens: 150, outputTokens: 40, totalTokens: 190 }
      };
    }
    const odd = asked.includes("1") || asked.includes("3");
    return {
      content: odd ? `OK:${asked}` : `MISS:${asked}`,
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }
    };
  }
});

const evalAgent = agent({ id: "eval-agent", name: "Eval", model: pricedModel.id, instructions: "MODE:BASE", memory: false });
const workflow = defineWorkflow({ id: "eval", name: "Eval", steps: [inputStep("input"), agentStep("eval", evalAgent), outputStep("final")] });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serve() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-compare-metrics-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const app = createOmega({ providers: [pricedModel], trace: new InMemoryTraceSink() });
  const project: StudioProject = {
    name: "compare-metrics-test",
    root: dir,
    source: "manifest",
    secretValues: [],
    entries: [{
      id: "eval",
      kind: "workflow",
      label: "Eval",
      source: { module: "./eval.ts", export: "workflow" },
      body: loadWorkflowEntry(workflow, { module: { app, workflow }, where: "./eval.ts#workflow" })
    }]
  };
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store });
  cleanups.push(() => store.close(), () => server.close());
  const api = new StudioClient({ baseUrl: server.url, token: server.token });
  await setPrice(api, pricedModel.id, { inputPerMillionUsd: 10, outputPerMillionUsd: 20 });
  return { api };
}

async function settle(api: StudioClient, id: string): Promise<StudioExperiment> {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 40))) {
    const exp = await api.experiment(id);
    if (exp.status !== "running") return exp;
  }
  throw new Error(`experiment ${id} did not end`);
}

describe("Studio compare metrics (cost, tokens, duration) and withinNoise classification", () => {
  it("enriches comparisons with per-run and delta costUsd, totalTokens, durationMs and distinguishes signal from noise", async () => {
    const { api } = await serve();
    for (const q of ["row-1", "row-2", "row-3", "row-4"]) {
      await api.addDatasetRow("bench", { input: q, output: `OK:${q}` });
    }
    const base = await settle(api, (await api.startExperiment({ dataset: "bench", entry: "eval", preset: null, evaluators: CHECK })).id);
    const betterPreset = await api.createPreset("eval", { name: "Better", config: { instructions: "MODE:BETTER" } });
    const noisyPreset = await api.createPreset("eval", { name: "Noisy", config: { instructions: "MODE:NOISY" } });

    const better = await settle(api, (await api.startExperiment({ dataset: "bench", entry: "eval", preset: { id: betterPreset.id }, evaluators: CHECK })).id);
    const noisy = await settle(api, (await api.startExperiment({ dataset: "bench", entry: "eval", preset: { id: noisyPreset.id }, evaluators: CHECK })).id);

    const clearCmp = await api.compareExperiments(better.id, base.id);
    expect(clearCmp.verdict).toBe("better");
    expect(clearCmp.metrics).toBeDefined();
    expect(clearCmp.metrics!.baseline.totalRuns).toBe(4);
    expect(clearCmp.metrics!.candidate.totalRuns).toBe(4);
    expect(clearCmp.metrics!.baseline.totalTokens).toBe(480);
    expect(clearCmp.metrics!.candidate.totalTokens).toBe(1000);
    expect(clearCmp.metrics!.delta.totalTokens).toBe(520);
    expect(clearCmp.metrics!.baseline.costUsd).toBeGreaterThan(0);
    expect(clearCmp.metrics!.candidate.costUsd).toBeGreaterThan(clearCmp.metrics!.baseline.costUsd!);
    expect(clearCmp.metrics!.delta.costUsd).toBeGreaterThan(0);
    expect(clearCmp.metrics!.baseline.durationMs).not.toBeNull();
    expect(clearCmp.metrics!.candidate.durationMs).not.toBeNull();
    expect(clearCmp.metrics!.delta.durationMs).not.toBeNull();

    // Per-row enrichment includes input, scoreDelta, costUsd, totalTokens, durationMs.
    expect(clearCmp.rows).toHaveLength(4);
    expect(clearCmp.rows[0]!.input).toBe("row-1");
    expect(clearCmp.rows[1]!.scoreDelta).toBe(1);
    expect(clearCmp.rows[0]!.baseline?.totalTokens).toBe(120);
    expect(clearCmp.rows[0]!.candidate?.totalTokens).toBe(250);
    expect(clearCmp.rows[0]!.baseline?.costUsd).toBeGreaterThan(0);

    // Noisy comparison: rows swing +1 and -1 with mean delta 0 -> honestly classified as withinNoise.
    const noisyCmp = await api.compareExperiments(noisy.id, base.id);
    expect(noisyCmp.withinNoise).toBe(true);
    expect(noisyCmp.noise?.sampleSize).toBe(4);
    expect(noisyCmp.noise?.scoreDelta).toBe(0);
    expect(noisyCmp.noise?.standardError).toBeGreaterThan(0);
    expect(noisyCmp.metrics?.delta.totalTokens).toBe((190 - 120) * 4);
  }, 60_000);
});

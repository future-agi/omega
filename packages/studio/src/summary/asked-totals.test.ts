// What the agents that a run asked used, through the real /studio/v1 routes on a file-backed dev store: beside the run's own numbers, in a
// conversation's totals and in Monitor. The front desk asks the housekeeper, who asks the porter; the models are scripted.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  agent,
  agentStep,
  createOmega,
  defineWorkflow,
  InMemoryTraceSink,
  inputStep,
  outputStep,
  workflowEdge,
  type JsonObject,
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import {
  STUDIO_COMPONENT_SCHEMAS,
  StudioClient,
  validateStudioJsonSchema,
  type StudioRunAnalytics,
  type StudioRunTotals,
  type StudioThreadTotals,
} from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioRuntimeHooks } from "../tool-approvals/attempt-scope.js";
import { sumAsked } from "./call-sums.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const usage = (inputTokens: number, outputTokens: number) => ({
  inputTokens,
  outputTokens,
  totalTokens: inputTokens + outputTokens,
});
/** Asks `next` once when there is one, then answers. Each call reports its tokens. */
const scripted = (id: string, tokens: ReturnType<typeof usage>, next?: string) =>
  functionModel({
    id,
    respond: ({ messages }) =>
      next === undefined || messages.at(-1)?.role === "tool"
        ? { content: `${id} answered`, usage: tokens }
        : {
            content: "",
            usage: tokens,
            toolCalls: [
              {
                id: `ask-${next}`,
                name: "ask_agent",
                arguments: { agent: next, request: "Is room 12 ready?" } as JsonObject,
              },
            ],
          },
  });

async function start() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-asked-totals-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const models = [
    scripted("desk-model", usage(100, 10), "housekeeper"),
    scripted("house-model", usage(40, 4), "porter"),
    scripted("porter-model", usage(7, 1)),
  ];
  const [desk, housekeeper, porter] = [
    ["desk", "Front desk"],
    ["housekeeper", "Housekeeper"],
    ["porter", "Porter"],
  ].map(([id, name], at) =>
    agent({ id: id!, name: name!, model: models[at]!.id, instructions: "Answer.", memory: false }),
  );
  const definition = defineWorkflow({
    id: "front",
    name: "Front",
    steps: [inputStep("input"), agentStep("desk", desk!), outputStep("final")],
    edges: [workflowEdge("input", "desk"), workflowEdge("desk", "final")],
  });
  const app = createOmega({
    providers: models,
    agents: [desk!, housekeeper!, porter!],
    trace: new InMemoryTraceSink(),
    ...studioRuntimeHooks(),
  } as never);
  const { workflow } = definition;
  const project: StudioProject = {
    name: "asked-totals",
    root: dir,
    source: "manifest",
    secretValues: [],
    entries: [
      {
        id: "front",
        kind: "workflow",
        label: "Front",
        source: { module: "./entries/front.ts", export: "workflow" },
        body: {
          workflow,
          agents: [],
          tools: [],
          fixture: { workflow, app: app as never, definition: definition as never },
        },
      },
    ],
  };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => {
    await server.close();
    devStore.close();
  });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  for (const model of models)
    await client.send("PUT", `/studio/v1/prices/${encodeURIComponent(model.id)}`, {
      inputPerMillionUsd: 100,
      outputPerMillionUsd: 1000,
    });
  return client;
}
const totalsOf = (client: StudioClient, id: string) =>
  client.send<StudioRunTotals>("GET", `/studio/v1/runs/${encodeURIComponent(id)}/totals`);
const valid = (name: string, value: unknown) =>
  expect(
    validateStudioJsonSchema({ $ref: `#/components/schemas/${name}` }, value, {
      components: { schemas: STUDIO_COMPONENT_SCHEMAS },
    }),
  ).toEqual([]);

it("a run says beside its own numbers what the agents it asked used, at any depth, and so do its conversation and Monitor", async () => {
  const client = await start();
  const thread = await client.createThread({ entryId: "front" });
  const run = await client.runOnThread(thread.id, { input: { question: "Is room 12 ready?" } });
  const totals = await totalsOf(client, run.id);
  // Its own: two calls of the front desk.
  expect(totals).toMatchObject({ modelCalls: 2, tokens: { total: 220 }, models: ["desk-model"] });
  expect(totals.cost.usd).toBeCloseTo(0.04, 9);
  // The housekeeper's two and the porter's one, in runs of their own.
  expect(totals.asked).toMatchObject({
    runs: 2,
    modelCalls: 3,
    tokens: { input: 87, output: 9, total: 96, reportedCalls: 3 },
    cost: { pricedCalls: 3, unpriced: [] },
  });
  expect(totals.asked!.cost.usd).toBeCloseTo(0.0177, 9);
  expect(
    totals.asked!.byModel.map(({ model, calls, tokens }) => [model, calls, tokens.total]).sort(),
  ).toEqual([
    ["house-model", 2, 88],
    ["porter-model", 1, 8],
  ]);
  expect(totals.steps.reduce((sum, step) => sum + step.modelCalls, 0)).toBe(2);
  valid("StudioRunTotals", totals);

  // The asked runs: the housekeeper asked the porter, the porter nobody.
  const askedBy = async (id: string) =>
    (
      await client.send<{ readonly askedRuns: ReadonlyArray<{ readonly toRunId: string | null }> }>(
        "GET",
        `/studio/v1/runs/${encodeURIComponent(id)}/trace-tree`,
      )
    ).askedRuns[0]!.toRunId!;
  const house = await askedBy(run.id);
  const ofHouse = await totalsOf(client, house);
  expect(ofHouse).toMatchObject({
    modelCalls: 2,
    asked: { runs: 1, modelCalls: 1, tokens: { total: 8 } },
  });
  expect(await totalsOf(client, await askedBy(house))).not.toHaveProperty("asked");

  const whole = await client.send<StudioThreadTotals>(
    "GET",
    `/studio/v1/threads/${encodeURIComponent(thread.id)}/totals`,
  );
  expect(whole).toMatchObject({
    turns: 1,
    modelCalls: 2,
    asked: { runs: 2, modelCalls: 3, tokens: { total: 96 } },
  });
  valid("StudioThreadTotals", whole);

  const now = Date.now(),
    query = (by: string) =>
      `/studio/v1/runs/analytics?since=${encodeURIComponent(new Date(now - 3_600_000).toISOString())}&until=${encodeURIComponent(new Date(now + 3_600_000).toISOString())}&bucket=hour${by}`;
  const { total, buckets } = await client.send<StudioRunAnalytics>("GET", query("&by=model"));
  expect(total).toMatchObject({ runs: 1, tokens: { total: 316 }, cost: { pricedCalls: 5 } });
  expect(total.cost.usd).toBeCloseTo(0.0577, 9);
  expect(
    buckets.flatMap(({ groups }) => groups.map(({ key, tokens }) => [key, tokens.total])).sort(),
  ).toEqual([
    ["desk-model", 220],
    ["house-model", 88],
    ["porter-model", 8],
  ]);
}, 60_000);

it("adds up asked agents' totals model by model, and none is none", () => {
  const part = (model: string, usd: number | null) => {
    const each = {
      tokens: { input: 1, output: 1, reasoning: 0, total: 2, reportedCalls: 1 },
      cost: {
        usd,
        pricedCalls: usd === null ? 0 : 1,
        unpriced:
          usd === null ? [{ model, calls: 1, reason: "no-price" as const, pricedNow: false }] : [],
      },
    };
    return {
      runs: 1,
      modelCalls: 1,
      toolCalls: 2,
      ...each,
      byModel: [{ model, calls: 1, ...each }],
    };
  };
  expect(sumAsked([])).toBeUndefined();
  const sum = sumAsked([part("a", 0.1), part("b", null), part("a", 0.2)])!;
  expect(sum).toMatchObject({
    runs: 3,
    modelCalls: 3,
    toolCalls: 6,
    tokens: { total: 6, reportedCalls: 3 },
    cost: { pricedCalls: 2, unpriced: [{ model: "b", calls: 1 }] },
  });
  expect(sum.cost.usd).toBe(0.3);
  expect(sum.byModel).toMatchObject([
    { model: "a", calls: 2, cost: { usd: 0.3 } },
    { model: "b", calls: 1, cost: { usd: null } },
  ]);
});

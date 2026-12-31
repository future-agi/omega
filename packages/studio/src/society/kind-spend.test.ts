// What a society run's totals say its members' model calls took, through the real entry kind, runner, dev store and
// totals route. Members are scripted; nothing is sent anywhere. Core forwards member calls only: the society's own
// role-bidding calls reach the model but not the totals.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createMockDecompositionProvider,
  knownModelPrice,
  modelCallPrice,
  type ModelProvider,
  type ModelUsage,
} from "@omega/core";
import {
  getRunTotals,
  studioCallCostUsd,
  StudioClient,
  studioSocietyFrameOfFrame,
  type StudioModeFrame,
  type StudioSocietyEntryDefinition,
} from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { societyEntryKind, STUDIO_SOCIETY_STEP } from "./kind.js";

const PRICED = "openai:gpt-6.3-astra";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function totalsOf(
  model: string,
  usage: ModelUsage | undefined,
  raw?: Record<string, unknown>,
) {
  let calls = 0;
  const response = () => ({
    content: "ANSWER",
    ...(usage === undefined ? {} : { usage }),
    ...(raw === undefined ? {} : { raw }),
  });
  const provider = {
    id: model,
    supports: ["text"],
    generate: async () => response(),
    async *stream(request) {
      if (JSON.stringify(request.messages).includes("Complete subtask")) calls += 1;
      yield { kind: "model.stream.completed", response: response() };
    },
  } as ModelProvider;
  const society: StudioSocietyEntryDefinition = {
    kind: "society",
    run: (_input, { runSociety }) =>
      runSociety(
        {
          goal: "Count",
          successCriteria: ["done"],
          budget: { steps: 3, depthRemaining: 0 },
          authorityScope: ["inspect"],
        },
        [{ id: "researcher", name: "Researcher", capabilities: "research inspect" }],
        { societyId: "count" },
        {
          maxWallClockMs: 20_000,
          runtimeOptions: {
            roleSource: "fixed",
            workerProvider: provider,
            decompositionProvider: createMockDecompositionProvider(
              ["first", "second"].map((id) => ({
                id,
                objective: `Do ${id}`,
                role: "researcher",
                dependsOn: [],
                successCriterion: `${id} is done`,
              })),
            ),
          },
        },
      ),
  } as StudioSocietyEntryDefinition;
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-society-spend-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const project: StudioProject = {
    name: "society-spend",
    root: dir,
    source: "manifest",
    secretValues: [],
    entries: [
      {
        id: "society",
        kind: "society",
        label: "Count",
        source: { module: "./society.ts", export: "society" },
        body: societyEntryKind.load(society, {
          module: { society },
          where: "./society.ts#society",
        }),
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
  const run = await client.run({ entry: "society", input: {} });
  expect(run.status).toBe("succeeded");
  // What the board adds up: the cost each finished task's frame carries.
  let boardUsd = 0;
  await client.streamRunModes(run.id, ["custom"], {
    lastEventId: "0",
    onFrame: (frame) => {
      if (frame.event !== "custom") return;
      const parsed = studioSocietyFrameOfFrame(JSON.parse(frame.data) as StudioModeFrame);
      if (parsed?.type === "event" && typeof parsed.metadata?.costUsd === "number")
        boardUsd += parsed.metadata.costUsd;
    },
  }).done;
  return { totals: await getRunTotals(client, run.id), calls, boardUsd };
}

describe("a society run's totals", () => {
  it("counts each member model call once, with its tokens and cost, on the society step", async () => {
    const { totals, calls } = await totalsOf(PRICED, {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      costUsd: 0.25,
    });
    expect(calls).toBe(2);
    expect(totals.modelCalls).toBe(calls);
    expect(totals.tokens).toMatchObject({
      input: 10 * calls,
      output: 5 * calls,
      total: 15 * calls,
      reportedCalls: calls,
    });
    expect(totals.cost).toMatchObject({ usd: 0.25 * calls, pricedCalls: calls, unpriced: [] });
    const step = totals.steps.find((row) => row.nodeId === STUDIO_SOCIETY_STEP)!;
    expect(step).toMatchObject({ modelCalls: calls, tokens: totals.tokens, cost: totals.cost });
    expect(totals.byModel).toEqual([
      { model: PRICED, calls, tokens: totals.tokens, cost: totals.cost },
    ]);
  }, 60_000);

  it.each([undefined, "priority"])(
    "prices a call that reports only tokens as the board does (service tier %s)",
    async (tier) => {
      const usage = { inputTokens: 1_000, outputTokens: 200, totalTokens: 1_200 };
      const { totals, calls, boardUsd } = await totalsOf(
        PRICED,
        usage,
        tier === undefined ? undefined : { service_tier: tier },
      );
      const price = modelCallPrice(knownModelPrice(PRICED)!, {
        ...(tier === undefined ? {} : { serviceTier: tier }),
        inputTokens: 1_000,
      });
      const each = studioCallCostUsd({ ...usage }, price)!;
      const standard = studioCallCostUsd(
        { ...usage },
        modelCallPrice(knownModelPrice(PRICED)!, { inputTokens: 1_000 }),
      )!;
      // The tier changes the price, so this case tells the two apart.
      if (tier !== undefined) expect(each).toBeGreaterThan(standard);
      expect(totals.cost).toMatchObject({ pricedCalls: calls, unpriced: [] });
      expect(totals.cost.usd).toBeCloseTo(each * calls, 10);
      expect(totals.cost.usd).toBeCloseTo(boardUsd, 10);
    },
    60_000,
  );

  it("leaves a call of a model without a price unpriced, never $0", async () => {
    const { totals, calls } = await totalsOf("house-model", {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });
    expect(totals.modelCalls).toBe(calls);
    expect(totals.cost).toMatchObject({
      usd: null,
      pricedCalls: 0,
      unpriced: [{ model: "house-model", calls, reason: "no-price" }],
    });
  }, 60_000);
});

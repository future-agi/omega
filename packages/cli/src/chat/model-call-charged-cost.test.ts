import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ChatCompletionsCompatibleProvider,
  createProviderFromModel,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { resetModelRegistryCache } from "../connect/model-registry-overlay.js";
import { ChatHardBudgetExceededError, createChatHardBudgetController } from "./hard-budget.js";
import { ModelCallAccount, type ModelCallRecord } from "./model-call-account.js";
import { priceModelCalls } from "./model-call-cost.js";
import { createModelCallMeter } from "./model-call-meter.js";
import { createSocietyRunBudget } from "../society/run-budget.js";
import { noteAddedProviderModel } from "./own-model-price.js";
import { CHAT_NO_LIST_PRICE, type ChatSessionCost, createChatSessionSpend } from "./turn-cost.js";

const request: ModelRequest = {
  agent: { id: "chat", name: "Chat", model: "fixture", instructions: "Answer." },
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  modalities: ["text"],
};
const UNLISTED = "example-lab/no-such-model";

/** OpenRouter against a local stand-in that reports `usage` fields beside the token counts, one set for each call. */
function openRouter(model: string, reported: readonly object[], added = false): ModelProvider {
  let sent = 0;
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    const usage = {
      prompt_tokens: 1000,
      completion_tokens: 10,
      total_tokens: 1010,
      ...reported[sent++],
    };
    const stream = (JSON.parse(String(init?.body)) as { stream?: boolean }).stream === true;
    if (!stream) {
      const message = { role: "assistant", content: "ok" };
      return Response.json({
        id: "r",
        model,
        choices: [{ index: 0, message, finish_reason: "stop" }],
        usage,
      });
    }
    const chunks = [
      { id: "r", model, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
      { id: "r", model, choices: [], usage },
    ];
    const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
    return new Response(`${body}data: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  };
  // A provider from `models.json` is built like this: it has the model as its id and declares no route.
  if (added)
    return new ChatCompletionsCompatibleProvider({
      id: model,
      model,
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "test-key",
      fetch,
    });
  return createProviderFromModel(`openrouter:${model}`, { apiKey: "test-key", env: {}, fetch });
}

async function send(provider: ModelProvider, how: "generate" | "stream"): Promise<void> {
  if (how === "generate") await provider.generate(request);
  else for await (const event of provider.stream!(request)) void event;
}

async function calls(
  provider: ModelProvider,
  count: number,
  how: "generate" | "stream",
  route?: ModelProvider["route"],
) {
  const account = new ModelCallAccount();
  const meter = createModelCallMeter({
    getContext: () => ({
      providerId: provider.id,
      model: provider.id,
      ...(route !== undefined ? { route } : {}),
    }),
  });
  const metered = meter.wrapProvider(provider);
  for (let i = 0; i < count; i += 1) await account.run(() => send(metered, how));
  return account;
}

/** What `omega society run --cost-budget-usd` counts for one call after another, when that spends its budget of `usd`. */
async function societyUsd(
  provider: ModelProvider,
  count: number,
  how: "generate" | "stream",
  usd: number,
) {
  const budget = createSocietyRunBudget({ costUsd: Math.max(0, usd - 1e-12) }, provider.id);
  const member = budget.wrap(provider);
  for (let i = 0; i < count; i += 1) await send(member, how).catch(() => undefined);
  return budget.stopped()?.used;
}

describe("a model without a list price on OpenRouter", () => {
  it.each(["generate", "stream"] as const)("costs what OpenRouter charged (%s)", async (how) => {
    const account = await calls(openRouter(UNLISTED, [{ cost: 0.25 }, { cost: 0.5 }]), 2, how);
    expect(priceModelCalls(account.calls)).toEqual({ usd: 0.75 });

    const cost: ChatSessionCost = { inputTokens: 0, outputTokens: 0, usd: 0, priced: false };
    const spend = createChatSessionSpend({ cost, getModel: () => UNLISTED });
    for (const call of account.calls as readonly ModelCallRecord[]) {
      const { providerId, model } = call;
      spend.add(call.usage, "compaction", { id: "btw", model, providerId });
    }
    expect(cost).toMatchObject({ usd: 0.75, priced: true });
    expect(cost.unpricedTurns).toBeUndefined();
  });

  it.each([
    ["one call reports no charge", [{ cost: 0.25 }, {}]],
    ["one call ran on the person's own key", [{ cost: 0.25 }, { cost: 0.01, is_byok: true }]],
  ])("has no price when %s", async (_case, reported) => {
    const account = await calls(openRouter(UNLISTED, reported), 2, "stream");
    expect(priceModelCalls(account.calls)).toEqual({
      unpricedReason: expect.stringContaining(CHAT_NO_LIST_PRICE),
    });
  });

  it("costs nothing when OpenRouter charged nothing", async () => {
    const account = await calls(openRouter(UNLISTED, [{ cost: 0 }]), 1, "stream");
    expect(priceModelCalls(account.calls)).toEqual({ usd: 0 });
  });

  it("is still refused under --max-budget-usd, before anything is sent", async () => {
    const provider = openRouter(UNLISTED, [{ cost: 0.25 }]);
    const cap = createChatHardBudgetController({
      budgetUsd: 1,
      getContext: () => ({ providerId: provider.id, model: provider.id }),
    });
    await expect(send(cap.wrapProvider(provider), "generate")).rejects.toBeInstanceOf(
      ChatHardBudgetExceededError,
    );
    expect(cap.spentUsd()).toBe(0);
  });
});

it("a model with a list price costs its list price", async () => {
  const model = "google/gemini-3.5-flash";
  const charged = await calls(openRouter(model, [{ cost: 0.25 }]), 1, "stream");
  const silent = await calls(openRouter(model, [{}]), 1, "stream");
  expect(priceModelCalls(charged.calls)).toEqual(priceModelCalls(silent.calls));
  expect(priceModelCalls(charged.calls).usd).toBeGreaterThan(0);
});
it("OpenRouter's charge counts call by call before the person's own price, and /cost and the cap agree", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "omega-charged-own-price-"));
  vi.stubEnv("OMEGA_HOME", home);
  try {
    const pricing = { input: 100, output: 1000 };
    const models = [{ provider: "openrouter", id: UNLISTED, pricing }];
    writeFileSync(path.join(home, "models.json"), JSON.stringify({ version: 1, models }));
    resetModelRegistryCache();
    const route = { providerId: "openrouter", endpointId: "api", modelId: UNLISTED };
    // The own price of one call here is $0.11.
    for (const [reported, usd] of [
      [[{ cost: 0.25 }], 0.25],
      [[{ cost: 0 }], 0],
      [[{}], 0.11],
      [[{ cost: 0.25 }, {}], 0.36],
      [[{}, { cost: 0.01 }], 0.12],
      // A normal call: the provider's part is inside the charge.
      [[{ cost: 0.25, is_byok: false, cost_details: { upstream_inference_cost: 0.25 } }], 0.25],
      [[{ cost: 0.25, is_byok: false, cost_details: { upstream_inference_cost: 0.3 } }], 0.25],
      // Without is_byok a provider's part below, equal to or little above the charge is inside it, up to twice the charge.
      [[{ cost: 0.25, cost_details: { upstream_inference_cost: 0.2 } }], 0.25],
      [[{ cost: 0.25, cost_details: { upstream_inference_cost: 0.25 } }], 0.25],
      [[{ cost: 0.25, cost_details: { upstream_inference_cost: 0.26 } }], 0.25],
      [[{ cost: 0.25, cost_details: { upstream_inference_cost: 0.5 } }], 0.25],
      [[{ cost: 0.25, cost_details: { upstream_inference_cost: 0.51 } }], 0.76],
      [[{ cost: 0.25, is_byok: false, cost_details: { upstream_inference_cost: 5 } }], 0.25],
      // On the person's own provider key: OpenRouter's fee and the provider's part, or the own price when that is not said.
      [[{ cost: 0.01, is_byok: true, cost_details: { upstream_inference_cost: 0.2 } }], 0.21],
      [[{ cost: 0.01, is_byok: true }], 0.12],
      [[{ cost: 0.01, is_byok: true, cost_details: { upstream_inference_cost: null } }], 0.12],
      [[{ cost: 0, is_byok: true, cost_details: { upstream_inference_cost: 0.2 } }], 0.2],
      [[{ cost: 0.01, is_byok: true }, { cost: 0.25 }], 0.37],
      [[{ cost: 0, cost_details: { upstream_inference_cost: 0.3 } }], 0.3],
      // OpenRouter's page has an answer in this form, without is_byok.
      [[{ cost: 0.95, cost_details: { upstream_inference_cost: 19 } }], 19.95],
    ] as const) {
      for (const how of ["generate", "stream"] as const) {
        const made = await calls(openRouter(UNLISTED, reported), reported.length, how, route);
        const cap = createChatHardBudgetController({
          budgetUsd: 100,
          getContext: () => ({ providerId: UNLISTED, model: UNLISTED, route }),
        });
        for (const call of made.calls) cap.recordCall(call, call);
        expect(priceModelCalls(made.calls).usd).toBeCloseTo(usd, 9);
        expect(cap.spentUsd()).toBeCloseTo(usd, 9);
        expect(
          await societyUsd(
            Object.assign(openRouter(UNLISTED, reported), { route }),
            reported.length,
            how,
            usd,
          ),
        ).toBeCloseTo(usd, 9);
      }
    }
    // The same at a provider the person added with OpenRouter's address, for a model another vendor lists.
    const model = "gpt-4o";
    const added = { baseUrl: "https://openrouter.ai/api/v1", auth: { env: "ROUTER_TWO_KEY" } };
    const file = {
      version: 1,
      providers: { "router-two": added },
      models: [{ provider: "router-two", id: model, pricing }],
    };
    writeFileSync(path.join(home, "models.json"), JSON.stringify(file));
    resetModelRegistryCache();
    noteAddedProviderModel("router-two", model);
    for (const [reported, usd] of [
      [[{ cost: 0.25 }], 0.25],
      [[{ cost: 0.01 }], 0.01],
      [[{}], 0.11],
      [[{ cost: 0.25 }, {}], 0.36],
      [[{ cost: 0.01, is_byok: true, cost_details: { upstream_inference_cost: 0.2 } }], 0.21],
      [[{ cost: 0.01, is_byok: true }], 0.12],
    ] as const) {
      for (const how of ["generate", "stream"] as const) {
        const context = { providerId: model, model };
        const made = await calls(openRouter(model, reported, true), reported.length, how);
        const cap = createChatHardBudgetController({ budgetUsd: 100, getContext: () => context });
        for (const call of made.calls) cap.recordCall(call, call);
        expect(priceModelCalls(made.calls).usd).toBeCloseTo(usd, 9);
        expect(cap.spentUsd()).toBeCloseTo(usd, 9);
        expect(
          await societyUsd(openRouter(model, reported, true), reported.length, how, usd),
        ).toBeCloseTo(usd, 9);
      }
    }
    // A model with a list price keeps it, and on the person's own key the fee comes on top.
    const listed = "google/gemini-3.5-flash";
    const usdOf = async (reported: object) =>
      priceModelCalls((await calls(openRouter(listed, [reported]), 1, "stream")).calls).usd!;
    const list = await usdOf({});
    expect(await usdOf({ cost: 0.25, is_byok: false })).toBeCloseTo(list, 9);
    expect(await usdOf({ cost: 0.01, is_byok: true })).toBeCloseTo(list + 0.01, 9);
  } finally {
    vi.unstubAllEnvs();
    resetModelRegistryCache();
    rmSync(home, { recursive: true, force: true });
  }
});

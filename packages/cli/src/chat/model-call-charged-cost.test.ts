import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createProviderFromModel, type ModelProvider, type ModelRequest } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { resetModelRegistryCache } from "../connect/model-registry-overlay.js";
import { ChatHardBudgetExceededError, createChatHardBudgetController } from "./hard-budget.js";
import { ModelCallAccount, type ModelCallRecord } from "./model-call-account.js";
import { priceModelCalls } from "./model-call-cost.js";
import { createModelCallMeter } from "./model-call-meter.js";
import {
  CHAT_NO_LIST_PRICE,
  type ChatSessionCost,
  createChatSessionSpend,
} from "./turn-cost.js";

const request: ModelRequest = {
  agent: { id: "chat", name: "Chat", model: "fixture", instructions: "Answer." },
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  modalities: ["text"],
};
const UNLISTED = "example-lab/no-such-model";

/** OpenRouter against a local stand-in that reports `usage` fields beside the token counts, one set for each call. */
function openRouter(model: string, reported: readonly object[]): ModelProvider {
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
it("OpenRouter's charge counts before the person's own price, which counts when no charge is reported", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "omega-charged-own-price-"));
  vi.stubEnv("OMEGA_HOME", home);
  try {
    const pricing = { input: 100, output: 1000 };
    const models = [{ provider: "openrouter", id: UNLISTED, pricing }];
    writeFileSync(path.join(home, "models.json"), JSON.stringify({ version: 1, models }));
    resetModelRegistryCache();
    const route = { providerId: "openrouter", endpointId: "api", modelId: UNLISTED };
    const charged = await calls(openRouter(UNLISTED, [{ cost: 0.25 }]), 1, "stream", route);
    const silent = await calls(openRouter(UNLISTED, [{}]), 1, "stream", route);
    const partly = await calls(openRouter(UNLISTED, [{ cost: 0.25 }, {}]), 2, "stream", route);
    expect(priceModelCalls(charged.calls)).toEqual({ usd: 0.25 });
    expect(priceModelCalls(silent.calls).usd).toBeCloseTo(0.11);
    expect(priceModelCalls(partly.calls).usd).toBeCloseTo(0.22);
  } finally {
    vi.unstubAllEnvs();
    resetModelRegistryCache();
    rmSync(home, { recursive: true, force: true });
  }
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadModelRegistry, resetModelRegistryCache } from "../connect/model-registry-overlay.js";
import { readGivenPricesWith } from "./turn-cost.js";
import { checkHardBudgetRoutePricing, createChatHardBudgetController } from "./hard-budget.js";
import { priceChatTurn } from "./turn-cost.js";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-no-price-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let home = "";
beforeEach(() => {
  home = mkdtempSync(path.join(scratch, "home-"));
  vi.stubEnv("OMEGA_HOME", home);
  readGivenPricesWith(loadModelRegistry); // as the chat does
  resetModelRegistryCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetModelRegistryCache();
});

type Route = NonNullable<ModelProvider["route"]>;
const at = (providerId: string, modelId: string, more: object = {}): Route =>
  ({ providerId, modelId, ...more }) as Route;
const check = (route: Route | undefined, model = "house-1") =>
  checkHardBudgetRoutePricing({
    budgetUsd: 5,
    providerId: model,
    model,
    ...(route === undefined ? {} : { route }),
  });
const refused = (route: Route | undefined, model?: string) => {
  const answer = check(route, model);
  if (answer.ok) throw new Error("it was not refused");
  return answer;
};
const give = (
  provider: string,
  id: string,
  pricing: object,
  file = path.join(home, "models.json"),
) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, models: [{ id, provider, pricing }] }));
};

describe("a cost limit for a model without a price", () => {
  it("says why, and how to give the price where that helps", () => {
    const { why, message } = refused(at("openai", "house-1"));
    expect(why).toEqual({
      sentence: "There is no price for house-1, so a cost limit cannot hold.",
      priceCommand:
        "omega models edit house-1 --provider openai --input-price <usd> --output-price <usd>",
    });
    expect(message).toMatch(/^omega chat did not start\. There is no price for house-1, /u);
    expect(message).toContain("start without --max-budget-usd");
    expect(message).toContain(why.priceCommand);
    // A name that a shell would read stands for itself in no command.
    expect(refused(at("openai", "x; rm -rf ~"), "x; rm -rf ~").why.priceCommand).toContain(
      "omega models edit MODEL --provider openai",
    );
  });

  it("names no price where none would count", () => {
    expect(refused(at("ollama", "qwen3:8b"), "qwen3:8b").why).toEqual({
      sentence: "Nobody bills qwen3:8b by the token here, so a cost limit has nothing to count.",
    });
    // A provider at an address of the person's own does not say its name.
    expect(refused(undefined).why.priceCommand).toContain(
      "omega models edit house-1 --provider PROVIDER ",
    );
  });

  it("in a chat that runs the call is refused with the same words, before it is sent", () => {
    const budget = createChatHardBudgetController({
      budgetUsd: 5,
      getContext: () => ({ providerId: "house-1", model: "house-1" }),
    });
    const pricing = { providerId: "house-1", model: "house-1", route: at("openai", "house-1") };
    expect(() => budget.beforeCall(pricing)).toThrow(
      /^There is no price for house-1, so a cost limit cannot hold\. No call was sent\. /u,
    );
    give("openai", "house-1", { input: 1, output: 2 });
    expect(() => budget.beforeCall(pricing)).not.toThrow(); // it counts from the next message on
  });
});

describe("the price that a person gave", () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadInputTokens: 400_000 };
  const cost = (provider: string, model: string) =>
    priceChatTurn({ providerId: model, model, route: at(provider, model), usage });

  it("counts for a model without a list price, cached tokens like the others", () => {
    expect(cost("openai", "house-1")).toEqual({ unpricedReason: "price unknown for this model" });
    give("openai", "house-1", { input: 1, output: 2 });
    expect(cost("openai", "house-1")).toEqual({ usd: 2 });
    expect(check(at("openai", "house-1"))).toEqual({ ok: true });
    expect(cost("openai", "house-2")?.usd).toBeUndefined();
    expect(cost("groq", "house-1")?.usd).toBeUndefined();
  });

  it("stops the chat at the limit", () => {
    give("openai", "house-1", { input: 1, output: 2 });
    const pricing = { providerId: "house-1", model: "house-1", route: at("openai", "house-1") };
    const budget = createChatHardBudgetController({ budgetUsd: 3, getContext: () => pricing });
    for (const spent of [2, 4]) {
      budget.beforeCall(pricing);
      budget.recordCall({ ...pricing, usage } as never, pricing);
      expect(budget.spentUsd()).toBe(spent);
    }
    expect(() => budget.beforeCall(pricing)).toThrow(/^Cost limit reached /u);
  });

  it.each([
    [{ input: 2, output: 0 }, 2],
    [{ input: 0, output: 2 }, 1],
  ])("stops it also where one of the two is 0: %o", (pricing, each) => {
    give("openai", "house-1", pricing);
    const call = { providerId: "house-1", model: "house-1", route: at("openai", "house-1") };
    expect(cost("openai", "house-1")).toEqual({ usd: each });
    const budget = createChatHardBudgetController({ budgetUsd: 5, getContext: () => call });
    let calls = 0;
    const send = () => {
      budget.beforeCall(call);
      budget.recordCall({ ...call, usage } as never, call);
      calls += 1;
    };
    expect(() => {
      while (calls < 50) send();
    }).toThrow(/^Cost limit reached /u);
    expect(calls).toBe(Math.ceil(5 / each));
  });

  it("counts for a provider at an address of one's own too, the dearer one of two", () => {
    const own = {
      "my-shop": { baseUrl: "http://127.0.0.1:9/v1" },
      "my-lab": { baseUrl: "http://127.0.0.1:8/v1" },
    };
    const models = [
      { id: "house-1", provider: "my-shop", pricing: { input: 1, output: 2 } },
      { id: "house-1", provider: "my-lab", pricing: { input: 3, output: 1 } },
      { id: "house-1", provider: "openai", pricing: { input: 9, output: 9 } },
    ];
    writeFileSync(
      path.join(home, "models.json"),
      JSON.stringify({ version: 1, providers: own, models }),
    );
    expect(priceChatTurn({ providerId: "house-1", model: "house-1", usage })).toEqual({ usd: 4 });
    expect(check(undefined)).toEqual({ ok: true });
  });

  it("is none when it is 0: a limit would never be reached", () => {
    give("openai", "house-1", { input: 0, output: 0 });
    expect(cost("openai", "house-1")).toEqual({ unpricedReason: "the price you gave is 0" });
    expect(refused(at("openai", "house-1")).message).toContain(
      "The price you gave for house-1 is 0, so a cost limit would never be reached.",
    );
  });

  it("does not take the place of a list price", () => {
    const listed = cost("openai", "gpt-6-luna");
    expect(listed?.usd).toBeGreaterThan(0);
    give("openai", "gpt-6-luna", { input: 0, output: 0 });
    expect(cost("openai", "gpt-6-luna")).toEqual(listed);
  });

  it("counts only from the person's own file: a folder cannot make the limit loose", () => {
    const folder = mkdtempSync(path.join(scratch, "folder-"));
    give("openai", "house-1", { input: 0, output: 0 }, path.join(folder, ".omega", "models.json"));
    vi.spyOn(process, "cwd").mockReturnValue(folder);
    expect(check(at("openai", "house-1")).ok).toBe(false);
    vi.restoreAllMocks();
  });
});

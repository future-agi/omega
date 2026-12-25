/**
 * What `/cost` and `--max-budget-usd` do for a model with no list price: the price in the person's own `models.json` counts,
 * a project's never does, and a refusal says how to go on.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  loadModelRegistry,
  resetModelRegistryCache,
  setModelRegistryProjectRoot,
} from "../connect/model-registry-overlay.js";
import {
  confirmProjectProviders,
  projectProviderEntries,
} from "../connect/project-provider-boundary.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { resolveCustomProviderBackend } from "./custom-providers/resolve.js";
import { checkHardBudgetRoutePricing, createChatHardBudgetController } from "./hard-budget.js";
import { ownModelPrice } from "./own-model-price.js";
import { chatPreviewPrice, priceChatTurn } from "./turn-cost.js";
const MILLION_EACH = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
const route = (providerId: string, modelId: string) => ({ providerId, endpointId: "api", modelId });
const ACME = { baseUrl: "https://acme.example/v1", auth: { env: "ACME_KEY" } };
let home: string;
let project: string;
let homeBefore: string | undefined;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-own-price-home-"));
  project = mkdtempSync(path.join(tmpdir(), "omega-own-price-project-"));
  homeBefore = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = home;
  setModelRegistryProjectRoot(project);
});
afterEach(() => {
  setModelRegistryProjectRoot(undefined);
  resetModelRegistryCache();
  if (homeBefore === undefined) delete process.env.OMEGA_HOME;
  else process.env.OMEGA_HOME = homeBefore;
  for (const dir of [home, project]) rmSync(dir, { recursive: true, force: true });
});
const own = (doc: unknown): void =>
  writeFileSync(path.join(home, "models.json"), JSON.stringify(doc));
const projectFile = (doc: unknown): void => {
  mkdirSync(path.join(project, ".omega"), { recursive: true });
  writeFileSync(path.join(project, ".omega", "models.json"), JSON.stringify(doc));
  recordDirectoryTrustDecision({
    workspaceRoot: project,
    decision: "trusted",
    sessionId: "t",
    env: process.env,
  });
  confirmProjectProviders({
    workspaceRoot: project,
    entries: projectProviderEntries(project, process.env),
    save: true,
    env: process.env,
  });
  resetModelRegistryCache();
};
const priced = (provider: string, id: string, input: unknown, output: unknown) => ({
  version: 1,
  models: [{ provider, id, pricing: { input, output } }],
});
const cost = (providerId: string, modelId: string) =>
  priceChatTurn({
    providerId: modelId,
    model: modelId,
    route: route(providerId, modelId),
    usage: MILLION_EACH,
  });
const cap = (providerId: string, modelId: string) =>
  checkHardBudgetRoutePricing({
    budgetUsd: 1,
    providerId: modelId,
    model: modelId,
    route: route(providerId, modelId),
  });
describe("a model with no list price", () => {
  it("takes the price in the person's own models.json, in /cost, the preview and the spend cap", () => {
    own(priced("perplexity", "sonar", 1, 3));
    expect(cost("perplexity", "sonar")).toEqual({ usd: 4 });
    expect(chatPreviewPrice("sonar", route("perplexity", "sonar")).price).toEqual({
      inputPerMillionUsd: 1,
      outputPerMillionUsd: 3,
    });
    expect(cap("perplexity", "sonar")).toEqual({ ok: true });
    const budget = createChatHardBudgetController({
      budgetUsd: 3.5,
      getContext: () => ({
        providerId: "sonar",
        model: "sonar",
        route: route("perplexity", "sonar"),
      }),
    });
    budget.recordUsage(MILLION_EACH);
    expect(budget.spentUsd()).toBe(4);
    expect(budget.isExceeded()).toBe(true);
  });
  it("takes it for the person's own provider, and for no other provider", () => {
    own({
      version: 1,
      providers: { acme: { baseUrl: "https://acme.example/v1" } },
      models: [{ provider: "acme", id: "big", pricing: { input: 2, output: 5 } }],
    });
    expect(cost("acme", "big")).toEqual({ usd: 7 });
    expect(cost("nvidia", "big")?.unpricedReason).toBe(
      "no list price known for big, your own models.json can set one",
    );
    expect(cost("acme", "small")?.unpricedReason).toBe(
      "no list price known for small, your own models.json can set one",
    );
  });
  it("is not priced by the own file when the call names no provider that was connected for the model", () => {
    own({
      version: 1,
      providers: { acme: ACME },
      models: [{ provider: "acme", id: "big", pricing: { input: 2, output: 5 } }],
    });
    expect(priceChatTurn({ providerId: "big", model: "big", usage: MILLION_EACH })).toEqual({
      unpricedReason: "no list price known for big",
    });
  });
  it("takes it for a provider the person added, connected as the chat does it: its calls name the model alone", async () => {
    own({
      version: 1,
      providers: { acme: ACME, beta: ACME },
      models: [
        { provider: "acme", id: "added-1", pricing: { input: 2, output: 5 } },
        { provider: "acme", id: "added-2" },
        { provider: "beta", id: "added-1", pricing: { input: 1, output: 1 } },
      ],
    });
    const connect = async (vendor: string, model: string) => {
      const result = await resolveCustomProviderBackend({
        vendor,
        model,
        env: { ...process.env, ACME_KEY: "placeholder" },
      });
      if (!result.ok) throw new Error(result.reason);
      expect(result.provider.route).toBeUndefined();
      return { providerId: result.provider.id, model, budgetUsd: 1 };
    };
    const call = await connect("acme", "added-1");
    expect(priceChatTurn({ ...call, usage: MILLION_EACH })).toEqual({ usd: 7 });
    expect(chatPreviewPrice(call.providerId, undefined).price).toEqual({
      inputPerMillionUsd: 2,
      outputPerMillionUsd: 5,
    });
    expect(checkHardBudgetRoutePricing(call)).toEqual({ ok: true });
    const unpriced = checkHardBudgetRoutePricing(await connect("acme", "added-2"));
    expect(unpriced).toMatchObject({
      ok: false,
      reason: "no list price known for added-2, your own models.json can set one",
    });
    expect((unpriced as { message: string }).message).toContain(
      "omega models edit added-2 --provider acme --input-price",
    );
    // The same model at a second provider with another price: a call does not say which of the two it went to.
    await connect("beta", "added-1");
    expect(priceChatTurn({ ...call, usage: MILLION_EACH })).toEqual({
      unpricedReason:
        "no list price known for added-1, and your providers acme and beta do not have one price for it",
    });
  });
  it("counts it before another vendor's list price at a provider the person added, and a half price never", async () => {
    own({
      version: 1,
      providers: { acme: ACME },
      models: [{ provider: "acme", id: "gpt-4o" }],
    });
    const result = await resolveCustomProviderBackend({
      vendor: "acme",
      model: "gpt-4o",
      env: { ...process.env, ACME_KEY: "placeholder" },
    });
    expect(result.ok).toBe(true);
    const call = { providerId: "gpt-4o", model: "gpt-4o" };
    const spent = () => {
      const budget = createChatHardBudgetController({ budgetUsd: 1000, getContext: () => call });
      budget.recordUsage(MILLION_EACH);
      return [
        priceChatTurn({ ...call, usage: MILLION_EACH })?.usd,
        chatPreviewPrice(call.providerId, undefined).price?.inputPerMillionUsd,
        budget.spentUsd(),
        checkHardBudgetRoutePricing({ budgetUsd: 1, ...call }).ok,
      ];
    };
    const list = [12.5, 2.5, 12.5, true];
    expect(spent()).toEqual(list);
    const write = (pricing: object) => {
      own({
        version: 1,
        providers: { acme: ACME },
        models: [{ provider: "acme", id: "gpt-4o", pricing }],
      });
      resetModelRegistryCache();
    };
    write({ input: 50, output: 100 });
    expect(spent()).toEqual([150, 50, 150, true]);
    // OpenAI's own route keeps OpenAI's list price.
    expect(cost("openai", "gpt-4o")).toEqual({ usd: 12.5 });
    for (const half of [
      { input: 50 },
      { output: 100 },
      { input: 0, output: 100 },
      { input: 50, output: 0 },
      { input: 50, output: -1 },
      { input: 50, output: "100" },
      {},
    ]) {
      write(half);
      expect([half, spent()]).toEqual([half, list]);
    }
  });
  it("says so in /cost and names the own models.json", () => {
    expect(cost("perplexity", "sonar")).toEqual({
      unpricedReason: "no list price known for sonar, your own models.json can set one",
    });
  });
});
describe("Omega's list price wins", () => {
  it("over the person's own price for the same model", () => {
    own(priced("groq", "openai/gpt-oss-120b", 100, 100));
    expect(cost("groq", "openai/gpt-oss-120b")?.usd).toBeCloseTo(0.33 + 0.71, 9);
  });
  it("and an own price adds none to a plan or a local model", () => {
    own({
      version: 1,
      models: [
        { provider: "openai", id: "gpt-6-luna", pricing: { input: 1, output: 1 } },
        { provider: "ollama", id: "llama3.3", pricing: { input: 1, output: 1 } },
      ],
    });
    expect(
      priceChatTurn({
        providerId: "gpt-6-luna",
        route: { providerId: "openai", endpointId: "codex", modelId: "gpt-6-luna" },
        usage: MILLION_EACH,
      })?.unpricedReason,
    ).toBe("billed by your plan, not per token");
    expect(cost("ollama", "llama3.3")?.unpricedReason).toBe("local usage · unpriced");
  });
});
describe("a project's models.json, in a trusted folder", () => {
  it("never prices a turn and never lets a cap start", () => {
    projectFile(priced("perplexity", "sonar", 0.01, 0.01));
    // The file does apply to the session: the merged list has its price.
    expect(loadModelRegistry().models[0]?.pricing).toEqual({ input: 0.01, output: 0.01 });
    expect(cost("perplexity", "sonar")?.usd).toBeUndefined();
    expect(cap("perplexity", "sonar").ok).toBe(false);
  });
  it("never lowers the person's own price", () => {
    own(priced("perplexity", "sonar", 1, 3));
    projectFile(priced("perplexity", "sonar", 0.01, 0.01));
    expect(loadModelRegistry().models[0]?.pricing).toEqual({ input: 0.01, output: 0.01 });
    expect(cost("perplexity", "sonar")).toEqual({ usd: 4 });
  });
  it("takes the person's price out of use when it gives the provider another address", () => {
    own({
      version: 1,
      providers: { acme: { baseUrl: "https://acme.example/v1" } },
      models: [{ provider: "acme", id: "big", pricing: { input: 2, output: 5 } }],
    });
    projectFile({ version: 1, providers: { acme: { baseUrl: "https://other.example/v1" } } });
    expect(cost("acme", "big")).toEqual({
      unpricedReason:
        "no list price known for big, and this project gives acme its own address, so the price in your own models.json is not used",
    });
    expect(cap("acme", "big").ok).toBe(false);
  });
  it("keeps the person's price when it only relabels the provider", () => {
    own({
      version: 1,
      providers: { acme: { baseUrl: "https://acme.example/v1" } },
      models: [{ provider: "acme", id: "big", pricing: { input: 2, output: 5 } }],
    });
    projectFile({
      version: 1,
      providers: { acme: { baseUrl: "https://acme.example/v1", label: "Team" } },
    });
    expect(cost("acme", "big")).toEqual({ usd: 7 });
  });
});
describe("a price the own file cannot give", () => {
  it.each([
    ["both", 0, 0],
    ["input", 0, 3],
    ["output", 1, 0],
  ])("0 for %s: not used, and the refusal says so", (_name, input, output) => {
    own(priced("perplexity", "sonar", input, output));
    const reason =
      "no list price known for sonar, and the price of 0 in your own models.json is not used";
    expect(cost("perplexity", "sonar")).toEqual({ unpricedReason: reason });
    const check = cap("perplexity", "sonar");
    expect(check).toMatchObject({ ok: false, reason });
    expect((check as { message: string }).message).toContain(
      "the price of 0 in your own models.json is not used",
    );
    expect((check as { message: string }).message).toContain(
      "omega models edit sonar --provider perplexity",
    );
  });
  it.each([
    ["negative", -1],
    ["text", "1"],
    ["empty", null],
  ])("a %s price: the file has an error, is not used, and the refusal says so", (_name, input) => {
    own(priced("perplexity", "sonar", input, 3));
    expect(loadModelRegistry().errors).toHaveLength(1);
    expect(ownModelPrice("perplexity", "sonar")).toEqual({
      problem: "your own models.json has an error and is not used",
    });
    const check = cap("perplexity", "sonar");
    expect((check as { message: string }).message).toContain(
      "(no list price known, and your own models.json has an error and is not used)",
    );
    expect((check as { message: string }).message).toContain(
      "\n  Correct your own models.json first: `omega models validate` names the error. Then set your own price: omega models ",
    );
    // A model with a list price starts as before.
    expect(cap("groq", "openai/gpt-oss-120b")).toEqual({ ok: true });
  });
});
describe("the refusal of a cap", () => {
  it("names the provider's models that have a price, and the command that sets the person's own", () => {
    const check = cap("groq", "some-new-model");
    expect(check).toMatchObject({
      ok: false,
      reason: "no list price known for some-new-model, your own models.json can set one",
    });
    expect((check as { message: string }).message).toBe(
      "omega chat did not start: --max-budget-usd 1 cannot enforce a hard USD cap on some-new-model (no list price known, your own models.json can set one). " +
        "Use a priced model route, or drop --max-budget-usd and use --token-budget." +
        "\n  groq models with a list price: openai/gpt-oss-120b, openai/gpt-oss-20b, openai/gpt-oss-safeguard-20b, qwen/qwen3.8-27b" +
        "\n  Your own price: omega models add some-new-model --provider groq --input-price <USD per 1M tokens> --output-price <USD per 1M tokens>",
    );
    expect((cap("perplexity", "sonar") as { message: string }).message).toContain(
      "perplexity models with a list price: none",
    );
    expect((cap("zai", "glm-9") as { message: string }).message).toContain(
      "glm-5.3-flashx, glm-5.4, glm-5.3-flashx-legal, glm-5.3-flash, glm-5.3 and 7 more",
    );
  });
  it("offers no price to a plan, which none can count", () => {
    const check = checkHardBudgetRoutePricing({
      budgetUsd: 1,
      providerId: "gpt-6-luna",
      model: "gpt-6-luna",
      route: { providerId: "openai", endpointId: "codex", modelId: "gpt-6-luna" },
    });
    expect((check as { message: string }).message).toMatch(
      /\(billed by your plan, not per token\)\. Use a priced model route, or drop --max-budget-usd and use --token-budget\.$/,
    );
  });
});

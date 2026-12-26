import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  AnthropicMessagesProvider,
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claudeOutputLimit, claudeOutputOptions } from "./claude-output-limit.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-claude-limit-"));
  mkdirSync(path.join(home, ".omega"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
  vi.stubEnv("OMEGA_ANTHROPIC_ADAPTIVE_MAX_TOKENS", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const set = (tokens: number | string) => ({ OMEGA_MAX_OUTPUT_TOKENS: String(tokens) });
const inFile = (id: string, maxOutputTokens: number) =>
  writeFileSync(
    path.join(home, ".omega", "models.json"),
    JSON.stringify({ version: 1, models: [{ id, provider: "anthropic", maxOutputTokens }] }),
  );

/** What each call of a Claude model asks for; `most` is what the service takes, as Anthropic words its refusal. */
function claude(model: string, env: Record<string, string>, most = Number.POSITIVE_INFINITY) {
  const asked: number[] = [];
  const service = (async (_url: unknown, init: RequestInit) => {
    const { max_tokens } = JSON.parse(String(init.body)) as { max_tokens: number };
    asked.push(max_tokens);
    return max_tokens > most
      ? Response.json(
          {
            type: "error",
            error: {
              type: "invalid_request_error",
              message: `max_tokens: ${max_tokens} > ${most}, which is the maximum allowed number of output tokens for ${model}`,
            },
          },
          { status: 400 },
        )
      : Response.json({ content: [{ type: "text", text: "Hello." }], stop_reason: "end_turn" });
  }) as typeof fetch;
  const provider = new AnthropicMessagesProvider({
    id: model,
    model,
    authMode: "apiKey",
    token: () => "a-made-up-key",
    fetch: service,
    ...claudeOutputOptions(model, env, () => service),
  });
  const ask = (request: Partial<ModelRequest> = {}, by = provider as ModelProvider) =>
    by.generate({
      agent: { id: "a", name: "A", instructions: "Answer.", model },
      messages: [{ role: "user", content: "Hello" }],
      tools: [],
      modalities: ["text"],
      ...request,
    });
  return { ask, asked, provider };
}

describe("a person's limit for the answers of Claude", () => {
  it.each([
    ["claude-opus-4-1", 32_000],
    ["claude-opus-4-1-20250805", 32_000],
    ["claude-opus-4-20250514", 32_000],
    ["claude-opus-4-0", 32_000],
    ["claude-sonnet-4@20250514", 64_000],
    ["claude-haiku-4-5", 64_000],
    ["claude-haiku-4-5-20251001", 64_000],
    ["anthropic/claude-sonnet-4.5", 64_000],
    ["claude-opus-4-6", 128_000],
    ["claude-opus-5", 128_000],
    ["claude-opus-5-6", 128_000],
    ["claude-fable-5-2", 128_000],
  ])("%s writes at most %i tokens", (model, most) => {
    expect(claudeOutputLimit(model, set(400_000))).toEqual({ tokens: most, lowered: true });
    expect(claudeOutputLimit(model, set(most))).toEqual({ tokens: most, lowered: false });
    expect(claudeOutputLimit(model, set(9_000))).toEqual({ tokens: 9_000, lowered: false });
  });

  it("is the option, else the number in models.json, else none", () => {
    expect(claudeOutputLimit("claude-opus-5-6", {})).toBeUndefined();
    expect(claudeOutputLimit("claude-opus-5-6", set("off"))).toBeUndefined();
    inFile("claude-opus-5-6", 50_000);
    expect(claudeOutputLimit("claude-opus-5-6", {})?.tokens).toBe(50_000);
    expect(claudeOutputLimit("claude-opus-5-6", set(70_000))?.tokens).toBe(70_000);
    expect(claudeOutputLimit("claude-opus-5-5", {})).toBeUndefined();
  });

  it.each<[string, string, Record<string, string>, Partial<ModelRequest>, number]>([
    ["no number", "claude-opus-5-6", {}, {}, 32_000],
    ["no number, a model that thinks when asked", "claude-haiku-4-5", {}, {}, 4_096],
    ["more than Omega asks for", "claude-opus-5-6", set(64_000), {}, 64_000],
    ["the same, thinking set", "claude-opus-4-8", set(64_000), { reasoningEffort: "high" }, 64_000],
    ["more than the model writes", "claude-opus-5-6", set(400_000), {}, 128_000],
    ["a model that thinks when asked", "claude-haiku-4-5", set(16_000), {}, 16_000],
    [
      "less, in a chat's own turn",
      "claude-opus-5-6",
      set(9_000),
      { maxOutputTokens: 9_000 },
      9_000,
    ],
    ["less, in another call, such as a summary", "claude-opus-5-6", set(9_000), {}, 32_000],
    ["a budget that leaves less", "claude-opus-5-6", set(64_000), { maxOutputTokens: 700 }, 700],
  ])("asks for the right length: %s", async (_name, model, env, request, tokens) => {
    const { ask, asked } = claude(model, env);
    await ask(request);
    expect(asked).toEqual([tokens]);
  });

  it("a budget reserves what is asked for, and still lowers it when little is left", async () => {
    const under = async (env: Record<string, string>, maxRunUsd: number) => {
      const { ask, asked, provider } = claude("claude-opus-5-6", env);
      const reserved: number[] = [];
      const price = { inputPerMillionUsd: 0.01, outputPerMillionUsd: 20 };
      const ledger = createSpendBudgetLedger({
        policy: { mode: "block", maxRunUsd, priceTable: { "claude-opus-5-6": price } },
        onReserve: ({ estimate }) => void reserved.push(estimate.reservedOutputTokens),
      });
      await ask({}, createSpendBudgetedModelProvider(provider, ledger)).catch(() => undefined);
      expect(asked).toEqual(reserved);
      return asked[0];
    };
    expect(await under({}, 100)).toBe(32_000);
    expect(await under(set(64_000), 100)).toBe(64_000);
    expect(await under(set(64_000), 0.1)).toBeLessThan(5_000);
  });

  it("a model the list does not know gets the number, and what the service names after it was refused", async () => {
    const taken = claude("claude-opus-9", set(200_000));
    await taken.ask();
    expect(taken.asked).toEqual([200_000]);
    const { ask, asked } = claude("claude-opus-9-1", set(200_000), 90_000);
    expect((await ask()).content).toBe("Hello.");
    await ask();
    await ask({ maxOutputTokens: 700 });
    expect(asked).toEqual([200_000, 90_000, 90_000, 700]);
    expect(claudeOutputLimit("claude-opus-9-1", set(200_000))).toEqual({
      tokens: 90_000,
      lowered: true,
    });
  });

  /** What goes out when the service refuses more than `most` tokens, with `status` and `message`. */
  async function refusing(
    body: { readonly model: string; readonly max_tokens: number; readonly thinking?: object },
    most: number,
    message: string,
    status = 400,
  ) {
    const asked: number[] = [];
    const service = (async (_url: unknown, init: RequestInit) => {
      const { max_tokens } = JSON.parse(String(init.body)) as { max_tokens: number };
      asked.push(max_tokens);
      return max_tokens > most
        ? Response.json(
            { type: "error", error: { type: "invalid_request_error", message } },
            { status },
          )
        : Response.json({ content: [] });
    }) as typeof fetch;
    const guarded = claudeOutputOptions(body.model, set(100_000), () => service).fetch ?? service;
    const init = { method: "POST", body: JSON.stringify({ ...body, messages: [] }) };
    const response = await guarded("https://api.anthropic.com/v1/messages", init);
    return { asked, status: response.status, text: await response.text() };
  }

  it.each([
    [
      "no room",
      "input length and `max_tokens` exceed context limit: 150000 + 100000 > 200000",
      400,
    ],
    ["other words", "the requested answer is too long for this model", 400],
    ["another number", "max_tokens: this request has too many images, at most 20 are allowed", 400],
    ["no words", "invalid request", 400],
    ["another status", "Unprocessable Entity", 422],
  ])(
    "a refusal without the number (%s) asks for what it is without one",
    async (_name, message, status) => {
      const ask = (model: string, thinking?: object) =>
        refusing(
          { model, max_tokens: 100_000, ...(thinking ? { thinking } : {}) },
          50_000,
          message,
          status,
        );
      const adaptive = { type: "adaptive" };
      const asked = [
        await ask("claude-opus-5-6"),
        await ask("claude-opus-4-8", adaptive),
        await ask("claude-next-9", adaptive),
        await ask("claude-next-9"),
        await ask("claude-opus-4-6", { type: "enabled", budget_tokens: 10_000 }),
      ];
      expect(asked.map((one) => one.status)).toEqual([200, 200, 200, 200, 200]);
      expect(asked.map((one) => one.asked[1])).toEqual([32_000, 32_000, 32_000, 4_096, 18_192]);
    },
  );

  it.each([
    ["max_tokens is too large: 100000. This model supports at most 50000 completion tokens"],
    ["max_tokens is too large. This model supports at most 50,000 tokens"],
    ["Invalid max_tokens value, the valid range of max_tokens is [1, 50000]"],
    ["The maximum tokens you requested exceeds the model limit of 50000. Try again"],
  ])("the most that a server names in its own words is asked for: %s", async (message) => {
    const model = `claude-next-${message.length}`; // what one model named is kept for the next calls
    const first = await refusing({ model, max_tokens: 100_000 }, 50_000, message);
    const next = await refusing({ model, max_tokens: 100_000 }, 50_000, message);
    expect([first.asked, next.asked]).toEqual([[100_000, 50_000], [50_000]]);
  });

  it("a call whose answer a guard turned down was paid, and is not made again", async () => {
    for (const message of ["Output blocked by guardrail", "Violated content_filter policy"]) {
      const turned = await refusing({ model: "claude-opus-5-6", max_tokens: 100_000 }, 0, message);
      expect(turned).toMatchObject({ asked: [100_000], status: 400 });
      expect(turned.text).toContain(message);
    }
  });

  it("a second refusal stands, and a call with no more than that is not made again", async () => {
    const message = "messages: at least one message is required";
    const more = await refusing({ model: "claude-opus-5-6", max_tokens: 100_000 }, 0, message);
    expect(more).toMatchObject({ asked: [100_000, 32_000], status: 400 });
    expect(more.text).toContain(message);
    const less = await refusing({ model: "claude-opus-5-6", max_tokens: 9_000 }, 0, message);
    expect(less).toMatchObject({ asked: [9_000], status: 400 });
    expect(less.text).toContain(message);
  });
});

import { describe, expect, it } from "vitest";
import { createAzureOpenAIProvider } from "./azure-openai.js";
import { imageContextTokens, responsesImageTokenUpperBound } from "./image-token-bound.js";
import { ChatCompletionsCompatibleProvider, StructuredResponsesProvider } from "./models.js";
import { imageCounter, learnImageCosts } from "./request-image-tokens.js";
import { createSpendBudgetedModelProvider, createSpendBudgetLedger } from "./spend-budget.js";
import type { ContentPart, Message, ModelProvider, ModelRequest } from "./types.js";
import { createWatsonxChatProvider } from "./watsonx-chat.js";

/** The head of a PNG of this size, and some data. */
function image(width = 1280, height = 800): ContentPart {
  const file = Buffer.alloc(3_000, 7);
  file.write("\x89PNG\r\n\x1a\n", 0, "latin1");
  file.writeUInt32BE(13, 8);
  file.write("IHDR", 12, "latin1");
  file.writeUInt32BE(width, 16);
  file.writeUInt32BE(height, 20);
  return { type: "image", mimeType: "image/png", data: file.toString("base64") };
}

const DEAREST = responsesImageTokenUpperBound({ width: 1280, height: 800 });
const request = (...parts: ContentPart[]): ModelRequest => ({
  agent: { id: "a", name: "a", instructions: "", model: "m" },
  messages: [{ role: "user", content: [{ type: "text", text: "Look." }, ...parts] }],
  tools: [],
  modalities: ["text", "image"],
});
const images = (count: number, width?: number, height?: number): ContentPart[] =>
  Array.from({ length: count }, () => image(width, height));

/** A chat under a token limit: `ask` sends a request that the provider answers with `reported` input tokens, and says what was held for it. */
function chat(make: (fetch: typeof globalThis.fetch) => ModelProvider) {
  let reported: number | undefined = 0;
  let model: string | undefined;
  const answer: typeof globalThis.fetch = async (_url, init) => {
    if (reported === undefined) return new Response("no", { status: 400 });
    const usage = { prompt_tokens: reported, completion_tokens: 5, total_tokens: reported + 5 };
    if (!String(init?.body).includes('"input"'))
      return Response.json({
        ...(model !== undefined ? { model } : {}),
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage,
      });
    return Response.json({
      id: "r",
      status: "completed",
      output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
      ],
      usage: { input_tokens: reported, output_tokens: 5, total_tokens: reported + 5 },
    });
  };
  const physical = make(answer);
  const held: number[] = [];
  const provider = createSpendBudgetedModelProvider(
    physical,
    createSpendBudgetLedger({
      policy: {
        maxRunTokens: 100_000_000,
        reserveOutputTokens: 10,
        priceTable: { p: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } },
      },
      onReserve: (reservation) => {
        held.push(reservation.estimate.inputTokens);
      },
    }),
  );
  return {
    physical,
    /** The model that the next answers name. */
    name: (id: string): void => {
      model = id;
    },
    ask: async (tokens: number | undefined, ...parts: ContentPart[]): Promise<number> => {
      reported = tokens;
      await provider.generate(request(...parts)).catch(() => undefined);
      return held.at(-1)!;
    },
  };
}
const gateway =
  (model: string, extra: object = {}) =>
  (fetch: typeof globalThis.fetch): ModelProvider =>
    new ChatCompletionsCompatibleProvider({
      id: "p",
      model,
      baseUrl: "https://gateway.example.test/v1",
      apiKey: "k",
      fetch,
      ...extra,
    });

describe("a limit learns from the provider's numbers what an image costs", () => {
  it("a model without a rule: from the dearest count down to the most an image can have cost, each answer nearer", async () => {
    const { ask } = chat(gateway("x-ai/grok-4.7"));
    const text = await ask(20);
    // The dearest known, before any answer about this size.
    expect(await ask(3_000, image())).toBe(text + DEAREST + (await jsonOf(1)));
    const second = await ask(4_400, ...images(2));
    expect(second).toBe(text + 2 * 3_000 + (await jsonOf(2)));
    // 4,400 for two images: 2,200 for one at most.
    expect(await ask(60_000, ...images(10))).toBe(text + 10 * 2_200 + (await jsonOf(10)));
  });

  it("a proof holds for requests with as many images or more, since some models make each one smaller then", async () => {
    const { ask } = chat(gateway("x-ai/grok-4.7"));
    const text = await ask(20);
    await ask(30_000, ...images(10));
    // 3,000 for one of ten images says nothing about one of two.
    expect(await ask(8_000, ...images(2))).toBe(text + 2 * DEAREST + (await jsonOf(2)));
    expect(await ask(8_000, ...images(2))).toBe(text + 2 * 4_000 + (await jsonOf(2)));
    expect(await ask(35_000, ...images(9))).toBe(text + 9 * 4_000 + (await jsonOf(9)));
    expect(await ask(30_000, ...images(12))).toBe(text + 12 * 3_000 + (await jsonOf(12)));
    // Other images count too: ten in all.
    expect(await ask(30_000, ...images(2), ...images(8, 1024, 768))).toBe(
      text +
        2 * 3_000 +
        8 * responsesImageTokenUpperBound({ width: 1024, height: 768 }) +
        (await jsonOf(10)),
    );
  });

  it("keeps the dearest count for good when an answer shows more than was held: not always the same model answers", async () => {
    const { ask } = chat(gateway("x-ai/grok-4.7"));
    const text = await ask(20);
    await ask(3_000, ...images(2));
    await ask(50_000, ...images(10));
    for (let i = 0; i < 3; i += 1)
      expect(await ask(3_000, ...images(2))).toBe(text + 2 * DEAREST + (await jsonOf(2)));
  });

  it("keeps the dearest count for good when an answer names another model, before one is paid too low", async () => {
    const { ask, name } = chat(gateway("model-router"));
    const text = await ask(20);
    name("gpt-4.1-2025-04-14");
    await ask(2_500, ...images(2));
    expect(await ask(2_500, ...images(2))).toBe(text + 2 * 1_792 + (await jsonOf(2)));
    // A text-only call goes to another model.
    name("gpt-4o-mini-2024-07-18");
    await ask(20);
    name("gpt-4.1-2025-04-14");
    for (let i = 0; i < 3; i += 1)
      expect(await ask(2_500, ...images(2))).toBe(text + 2 * DEAREST + (await jsonOf(2)));
  });

  it("does not believe a report below what models charge, and never holds more than the dearest one", async () => {
    const { ask } = chat(gateway("x-ai/grok-4.7"));
    const text = await ask(20);
    await ask(90, image());
    expect(await ask(90, image())).toBe(text + 1_792 + (await jsonOf(1)));
    await ask(90, image(4_000, 3_000));
    expect(await ask(9_000_000, image(4_000, 3_000))).toBe(
      text + imageContextTokens({ width: 4_000, height: 3_000 }) + (await jsonOf(1)),
    );
    expect(await ask(20, image())).toBe(text + DEAREST + (await jsonOf(1)));
  });

  it("learns for one size and detail at a time, and nothing from an image by address, a failed call or a call without a report", async () => {
    const { ask } = chat(gateway("x-ai/grok-4.7"));
    const text = await ask(20);
    await ask(undefined, image());
    await ask(0, image());
    expect(await ask(3_000, image())).toBe(text + DEAREST + (await jsonOf(1)));
    expect(await ask(3_000, image(1024, 768))).toBe(
      text + responsesImageTokenUpperBound({ width: 1024, height: 768 }) + (await jsonOf(1)),
    );
    const remote: ContentPart = { type: "image", url: "https://example.test/a.png" };
    const before = await ask(3_000, remote);
    expect(await ask(3_000, remote)).toBe(before);
  });

  it("keeps the levels of detail apart that go to the provider", async () => {
    const { ask } = chat(gateway("x-ai/grok-4.7", { imageDetailPolicy: "standard" }));
    const low: ContentPart = { ...image(), imageDetail: "low" };
    await ask(3_000, low);
    expect(await ask(3_000, low)).toBeLessThan(3_000 + 300);
    expect(await ask(3_000, { ...image(), imageDetail: "high" })).toBeGreaterThan(DEAREST);
  });

  it("a model with a rule: an answer above what was held refutes the rule, and then the answers count, never less than the rule", async () => {
    for (const model of ["openai/gpt-6.3-astra", "anthropic/claude-opus-5.6"]) {
      const { ask } = chat(gateway(model));
      const first = await ask(20_000, ...images(4));
      expect(first, model).toBeLessThan(20_000);
      // 20,000 for four images: at most 5,000 for one.
      const third = await ask(20_000, ...images(4));
      expect(third, model).toBeGreaterThanOrEqual(20_000);
      expect(third, model).toBeLessThan(20_000 + 600);
      expect(await ask(25_000, ...images(5)), model).toBeGreaterThanOrEqual(25_000);
      // Another size was not in any answer yet.
      expect(await ask(900, image(1024, 768)), model).toBeGreaterThan(
        responsesImageTokenUpperBound({ width: 1024, height: 768 }),
      );
      await ask(100, ...images(4));
      expect(await ask(100, ...images(4)), model).toBeGreaterThanOrEqual(first);
      // The proofs are refuted as well: not always the same model answers.
      await ask(140_000, ...images(4));
      for (let i = 0; i < 3; i += 1)
        expect(await ask(6_000, ...images(4)), model).toBeGreaterThan(4 * DEAREST);
    }
  });

  it("keeps the dearest count when a call held before it came is answered after it, as in a team", () => {
    const owner = {},
      size = { width: 1280, height: 800 };
    const hold = (request: object): number => {
      const counter = imageCounter(["gpt-4.1"], owner, request);
      for (let i = 0; i < 6; i += 1) counter.count(size);
      return 200 + counter.tokens();
    };
    const first = {},
      second = {};
    const held = hold(first);
    expect(hold(second)).toBe(held);
    learnImageCosts(owner, first, held, 221_300, undefined);
    expect(hold({})).toBe(200 + 6 * DEAREST);
    learnImageCosts(owner, second, held, 10_400, undefined);
    expect(hold({})).toBe(200 + 6 * DEAREST);
  });

  it("does not take a gateway's own prompt beside a small image for the image's cost", async () => {
    const { ask } = chat(gateway("anthropic/claude-opus-5.6"));
    const first = await ask(1_000, image(32, 32));
    expect(first).toBeLessThan(400);
    // The same request again: covered, with what was missing.
    expect(await ask(1_000, image(32, 32))).toBe(1_000);
    const four = await ask(6_000, ...images(4));
    expect(four).toBeGreaterThanOrEqual(4 * 1_334 + 1_000 - first);
    expect(four).toBeLessThan(4 * 1_334 + 1_000 + 600);
    // Screenshots that really cost more, 5,000 each, are seen at once.
    await ask(20_700, ...images(4));
    expect(await ask(20_700, ...images(4))).toBeGreaterThanOrEqual(20_700);
  });

  it("sees dearer images beside much text after two calls, also when every request adds some", async () => {
    // A gateway that calls GPT-4o mini "gpt-4.1": 36,835 tokens for a screenshot in place of 1,105.
    const { ask } = chat(gateway("openai/gpt-4.1"));
    const text: ContentPart = { type: "text", text: "word ".repeat(20_000) };
    const paid = (count: number): number => 20_000 + count * 36_835;
    const missing: number[] = [];
    for (let count = 2; count <= 16; count += 2)
      missing.push(paid(count) - (await ask(paid(count), text, ...images(count))));
    expect(missing[0]).toBeLessThan(0);
    expect(missing.filter((tokens) => tokens > 0).length).toBeLessThanOrEqual(2);
    expect(Math.max(...missing.slice(3))).toBeLessThan(0);
  });

  it("another chat, with a provider of its own, starts from the beginning", async () => {
    const first = chat(gateway("x-ai/grok-4.7"));
    await first.ask(3_000, image());
    const second = chat(gateway("x-ai/grok-4.7"));
    expect(await second.ask(3_000, image())).toBeGreaterThan(DEAREST);
    expect(await first.ask(3_000, image())).toBeLessThan(3_000 + 300);
  });

  it("the providers that send through another one learn too, and so does the Responses provider", async () => {
    const routes: Record<string, (fetch: typeof globalThis.fetch) => ModelProvider> = {
      azure: (fetch) =>
        createAzureOpenAIProvider({
          id: "p",
          deployment: "gpt-4o",
          endpoint: "https://team.openai.azure.com",
          apiKey: "k",
          fetch,
        }),
      watsonx: (fetch) =>
        createWatsonxChatProvider({
          id: "p",
          model: "meta-llama/llama-4",
          projectId: "x",
          baseUrl: "https://us-south.ml.cloud.ibm.com",
          token: async () => "t",
          fetch,
        }),
      responses: (fetch) =>
        new StructuredResponsesProvider({
          id: "p",
          model: "grok-4.7",
          baseUrl: "https://api.example.test/v1",
          fetch,
        }),
    };
    for (const [name, make] of Object.entries(routes)) {
      const { ask } = chat(make);
      expect(await ask(3_000, image()), name).toBeGreaterThan(DEAREST);
      expect(await ask(3_000, image()), name).toBeLessThan(3_000 + 1_000);
    }
  });

  it("learns nothing where another model may answer the next time", async () => {
    for (const [model, openRouter] of [
      ["x-ai/grok-4.7", { models: ["house/one"] }],
      ["x-ai/grok-4.7", { preset: "mine" }],
      ["openrouter/free", {}],
      ["openrouter/auto", {}],
    ] as const) {
      const { physical } = chat(
        gateway(model, { id: "openrouter:x", baseUrl: "https://openrouter.ai/api/v1", openRouter }),
      );
      const bound = (): number =>
        physical.hardBudget!.estimateInputTokens(asked, { requiresUsdPricing: false });
      const asked = request(image());
      const before = bound();
      const ledger = createSpendBudgetLedger({
        policy: { maxRunTokens: 100_000_000, reserveOutputTokens: 10 },
      });
      const free: ModelProvider = {
        ...physical,
        id: "p",
        supports: physical.supports,
        hardBudget: physical.hardBudget!,
        honorsMaxOutputTokens: true,
        billing: "free",
        generate: async () => ({ content: "ok" }),
      };
      await ledger.settle(
        await ledger.reserve(free, asked).catch(() => {
          throw new Error("refused");
        }),
        "completed",
        { inputTokens: 3_000, outputTokens: 5 },
      );
      expect(bound(), `${model} ${JSON.stringify(openRouter)}`).toBe(before);
    }
  });
});

/** The bytes of the image parts themselves, without their data: what a request with `count` images has more than one without. */
async function jsonOf(count: number): Promise<number> {
  const part = JSON.stringify({ type: "image_url", image_url: { url: "" } }).length + 1;
  const probe = new ChatCompletionsCompatibleProvider({
    id: "p",
    model: "claude-opus-5-5",
    baseUrl: "https://gateway.example.test/v1",
    apiKey: "k",
  });
  const more =
    probe.hardBudget.estimateInputTokens(request(...images(count))) -
    probe.hardBudget.estimateInputTokens(request()) -
    count * 1_334;
  expect(more).toBeGreaterThanOrEqual(count * part);
  expect(more).toBeLessThan(count * (part + 60));
  return more;
}

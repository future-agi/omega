import { describe, expect, it } from "vitest";
import { createAzureOpenAIProvider } from "./azure-openai.js";
import { createBedrockProvider } from "./bedrock-provider.js";
import { createCohereChatProvider } from "./cohere-chat.js";
import { estimateContextTokens } from "./context-budget.js";
import {
  imageDimensionsFromBase64,
  imageTokenUpperBound,
  RESPONSES_IMAGE_TOKEN_CEILING,
  responsesImageTokenUpperBound,
} from "./image-token-bound.js";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  createProviderFromModel,
  StructuredResponsesProvider,
} from "./models.js";
import { createOllamaChatProvider } from "./ollama-chat.js";
import { withoutBodyImages } from "./request-image-tokens.js";
import { createSocietyTokenBudget, tokenBudgetedModelProvider } from "./society-token-budget.js";
import {
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  estimateHardRequestInputTokens,
  estimateRequestTokens,
  OmegaSpendBudgetExceededError,
  planSpendBudgetCall,
  ZERO_SPEND,
} from "./spend-budget.js";
import type { ContentPart, Message, ModelProvider, ModelRequest } from "./types.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";

/** The head of a PNG of this size, and `bytes` of its data. */
function png(width: number, height: number, bytes = 30_000): string {
  const file = Buffer.alloc(24 + bytes, 7);
  file.write("\x89PNG\r\n\x1a\n", 0, "latin1");
  file.writeUInt32BE(13, 8);
  file.write("IHDR", 12, "latin1");
  file.writeUInt32BE(width, 16);
  file.writeUInt32BE(height, 20);
  return file.toString("base64");
}

const SCREEN = { width: 1280, height: 800 };
const shot = (bytes?: number): ContentPart => ({
  type: "image",
  mimeType: "image/png",
  data: png(SCREEN.width, SCREEN.height, bytes),
});
const user = (...parts: ContentPart[]): Message => ({ role: "user", content: parts });
const request = (messages: Message[]): ModelRequest => ({
  agent: { id: "a", name: "a", instructions: "", model: "m" },
  messages,
  tools: [],
  modalities: ["text", "image"],
});
const text: ContentPart = { type: "text", text: "Look." };
const noFetch: typeof fetch = async () => {
  throw new Error("no call in this test");
};

describe("the tokens of one image, by model", () => {
  it.each([
    // The vendors' own examples.
    ["gpt-6-astra", 1024, 1024, 1_229],
    ["gpt-6-astra", 4096, 512, 2_458],
    ["claude-opus-5-5", 200, 200, 64],
    ["claude-opus-5-5", 1920, 1080, 2_691],
    ["claude-opus-5-5", 3840, 2160, 4_784],
    ["gemini-2.5-flash", 384, 384, 258],
    // Seen on Vertex AI, one view of the whole image more than the page says.
    ["gemini-2.5-flash", 700, 1003, 1_806],
    ["gemini-2.5-flash", 960, 540, 1_806],
    ["gemini-2.5-flash", 385, 385, 1_290],
    ["gemini-2.5-flash", 3000, 1000, 2_838],
    ["command-a-vision-07-2025", 1600, 1900, 256 * 17],
    ["command-a-vision-07-2025", 10_000, 20_000, 256 * 17],
    // One screenshot.
    ["gpt-6-astra", 1280, 800, 1_200],
    ["gpt-6.3-astra", 1280, 800, 2_460],
    ["gpt-4o", 1280, 800, 1_105],
    ["gpt-4o-mini", 1280, 800, 36_835],
    ["claude-sonnet-5-5", 1280, 800, 1_334],
    ["gemini-4-pro", 1280, 800, 2_240],
    ["gemini-2.5-pro", 1280, 800, 1_806],
    ["qwen3-vl-plus", 1280, 800, 1_336],
    ["deepseek-flash", 1280, 800, 1_024],
    ["mistral-large-latest", 1280, 800, 4_050],
    ["command-a-vision-07-2025", 1280, 800, 1_792],
  ])("%s, %i x %i", (model, width, height, tokens) => {
    expect(imageTokenUpperBound(model, { width, height })).toBe(tokens);
  });

  it("takes the dearest known count for a model with no published rule, and for no model at all", () => {
    for (const model of [
      undefined,
      "m",
      "x-ai/grok-4.7",
      "gpt-4-turbo",
      "gpt-5.1-codex",
      "gpt-6-image",
      "gpt-7",
      "gpt-6.9-astra",
      "gemini-5-pro",
      "chatgpt-4o-latest",
      "my-gpt-4o",
      "gemini-2.0-flash",
      "gemini-1.5-pro",
      "deepseek-ai/Janus-Pro-7B",
      "deepseek-ai/deepseek-vl2",
      "deepseek-ai/DeepSeek-OCR",
      "mistral-community/llava-next",
      "acme/llava-next",
      "qwen/qwen-image",
      "claude-proxy/llama-4",
      "claude-proxy:llama-4",
      "claude-opus-5-5/llama-4",
      "gpt-4o:llama-4",
      "claude-gateway",
      "gpt-4o@preset/mine",
    ]) {
      expect(imageTokenUpperBound(model, SCREEN)).toBe(responsesImageTokenUpperBound(SCREEN));
      expect(imageTokenUpperBound(model, undefined)).toBe(RESPONSES_IMAGE_TOKEN_CEILING);
    }
  });

  it("finds the model in the ids providers have, and never the cheaper sibling of one", () => {
    const small = imageTokenUpperBound("gpt-4o-mini", SCREEN),
      large = imageTokenUpperBound("gpt-4o", SCREEN),
      claude = 1_334;
    for (const id of [
      "openai:gpt-4o-mini",
      "openrouter:openai/gpt-4o-mini:nitro",
      "gpt-4o-mini-2024-07-18",
      "ft:gpt-4o-mini-2024-07-18:team::id",
    ]) {
      expect(imageTokenUpperBound(id, SCREEN), id).toBe(small);
    }
    for (const id of ["openai/gpt-4o", "gpt-4o-2024-08-06", "GPT-4o"])
      expect(imageTokenUpperBound(id, SCREEN), id).toBe(large);
    for (const id of [
      "anthropic/claude-opus-5.6",
      "bedrock:us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      "vertex:claude-opus-5-5@global",
      ["openrouter:~", "anthropic/claude-opus-latest"].join(""), // in parts: as one word it reads like a person's folder
      "anthropic--claude-4-sonnet",
    ]) {
      expect(imageTokenUpperBound(id, SCREEN), id).toBe(claude);
    }
    // Two known names in one id: the dearer one holds.
    expect(imageTokenUpperBound("claude-gateway:gpt-4o-mini", SCREEN)).toBe(small);
    expect(imageTokenUpperBound("ft:gpt-4o-mini-2024-07-18:claude-team::id", SCREEN)).toBe(small);
  });

  it("reads the size of an image from its first bytes, and of a JPEG with much in front of it", () => {
    expect(imageDimensionsFromBase64(png(1280, 800, 3_000_000))).toEqual(SCREEN);
    const note = Buffer.alloc(65_000, 1);
    note.writeUInt16BE(0xffe1, 0);
    note.writeUInt16BE(64_998, 2);
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      note,
      note,
      Buffer.from([0xff, 0xc0, 0, 17, 8, 0x03, 0x20, 0x05, 0x00, 3, 0, 0, 0, 0, 0, 0]),
    ]);
    expect(imageDimensionsFromBase64(jpeg.toString("base64"))).toEqual(SCREEN);
  });
});

describe("a provider's hard bound for a request with a screenshot", () => {
  const chat = (model: string, extra: object = {}): ModelProvider =>
    new ChatCompletionsCompatibleProvider({
      id: "p",
      model,
      baseUrl: "https://gateway.example.test/v1",
      apiKey: "k",
      fetch: noFetch,
      ...extra,
    });
  const vertex = (model: string): ModelProvider =>
    createVertexGeminiStreamingProvider({
      id: "p",
      model,
      project: "p",
      location: "global",
      tokenSource: async () => "t",
      fetch: noFetch,
    });
  const cases: readonly (readonly [string, ModelProvider, string | undefined])[] = [
    ["Chat Completions, GPT-6 Astra", chat("openai/gpt-6-astra"), "gpt-6-astra"],
    ["Chat Completions, Claude", chat("anthropic/claude-opus-5.6"), "claude-opus-5.6"],
    ["Chat Completions, Gemini", chat("google/gemini-4-pro"), "gemini-4-pro"],
    ["Chat Completions, an unknown model", chat("house-model"), undefined],
    [
      "Responses",
      new StructuredResponsesProvider({
        id: "p",
        model: "gpt-5.5",
        baseUrl: "https://api.example.test/v1",
        fetch: noFetch,
      }),
      "gpt-5.5",
    ],
    [
      "Anthropic",
      new AnthropicMessagesProvider({
        id: "p",
        model: "claude-opus-5-5",
        apiKey: "k",
        fetch: noFetch,
      }),
      "claude-opus-5-5",
    ],
    [
      "Bedrock",
      createBedrockProvider({
        id: "p",
        model: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        region: "us-east-1",
        apiKey: "k",
        fetch: noFetch,
      }),
      "claude-sonnet-4-5",
    ],
    ["Gemini on Vertex AI", vertex("gemini-4"), "gemini-4"],
    [
      "Cohere",
      createCohereChatProvider({
        id: "p",
        model: "command-a-vision-07-2025",
        apiKey: "k",
        fetch: noFetch,
      }),
      "command-a-vision-07-2025",
    ],
    [
      "Ollama",
      createOllamaChatProvider({ id: "p", model: "qwen3-vl:8b", fetch: noFetch }),
      "qwen3-vl",
    ],
    [
      "Azure, whose name is the deployment's",
      createAzureOpenAIProvider({
        id: "p",
        deployment: "gpt-4o",
        endpoint: "https://team.openai.azure.com",
        apiKey: "k",
        fetch: noFetch,
      }),
      undefined,
    ],
    [
      "Chat Completions on an Azure host",
      chat("gpt-4o", { baseUrl: "https://team.openai.azure.com/openai/v1" }),
      undefined,
    ],
  ];

  it.each(cases)("%s: counts it by its size, whatever its bytes", (_name, provider, model) => {
    const bound = (parts: ContentPart[]): number =>
      provider.hardBudget!.estimateInputTokens(request([user(...parts)]));
    const image = imageTokenUpperBound(model, SCREEN);
    const added = bound([text, shot()]) - bound([text]);
    expect(added).toBeGreaterThanOrEqual(image);
    expect(added).toBeLessThan(image + 300);
    expect(bound([text, shot(900_000)])).toBe(bound([text, shot()]));
    // An image of few bytes and many pixels costs more than its bytes.
    const wide: ContentPart = {
      type: "image",
      mimeType: "image/png",
      data: png(6_000, 4_000, 100),
    };
    expect(bound([text, wide]) - bound([text])).toBeGreaterThanOrEqual(
      imageTokenUpperBound(model, { width: 6_000, height: 4_000 }),
    );
  });

  it("counts an image it cannot read by its bytes, and by the model's largest image when that is more", () => {
    const provider = chat("anthropic/claude-opus-5.6");
    const bound = (part: ContentPart): number =>
      provider.hardBudget!.estimateInputTokens(request([user(text, part)]));
    const unread = (chars: number): ContentPart => ({
      type: "image",
      mimeType: "image/png",
      data: "bm90IGFuIGltYWdl".padEnd(chars, "A"),
    });
    expect(bound(unread(400))).toBeGreaterThanOrEqual(4_784);
    expect(bound(unread(400))).toBeLessThan(4_784 + 400);
    expect(bound(unread(40_000)) - bound(unread(20_000))).toBe(20_000);
    expect(bound({ type: "image", url: "https://example.test/a.png" })).toBeGreaterThanOrEqual(
      4_784,
    );
  });

  it("counts for the dearest model that may answer, when OpenRouter may take another one", () => {
    const bound = (model: string, openRouter: object = {}): number =>
      new ChatCompletionsCompatibleProvider({
        id: "openrouter:routed",
        model,
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "k",
        fetch: noFetch,
        openRouter,
      }).hardBudget.estimateInputTokens(request([user(text, shot())]), {
        requiresUsdPricing: false,
      });
    expect(bound("openai/gpt-4o")).toBeLessThan(2_000);
    expect(bound("openai/gpt-4o", { models: ["anthropic/claude-opus-5.6"] })).toBeLessThan(2_200);
    for (const models of [["openai/gpt-4o-mini"], ["anthropic/claude-opus-5.6", "house/model"]]) {
      expect(bound("openai/gpt-4o", { models })).toBeGreaterThanOrEqual(36_835);
    }
    expect(bound("openai/gpt-4o", { preset: "mine" })).toBeGreaterThanOrEqual(36_835);
    expect(bound("openai/gpt-4o@preset/mine")).toBeGreaterThanOrEqual(36_835);
    expect(bound("openrouter/auto")).toBeGreaterThanOrEqual(36_835);
  });

  it("leaves a PDF in an image's place counted by its bytes", () => {
    const provider = chat("house-model", { pdfAsImageUrl: true });
    const pdf = (bytes: number): string =>
      Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(bytes, 65)]).toString("base64");
    const bound = (part: ContentPart): number =>
      provider.hardBudget!.estimateInputTokens(request([user(text, part)]));
    for (const mimeType of ["application/pdf", "image/png"]) {
      const at = (bytes: number): number => bound({ type: "image", mimeType, data: pdf(bytes) });
      expect(at(6_000) - at(3_000)).toBe(4_000);
      expect(at(3_000)).toBeLessThan(5_000);
    }
  });

  it("keeps the arguments of a tool call as text, also when they look like an image", () => {
    const data = png(1280, 800);
    const inputs = [
      { type: "image", source: { type: "base64", media_type: "image/png", data } },
      { type: "image_url", image_url: { url: `data:image/png;base64,${data}` } },
      { inlineData: { mimeType: "image/png", data } },
      { image: { format: "png", source: { bytes: data } } },
    ];
    const bodies = [
      {
        messages: [
          {
            role: "assistant",
            content: inputs.map((input) => ({ type: "tool_use", id: "c", name: "t", input })),
          },
        ],
      },
      {
        messages: [
          {
            role: "assistant",
            content: inputs.map((input) => ({ toolUse: { toolUseId: "c", name: "t", input } })),
          },
        ],
      },
      {
        messages: [
          {
            role: "assistant",
            content: null,
            tool_calls: inputs.map((input) => ({
              id: "c",
              function: { name: "t", arguments: JSON.stringify(input) },
            })),
          },
        ],
      },
      {
        contents: [
          { role: "model", parts: inputs.map((args) => ({ functionCall: { name: "t", args } })) },
        ],
      },
      {
        contents: [
          {
            role: "user",
            parts: inputs.map((result) => ({
              functionResponse: { name: "t", response: { result } },
            })),
          },
        ],
      },
    ];
    for (const body of bodies)
      expect(withoutBodyImages(body, ["claude-opus-5-5"])).toEqual({ body, tokens: 0 });
  });
});

describe("desktop work under a cost limit", () => {
  /** A chat whose every round adds one screenshot; the model reports what a Claude model counts for the request. */
  async function rounds(
    limit: { readonly maxRunUsd: number },
    most: number,
  ): Promise<{ readonly done: number; readonly usd: number; readonly held: number }> {
    const price = { inputPerMillionUsd: 5, outputPerMillionUsd: 25 };
    const transport: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: { content: unknown }[] };
      const { body: words, tokens } = withoutBodyImages(body as never, ["claude-opus-5.6"]);
      const prompt = Math.ceil(JSON.stringify(words).length / 4) + tokens;
      return Response.json({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: prompt, completion_tokens: 20, total_tokens: prompt + 20 },
      });
    };
    const physical = new ChatCompletionsCompatibleProvider({
      id: "gateway",
      model: "anthropic/claude-opus-5.6",
      baseUrl: "https://gateway.example.test/v1",
      apiKey: "k",
      fetch: transport,
      toolResultImageBridge: "user-message",
    });
    let held = 0;
    const ledger = createSpendBudgetLedger({
      policy: { ...limit, reserveOutputTokens: 1_024, priceTable: { gateway: price } },
      onReserve: (reservation) => {
        held = reservation.estimate.inputTokens;
      },
    });
    const provider = createSpendBudgetedModelProvider(physical, ledger);
    const messages: Message[] = [{ role: "user", content: "Test my desktop." }];
    let done = 0;
    for (; done < most; done += 1) {
      messages.push(
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: `c${done}`, name: "screenshot", arguments: {} }],
        },
        {
          role: "tool",
          toolCallId: `c${done}`,
          name: "screenshot",
          content: [{ type: "text", text: "taken" }, shot()],
        },
      );
      try {
        await provider.generate(request(messages));
      } catch (error) {
        expect(error).toBeInstanceOf(OmegaSpendBudgetExceededError);
        break;
      }
    }
    return { done, usd: ledger.snapshot().usd, held };
  }

  it("does 60 rounds within a limit they fit in, and holds no more than about what they use", async () => {
    const { done, usd, held } = await rounds({ maxRunUsd: 15 }, 60);
    expect(done).toBe(60);
    expect(usd).toBeGreaterThan(10);
    expect(usd).toBeLessThan(15);
    // 60 screenshots of 1,334, and the text counted by bytes.
    expect(held).toBeLessThan(60 * 1_334 + 40_000);
  });

  it("still stops before the limit is passed", async () => {
    const { done, usd } = await rounds({ maxRunUsd: 2 }, 60);
    expect(done).toBeLessThan(60);
    expect(usd).toBeLessThanOrEqual(2);
    expect(usd).toBeGreaterThan(1.5);
  });
});

describe("the other places that count a screenshot", () => {
  const messages = [user(text, shot())];

  it("the estimates of a run: by the model named, and by the dearest one without a name", () => {
    expect(estimateRequestTokens(messages, 0).inputTokens).toBeGreaterThanOrEqual(36_835);
    expect(estimateRequestTokens(messages, 0).inputTokens).toBe(
      estimateRequestTokens([user(text, shot(900_000))], 0).inputTokens,
    );
    expect(estimateHardRequestInputTokens(messages)).toBeGreaterThanOrEqual(36_835);
    for (const mode of ["block", "warn"] as const) {
      const plan = (modelId: string, requestModel?: string) =>
        planSpendBudgetCall({
          policy: { mode, maxRunTokens: 10_000, reserveOutputTokens: 10 },
          spent: ZERO_SPEND,
          messages,
          modelId,
          ...(requestModel !== undefined ? { requestModel } : {}),
        });
      expect(plan("openai:gpt-6-astra").decision.status).toBe("ok");
      expect(plan("openai:gpt-6-astra").estimate.inputTokens).toBeGreaterThanOrEqual(1_200);
      expect(plan("openai:gpt-6-astra").estimate.inputTokens).toBeLessThan(1_200 + 400);
      expect(plan("main", "claude-opus-5-5").decision.status).toBe("ok");
      expect(plan("main").decision.status).toBe(mode);
    }
  });

  it("a team's budget, for a model that reports no usage", async () => {
    const budget = createSocietyTokenBudget(1_000_000);
    const member = tokenBudgetedModelProvider(
      {
        id: "main",
        requestModel: "claude-opus-5-5",
        supports: ["text", "image"],
        generate: async () => ({ content: "ok" }),
      },
      budget,
    );
    await member.generate(request(messages));
    expect(budget.used()).toBeGreaterThanOrEqual(1_334);
    expect(budget.used()).toBeLessThan(1_334 + 100);
  });

  it("the size of a chat", () => {
    const one = estimateContextTokens(messages);
    expect(one).toBeGreaterThanOrEqual(1_334);
    expect(one).toBeLessThan(1_334 + 20);
    expect(estimateContextTokens([user(text, shot(900_000))])).toBe(one);
    expect(
      estimateContextTokens([user({ type: "image", url: "https://example.test/a.png" })]),
    ).toBe(4_784 + 4);
    // The estimate holds for another rate of tokens per character too.
    expect(estimateContextTokens([user(shot())], 0.5)).toBe(1_334 + 4);
  });

  it("a provider made from a model id counts by that model", () => {
    const provider = createProviderFromModel("openrouter:anthropic/claude-opus-5.6", {
      apiKey: "k",
      fetch: noFetch,
    });
    expect(provider.hardBudget!.estimateInputTokens(request(messages))).toBeLessThan(1_334 + 500);
  });
});

import { describe, expect, it } from "vitest";
import { createBedrockProvider } from "./bedrock-provider.js";
import { normalizedRequestOrigin } from "./chat-completions-reasoning.js";
import { CohereChatProvider } from "./cohere-chat.js";
import { createDelegatedWorkSession } from "./delegated-work.js";
import { createProviderFromModel } from "./models.js";
import { OllamaChatProvider } from "./ollama-chat.js";
import { deriveStickyPromptCacheKey, normalizeOpenAIBaseUrl } from "./openai-responses-adapter.js";
import { withoutEdgeRuns, withoutTrailingSlashes } from "./path-segment.js";
import {
  anthropicOutputConfigField,
  anthropicStrictToolsEnabled,
  responsesTextField,
} from "./structured-output-native.js";
import type { ModelProvider, ModelRequest } from "./types.js";

// Base URLs, ids and session ids are trimmed at their edges by linear scans. The patterns these replace (/\/+$/,
// /^_+|_+$/g, /^-+|-+$/g and /[?#].*$/) backtrack: a long run of the trimmed character that the text does not end with
// took seconds at 100,000 characters. Each scan gives the text the pattern gave. Values are synthetic.

const RUN = 100_000;
const BOUND_MS = 1_000;

function timed<T>(run: () => T): { readonly value: T; readonly ms: number } {
  const start = performance.now();
  const value = run();
  return { value, ms: performance.now() - start };
}

const PLAIN_REQUEST: ModelRequest = {
  agent: { id: "a", name: "A", instructions: "Answer.", model: "m" } as ModelRequest["agent"],
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  modalities: ["text"],
};

const REQUEST: ModelRequest = {
  ...PLAIN_REQUEST,
  responseFormat: {
    type: "json_schema",
    name: "o",
    schema: { type: "object", properties: {}, additionalProperties: false },
  },
};

/** The URLs a provider's requests go to; the stub answers a model lookup and fails the model call itself. */
async function requestedUrls(
  build: (fetchImpl: typeof fetch) => ModelProvider,
): Promise<readonly string[]> {
  const urls: string[] = [];
  const stub = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    urls.push(url);
    if (url.endsWith("/api/show")) return Response.json({});
    throw new Error("stub: no model call");
  }) as typeof fetch;
  await build(stub)
    .generate(PLAIN_REQUEST)
    .catch(() => undefined);
  return urls;
}

describe("linear edge trims", () => {
  it("withoutTrailingSlashes and withoutEdgeRuns give what the patterns gave, a text of only the character included", () => {
    const trailing: readonly (readonly [string, string])[] = [
      ["", ""],
      ["/", ""],
      ["///", ""],
      ["https://h/v1//", "https://h/v1"],
      ["//h//x", "//h//x"],
      ["a/\uD83D\uDE00/", "a/\uD83D\uDE00"],
    ];
    for (const [text, expected] of trailing) expect(withoutTrailingSlashes(text)).toBe(expected);
    const edges: readonly (readonly [string, string, string])[] = [
      ["", "_", ""],
      ["___", "_", ""],
      ["__a_b__", "_", "a_b"],
      ["a__", "_", "a"],
      ["--x--y--", "-", "x--y"],
      ["-_-", "_", "-_-"],
    ];
    for (const [text, char, expected] of edges) expect(withoutEdgeRuns(text, char)).toBe(expected);
  });

  it("a run of 100,000 slashes, underscores or dashes inside the text is trimmed well within a second", () => {
    const slashes = `a${"/".repeat(RUN)}a`;
    const underscores = `a${"_".repeat(RUN)}a`;
    const slashed = timed(() => withoutTrailingSlashes(slashes));
    const edged = timed(() => withoutEdgeRuns(underscores, "_"));
    expect(slashed.value).toBe(slashes);
    expect(edged.value).toBe(underscores);
    expect(slashed.ms).toBeLessThan(BOUND_MS);
    expect(edged.ms).toBeLessThan(BOUND_MS);
  });

  it("native structured output still turns on only for the exact OpenAI and Anthropic URLs, trailing slashes aside", () => {
    const openAi = (baseUrl: string) =>
      responsesTextField(REQUEST, { baseUrl, model: "gpt-6-luna" }, undefined).text?.format !==
      undefined;
    expect(openAi("https://api.openai.com/v1")).toBe(true);
    expect(openAi("https://api.openai.com/v1//")).toBe(true);
    expect(openAi(" https://api.openai.com/v1")).toBe(false);
    expect(openAi("HTTPS://API.OPENAI.COM/v1")).toBe(false);
    const options = { model: "claude-sonnet-4-6" };
    const anthropic = (baseUrl: string) =>
      anthropicOutputConfigField(REQUEST, options, baseUrl, undefined).output_config !== undefined;
    for (const check of [
      anthropic,
      (baseUrl: string) => anthropicStrictToolsEnabled(options, baseUrl),
    ]) {
      expect(check("https://api.anthropic.com")).toBe(true);
      expect(check("https://api.anthropic.com//")).toBe(true);
      expect(check(" https://api.anthropic.com")).toBe(false);
      expect(check("HTTPS://API.ANTHROPIC.COM")).toBe(false);
    }
  });

  it("a base URL with a long run of slashes inside is compared well within a second", () => {
    const options = { model: "claude-sonnet-4-6" };
    const anthropicUrl = `https://api.anthropic.com${"/".repeat(RUN)}x`;
    const openAiUrl = `https://api.openai.com/v1${"/".repeat(RUN)}x`;
    const checks = [
      timed(() => anthropicStrictToolsEnabled(options, anthropicUrl)),
      timed(
        () =>
          anthropicOutputConfigField(REQUEST, options, anthropicUrl, undefined).output_config !==
          undefined,
      ),
      timed(
        () =>
          responsesTextField(REQUEST, { baseUrl: openAiUrl, model: "gpt-6-luna" }, undefined)
            .text !== undefined,
      ),
    ];
    for (const check of checks) {
      expect(check.value).toBe(false);
      expect(check.ms).toBeLessThan(BOUND_MS);
    }
  });

  it("an unparsable base URL keeps the same reasoning-capture origin, and long runs of slashes or ? cost no backtracking", () => {
    const cases: readonly (readonly [string, string])[] = [
      ["not a url/v1/?q=1#f", "not a url/v1|m"],
      ["a?b\nc?d", "a?b\nc|m"],
      ["a?b\u2028c", "a?b\u2028c|m"],
      ["x//y///", "x/y|m"],
      ["1://host//v1/", "1://host/v1|m"],
    ];
    for (const [baseUrl, expected] of cases)
      expect(normalizedRequestOrigin(baseUrl, "m")).toBe(expected);
    const slashes = `1:${"/".repeat(RUN)}x`;
    const queries = `x${"?".repeat(RUN)}\ny`;
    const kept = timed(() => normalizedRequestOrigin(slashes, "m"));
    const cut = timed(() => normalizedRequestOrigin(queries, "m"));
    expect(kept.value).toBe(`${slashes}|m`);
    expect(cut.value).toBe(`${queries}|m`);
    expect(kept.ms).toBeLessThan(BOUND_MS);
    expect(cut.ms).toBeLessThan(BOUND_MS);
  });

  it("OpenAI base URLs and sticky cache keys keep their values, and long runs are trimmed well within a second", () => {
    expect(normalizeOpenAIBaseUrl(" https://api.openai.com/v1/chat/completions/ ")).toBe(
      "https://api.openai.com/v1",
    );
    expect(normalizeOpenAIBaseUrl("https://h/v1/responses//")).toBe("https://h/v1");
    expect(deriveStickyPromptCacheKey("--a b--")).toBe("omega-sess-a-b");
    expect(deriveStickyPromptCacheKey("---")).toBe("omega-sess-default");
    const url = `http://h${"/".repeat(RUN)}x`;
    const id = `a${"-".repeat(RUN)}a`;
    const normalized = timed(() => normalizeOpenAIBaseUrl(url));
    const key = timed(() => deriveStickyPromptCacheKey(id));
    expect(normalized.value).toBe(url);
    expect(key.value).toBe(`omega-sess-${id}`.slice(0, key.value.length));
    expect(key.value.length).toBeGreaterThan("omega-sess-a-".length);
    expect(normalized.ms).toBeLessThan(BOUND_MS);
    expect(key.ms).toBeLessThan(BOUND_MS);
  });

  it("a delegated session's task id keeps its value, and a long run of underscores costs no backtracking", () => {
    const taskId = (sessionId: string) =>
      createDelegatedWorkSession({
        sessionId,
        objective: "x",
        createdAt: "2026-01-01T00:00:00.000Z",
      }).taskId;
    expect(taskId("__a b__")).toBe("task_delegated_a_b");
    expect(taskId("___")).toBe("task_delegated_item");
    const sessionId = `a${"_".repeat(RUN)}a`;
    const long = timed(() => taskId(sessionId));
    expect(long.value).toBe(`task_delegated_${sessionId}`);
    expect(long.ms).toBeLessThan(BOUND_MS);
  });

  it("the Anthropic, Cohere, Ollama and Bedrock routes send to the same URLs, and a long run of slashes costs no backtracking", async () => {
    const routes: Record<string, (baseUrl: string) => (fetchImpl: typeof fetch) => ModelProvider> =
      {
        anthropic: (baseUrl) => (fetchImpl) =>
          createProviderFromModel("anthropic:claude-sonnet-4-6", {
            env: { ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: baseUrl },
            fetch: fetchImpl,
          }),
        cohere: (baseUrl) => (fetchImpl) =>
          new CohereChatProvider({ model: "command-a", apiKey: "k", baseUrl, fetch: fetchImpl }),
        ollama: (baseUrl) => (fetchImpl) =>
          new OllamaChatProvider({ model: "m", baseUrl, fetch: fetchImpl }),
        bedrock: (baseUrl) => (fetchImpl) =>
          createBedrockProvider({
            model: "anthropic.claude-3-5-sonnet-20241022-v2:0",
            apiKey: "k",
            region: "us-east-1",
            endpoint: baseUrl,
            fetch: fetchImpl,
          } as never),
      };
    const paths: Record<string, string> = {
      anthropic: "/v1/messages",
      cohere: "/v2/chat",
      ollama: "/api/chat",
      bedrock: "/model/anthropic.claude-3-5-sonnet-20241022-v2%3A0/converse",
    };
    for (const [name, route] of Object.entries(routes)) {
      expect(await requestedUrls(route("http://localhost:8080/v1//")), name).toContain(
        `http://localhost:8080${name === "anthropic" ? "" : "/v1"}${paths[name]}`,
      );
      const longUrl = `http://localhost${"/".repeat(RUN)}x`;
      const start = performance.now();
      const urls = await requestedUrls(route(longUrl));
      const ms = performance.now() - start;
      expect(urls, name).toContain(`${longUrl}${paths[name]}`);
      expect(ms, name).toBeLessThan(BOUND_MS);
    }
  });
});

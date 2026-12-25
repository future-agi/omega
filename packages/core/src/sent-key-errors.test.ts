/**
 * What each native model provider says when its server repeats the key of the request: the key is replaced, the rest of
 * the server's words stays, and so do the status and the wait. The keys here have no known shape.
 */
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { encodeAwsEventStreamMessage } from "./aws-event-stream.js";
import {
  ChatCompletionsCompatibleProvider,
  createAzureOpenAIProvider,
  createBedrockProvider,
  createCohereChatProvider,
  createOllamaChatProvider,
  createProviderFromModel,
  createSapAiCoreChatProvider,
  createVertexAnthropicProvider,
  createVertexGeminiStreamingProvider,
  createWatsonxChatProvider,
  generateViaStream,
} from "./index.js";
import { keepModelFetchOnHost } from "./model-no-send.js";
import { createRetryingModelProvider, isTransientModelError } from "./model-retry.js";
import { maskSentHeaders, maskSpelledOut } from "./sent-key-mask.js";
import {
  nativeFormatFallbackFetch,
  strictToolsFallbackFetch,
} from "./structured-output-native-fallback.js";
import type { ModelProvider, ModelRequest } from "./types.js";

const KEY = ["made", "up", "value", "0123456789"].join("");
const SESSION = ["made", "up", "session", "0123456789"].join("");
const REQUEST: ModelRequest = {
  agent: { id: "a", name: "A", instructions: "Answer.", model: "m", tools: [] },
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  modalities: ["text"],
};

const quoting = (key: string): string => `the value ${key} is not allowed here`;
/** `key` as a server may write it in JSON: one letter escaped, all of them, and one inside JSON in JSON. */
const spelledOut = (key: string): string[] => {
  const escaped = (letter: string): string =>
    `\\u${letter.charCodeAt(0).toString(16).padStart(4, "0")}`;
  return [
    escaped(key[0]!) + key.slice(1),
    [...key].map(escaped).join(""),
    `${key.slice(0, 3)}\\${escaped(key[3]!).toUpperCase().replace("U", "u")}${key.slice(4)}`,
  ];
};
const lines = (type: string, text: string): Response =>
  new Response(text, { headers: { "content-type": type } });
const sse = (event: object | string): Response =>
  lines(
    "text/event-stream",
    `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`,
  );
const frame = (headers: Record<string, string>, payload: string): Response =>
  new Response(
    encodeAwsEventStreamMessage({
      headers,
      payload: new TextEncoder().encode(payload),
    }) as unknown as BodyInit,
    {
      headers: { "content-type": "application/vnd.amazon.eventstream" },
    },
  );

interface Route {
  readonly key: string;
  readonly make: (fetchImpl: typeof fetch) => ModelProvider;
  /** A stream that fails inside the answer, in the provider's own form. */
  readonly failed: (words: string) => Response;
  /** A stream whose event is not JSON. */
  readonly garbled: (text: string) => Response;
}
const chatFailed = (words: string): Response => sse({ error: { message: words, code: 500 } });

const ROUTES: Readonly<Record<string, Route>> = {
  "Chat Completions": {
    key: KEY,
    make: (fetchImpl) =>
      new ChatCompletionsCompatibleProvider({
        id: "r",
        model: "m",
        baseUrl: "https://r.example.test/v1",
        apiKey: KEY,
        fetch: fetchImpl,
      }),
    failed: chatFailed,
    garbled: sse,
  },
  "Azure OpenAI": {
    key: KEY,
    make: (fetchImpl) =>
      createAzureOpenAIProvider({
        endpoint: "https://r.example.test",
        deployment: "m",
        apiKey: KEY,
        fetch: fetchImpl,
      }),
    failed: chatFailed,
    garbled: sse,
  },
  Cohere: {
    key: KEY,
    make: (fetchImpl) => createCohereChatProvider({ model: "m", apiKey: KEY, fetch: fetchImpl }),
    failed: () => sse({ type: "message-end", delta: { finish_reason: "ERROR" } }),
    garbled: sse,
  },
  Ollama: {
    key: KEY,
    make: (fetchImpl) => createOllamaChatProvider({ model: "m", apiKey: KEY, fetch: fetchImpl }),
    failed: (words) => lines("application/x-ndjson", `${JSON.stringify({ error: words })}\n`),
    garbled: (text) => lines("application/x-ndjson", `${text}\n`),
  },
  "Bedrock, API key": {
    key: KEY,
    make: (fetchImpl) =>
      createBedrockProvider({
        model: "anthropic.claude-haiku-4-5-20251001-v1:0",
        region: "us-east-1",
        apiKey: KEY,
        fetch: fetchImpl,
      }),
    failed: (words) =>
      frame(
        { ":message-type": "exception", ":exception-type": "internalServerException" },
        JSON.stringify({ message: words }),
      ),
    garbled: (text) =>
      frame({ ":message-type": "event", ":event-type": "contentBlockDelta" }, text),
  },
  "Bedrock, signed": {
    key: SESSION,
    make: (fetchImpl) =>
      createBedrockProvider({
        model: "anthropic.claude-haiku-4-5-20251001-v1:0",
        region: "us-east-1",
        credentials: {
          accessKeyId: "madeupid",
          secretAccessKey: "madeupsecret",
          sessionToken: SESSION,
        },
        fetch: fetchImpl,
      }),
    failed: (words) =>
      frame(
        { ":message-type": "error", ":error-code": "InternalError", ":error-message": words },
        "",
      ),
    garbled: (text) =>
      frame({ ":message-type": "event", ":event-type": "contentBlockDelta" }, text),
  },
  "SAP AI Core": {
    key: KEY,
    make: (fetchImpl) =>
      createSapAiCoreChatProvider({
        model: "m",
        apiUrl: "https://r.example.test",
        token: () => KEY,
        deploymentId: "d1",
        fetch: fetchImpl,
      }),
    failed: (words) => sse({ error: { code: 500, message: words } }),
    garbled: sse,
  },
  "watsonx.ai": {
    key: KEY,
    make: (fetchImpl) =>
      createWatsonxChatProvider({ model: "m", projectId: "p", token: () => KEY, fetch: fetchImpl }),
    failed: chatFailed,
    garbled: sse,
  },
  "Gemini on Vertex AI": {
    key: KEY,
    make: (fetchImpl) =>
      createVertexGeminiStreamingProvider({
        project: "p",
        location: "global",
        model: "gemini-3.5-flash",
        tokenSource: async () => KEY,
        fetch: fetchImpl,
      }),
    failed: chatFailed,
    garbled: sse,
  },
  "Claude on Vertex AI": {
    key: KEY,
    make: (fetchImpl) =>
      createVertexAnthropicProvider({
        project: "p",
        location: "global",
        model: "claude-haiku-4-5",
        tokenSource: async () => KEY,
        fetch: fetchImpl,
      }),
    failed: (words) => sse({ type: "error", error: { type: "api_error", message: words } }),
    garbled: sse,
  },
};

async function failure(
  route: Route,
  how: "whole" | "streamed",
  answer: () => Response,
): Promise<Error> {
  const provider = route.make(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    return url.includes("/api/show") ? Response.json({ capabilities: ["completion"] }) : answer();
  });
  try {
    if (how === "whole") await provider.generate(REQUEST);
    else await generateViaStream(provider, REQUEST, { stream: true });
  } catch (error) {
    return error as Error;
  }
  throw new Error("the call did not fail");
}

/** Everything an error holds: its message, stack, cause and hidden fields. */
const all = (value: unknown): string => inspect(value, { depth: null, showHidden: true });

describe.each(Object.entries(ROUTES))("a server that repeats the key, %s", (_name, route) => {
  it.each([400, 401, 403, 429, 500])("status %i", async (status) => {
    for (const how of ["whole", "streamed"] as const) {
      const error = await failure(route, how, () =>
        Response.json({ message: quoting(route.key) }, { status, headers: { "retry-after": "7" } }),
      );
      expect(all(error)).not.toContain(route.key);
      expect(error.message).toContain(quoting("[redacted]"));
      expect(error).toMatchObject({ status, retryAfterMs: 7000 });
    }
  });

  it("the key with letters written as JSON escapes", async () => {
    for (const written of spelledOut(route.key)) {
      const body = `{"message":"${quoting(written)}","path":"a\\\\b \\u00e9"}`;
      const error = await failure(route, "whole", () => new Response(body, { status: 400 }));
      expect(all(error)).not.toContain(written);
      // Everything else stays as the server wrote it.
      expect(error.message).toContain(body.replace(written, "[redacted]"));
    }
  });

  it("a failure inside a stream", async () => {
    const error = await failure(route, "streamed", () => route.failed(quoting(route.key)));
    expect(all(error)).not.toContain(route.key);
  });

  it("an answer that is not JSON names no part of it", async () => {
    // The parser would quote the characters around the place where it stopped.
    for (const text of [`${route.key} is what came`, `{"a": ${route.key}}`]) {
      const whole = await failure(
        route,
        "whole",
        () => new Response(text, { headers: { "content-type": "application/json" } }),
      );
      const streamed = await failure(route, "streamed", () => route.garbled(text));
      for (const error of [whole, streamed]) {
        expect(all(error)).not.toContain(route.key.slice(0, 6));
        expect(error).toBeInstanceOf(SyntaxError);
        expect(error.message).toMatch(/not valid JSON/);
      }
    }
  });
});

it("a key that the caller's own fetch adds before it sends through one of ours", async () => {
  const words = `${quoting(KEY)}, ${quoting(SESSION)}`;
  const ours = keepModelFetchOnHost(async () => Response.json({ message: words }, { status: 401 }));
  const provider = createCohereChatProvider({
    model: "m",
    apiKey: KEY,
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("x-extra", SESSION);
      return ours(input, { ...init, headers });
    },
  });
  const error = await provider.generate(REQUEST).catch((reason: unknown) => reason);
  expect(all(error)).not.toContain(KEY);
  expect(all(error)).not.toContain(SESSION);
  expect(all(error)).toContain(`${quoting("[redacted]")}, ${quoting("[redacted]")}`);
});

describe("a header that only the caller's own fetch can send", () => {
  const provider = (answer: () => Response, headers: Record<string, string>, apiKey = KEY) =>
    new ChatCompletionsCompatibleProvider({
      id: "r",
      model: "m",
      baseUrl: "https://r.example.test/v1",
      apiKey,
      defaultHeaders: headers,
      fetch: async () => answer(),
    });
  const good = (): Response =>
    Response.json({ choices: [{ message: { role: "assistant", content: "hello" } }] });
  const busy = (): Response =>
    new Response(`busy, ${KEY}`, { status: 429, headers: { "retry-after": "7" } });

  it.each([
    ["letters outside Latin-1", { "x-title": "\u6a21\u578b" }, KEY],
    ["a line break in the key", {}, `${KEY}\n${SESSION}`],
    ["spaces around the key", {}, ` ${KEY} `],
  ])("%s", async (_name, headers, apiKey) => {
    const answer = await provider(good, headers, apiKey).generate(REQUEST);
    expect(all(answer)).toContain("hello");
    const error = await provider(busy, headers, apiKey)
      .generate(REQUEST)
      .catch((reason: unknown) => reason);
    expect(error).toMatchObject({ status: 429, retryAfterMs: 7000 });
    expect((error as Error).message).toContain("busy, ");
  });
});

it("one side of a pair that a header sends, on a native provider", async () => {
  const provider = createCohereChatProvider({
    model: "m",
    apiKey: `mia-lab-4:${KEY}`,
    fetch: async () => Response.json({ message: quoting(KEY) }, { status: 401 }),
  });
  const error = await provider.generate(REQUEST).catch((reason: unknown) => reason);
  expect(all(error)).not.toContain(KEY);
  expect(all(error)).toContain(quoting("[redacted]"));
});

it("an answer that a fallback builds again still knows what it was asked with", async () => {
  const send = keepModelFetchOnHost(async () => new Response("no", { status: 400 }));
  const init = (body: object): RequestInit => ({
    method: "POST",
    headers: { "x-api-key": KEY },
    body: JSON.stringify(body),
  });
  const format = {
    response_format: { type: "json_schema", json_schema: { name: "a", schema: {} } },
  };
  const strict = { tools: [{ name: "a", strict: true, input_schema: {} }] };
  const answers = [
    await nativeFormatFallbackFetch(
      send,
      { nativeStructuredOutputDefault: true },
      "response_format",
    )("https://r.example.test", init(format)),
    await strictToolsFallbackFetch(send, {})("https://r.example.test", init(strict)),
  ];
  for (const answer of answers) expect(maskSentHeaders(answer, KEY)).toBe("[redacted]");
});

it("the key of the gateway, which its own transport puts on the request", async () => {
  const key = ["sk", "agentcc", "made.up.value.0123456789"].join("-");
  for (const written of [key, ...spelledOut(key)]) {
    const provider = createProviderFromModel("futureagi:vendor/m", {
      env: { AGENTCC_API_KEY: key, AGENTCC_BASE_URL: "https://r.example.test/v1" },
      fetch: async () =>
        new Response(`{"error":{"message":"${quoting(written)}"}}`, { status: 400 }),
    });
    const error = await provider.generate(REQUEST).catch((reason: unknown) => reason);
    expect(all(error)).not.toContain(written);
    expect(all(error)).toContain(quoting("[redacted]"));
  }
});

describe("maskSpelledOut", () => {
  const mask = (text: string): string => maskSpelledOut(text, ["first/value", "value+second"]);

  it("leaves text without a key as it is", () => {
    for (const text of ["", "\\", "C:\\new\\table", "\\u00e9 \\\\ \\u12", '{"a":"b\\"c\\/d"}']) {
      expect(mask(text)).toBe(text);
    }
  });

  it("finds a slash written as an escape, and values that overlap, once", () => {
    expect(mask("<first\\/value>")).toBe("<[redacted]>");
    expect(mask("<first\\/value\\u002bsecond> \\n")).toBe("<[redacted]> \\n");
    expect(mask("first/value first\\/value")).toBe("[redacted] [redacted]");
  });

  it("reads a long text once", () => {
    const text = '\\"\\\\'.repeat(100_000);
    const started = performance.now();
    expect(mask(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("an answer that is a few plain words, with status 200", () => {
  // Omega 1.9.0 passed on the parser's own error, which quotes such an answer, and asked this often with three retries.
  it.each([
    ["overloaded", 4],
    ["Overloaded", 4],
    ["rate limit", 4],
    ["rate_limit", 4],
    ["timeout reached", 4],
    ["network error", 4],
    ["gateway timeout", 4],
    ["service unavailable", 4],
    ["error 503", 4],
    ["too many requests", 4],
    ["429 Too Many Requests", 1],
    ['{"error": timeout', 4],
    ["quota 429", 4],
    ["busy", 1],
    ["unauthorized", 1],
    ["bad request: timeout", 1],
    ["400 overloaded", 1],
    ["", 1],
  ])("%j is asked %i times", async (words, requests) => {
    let parser: unknown;
    try {
      JSON.parse(words);
    } catch (error) {
      parser = error;
    }
    expect(isTransientModelError(parser)).toBe(requests > 1);
    for (const name of ["Chat Completions", "Cohere", "Claude on Vertex AI"]) {
      let asked = 0;
      const provider = createRetryingModelProvider(
        ROUTES[name]!.make(async () => {
          asked += 1;
          return new Response(words);
        }),
        {
          maxRetries: 3,
          sleep: async () => undefined,
          isAdditionalReplaySafe: isTransientModelError,
        },
      );
      const error = await provider.generate(REQUEST).catch((reason: unknown) => reason);
      expect((error as Error).message).toMatch(/is not valid JSON/);
      expect([name, asked]).toEqual([name, requests]);
    }
  });

  it("names the words and nothing beside them", async () => {
    const error = await failure(
      ROUTES["Chat Completions"]!,
      "whole",
      () => new Response("rate_limit madeup"),
    );
    expect(error.message).toMatch(/is not valid JSON.*\. It says: rate limit\.$/);
    expect(all(error)).not.toContain("madeup");
  });
});

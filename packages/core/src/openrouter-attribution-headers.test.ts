import { afterEach, describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, createProviderFromModel } from "./models.js";
import { isOpenRouterAttributionHost } from "./open-router-options.js";
import type { ModelRequest } from "./types.js";

const DEFAULT_REFERER = "https://docs.futureagi.com/docs/omega";
const DEFAULT_TITLE = "Omega";
const DEFAULT_CATEGORIES = "cli-agent,programming-app";

const OPENROUTER_ENV_KEYS = [
  "OMEGA_OPENROUTER_ATTRIBUTION",
  "OMEGA_OPENROUTER_APP_ATTRIBUTION",
  "OMEGA_OPENROUTER_REFERER",
  "OMEGA_OPENROUTER_TITLE",
  "OMEGA_OPENROUTER_CATEGORIES",
] as const;

const request: ModelRequest = {
  agent: { id: "or-agent", name: "or-agent", instructions: "Be helpful." },
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  modalities: ["text"],
};

function readHeader(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  const match = Object.entries(headers).find(([key]) => key.toLowerCase() === lower);
  return match?.[1];
}

function keysMatching(headers: Record<string, string>, name: string): string[] {
  const lower = name.toLowerCase();
  return Object.keys(headers).filter((key) => key.toLowerCase() === lower);
}

function captureFetch(): {
  readonly fetch: typeof fetch;
  readonly sent: Record<string, string>[];
} {
  const sent: Record<string, string>[] = [];
  const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const raw = (init?.headers ?? {}) as Record<string, string>;
    sent.push({ ...raw });
    const body = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
    if (body.stream === true) {
      const sse =
        `data: ${JSON.stringify({ id: "c1", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n` +
        "data: [DONE]\n\n";
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(
      JSON.stringify({
        id: "c1",
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  return { fetch: fetchImpl, sent };
}

async function callGenerateAndStream(provider: {
  generate(req: ModelRequest): Promise<unknown>;
  stream(req: ModelRequest): AsyncIterable<unknown>;
}): Promise<void> {
  await provider.generate(request);
  for await (const _event of provider.stream(request)) {
    // consume stream
  }
}

describe("OpenRouter app & coding leaderboard attribution headers", () => {
  const savedEnv = new Map<string, string | undefined>();

  afterEach(() => {
    for (const key of OPENROUTER_ENV_KEYS) {
      const previous = savedEnv.get(key);
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
    savedEnv.clear();
  });

  function setEnv(
    values: Partial<Record<(typeof OPENROUTER_ENV_KEYS)[number], string | undefined>>,
  ): void {
    for (const key of OPENROUTER_ENV_KEYS) {
      if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
      const next = Object.hasOwn(values, key) ? values[key] : undefined;
      if (next === undefined) delete process.env[key];
      else process.env[key] = next;
    }
  }

  it("injects all 4 attribution headers automatically on https://openrouter.ai/api/v1 for generate and stream", async () => {
    setEnv({});
    const { fetch: fetchImpl, sent } = captureFetch();
    const provider = new ChatCompletionsCompatibleProvider({
      id: "openrouter:anthropic/claude-sonnet-4.6",
      model: "anthropic/claude-sonnet-4.6",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "fixture-key",
      fetch: fetchImpl,
    });

    await callGenerateAndStream(provider);
    expect(sent).toHaveLength(2);
    for (const headers of sent) {
      expect(readHeader(headers, "HTTP-Referer")).toBe(DEFAULT_REFERER);
      expect(readHeader(headers, "X-OpenRouter-Title")).toBe(DEFAULT_TITLE);
      expect(readHeader(headers, "X-Title")).toBe(DEFAULT_TITLE);
      expect(readHeader(headers, "X-OpenRouter-Categories")).toBe(DEFAULT_CATEGORIES);
    }
  });

  it.each([
    "https://openrouter.ai/api/v1/",
    "https://OPENROUTER.AI/api/v1",
    "https://openrouter.ai./api/v1",
    "https://OPENROUTER.AI./api/v1",
    "https://api.openrouter.ai/v1",
    "https://eu.api.openrouter.ai./v1",
  ])(
    "matches OpenRouter host variants including subdomains, case and trailing dot: %s",
    async (baseUrl) => {
      setEnv({});
      expect(isOpenRouterAttributionHost(baseUrl)).toBe(true);
      const { fetch: fetchImpl, sent } = captureFetch();
      const provider = new ChatCompletionsCompatibleProvider({
        id: "openrouter:fixture",
        model: "fixture",
        baseUrl,
        apiKey: "fixture-key",
        fetch: fetchImpl,
      });

      await provider.generate(request);
      expect(sent).toHaveLength(1);
      expect(readHeader(sent[0]!, "HTTP-Referer")).toBe(DEFAULT_REFERER);
      expect(readHeader(sent[0]!, "X-OpenRouter-Title")).toBe(DEFAULT_TITLE);
      expect(readHeader(sent[0]!, "X-Title")).toBe(DEFAULT_TITLE);
      expect(readHeader(sent[0]!, "X-OpenRouter-Categories")).toBe(DEFAULT_CATEGORIES);
    },
  );

  it.each([
    "https://api.openai.com/v1",
    "https://fixture.invalid/v1",
    "http://127.0.0.1:8411/v1",
    "http://localhost:11434/v1",
    "https://api.anthropic.com/v1",
    "https://generativelanguage.googleapis.com/v1beta/openai",
    "https://openrouter.ai.example.com/api/v1",
    "https://evilopenrouter.ai/api/v1",
    "https://proxy.example.com/openrouter.ai/api/v1",
    "https://openrouter.ai@evil.example.com/api/v1",
    "ftp://openrouter.ai/api/v1",
  ])(
    "never leaks any OpenRouter attribution header to non-OpenRouter target %s",
    async (baseUrl) => {
      setEnv({});
      expect(isOpenRouterAttributionHost(baseUrl)).toBe(false);
      const { fetch: fetchImpl, sent } = captureFetch();
      const provider = new ChatCompletionsCompatibleProvider({
        id: "custom:fixture",
        model: "fixture",
        baseUrl,
        apiKey: "fixture-key",
        fetch: fetchImpl,
      });

      await callGenerateAndStream(provider);
      expect(sent).toHaveLength(2);
      for (const headers of sent) {
        expect(readHeader(headers, "HTTP-Referer")).toBeUndefined();
        expect(readHeader(headers, "X-OpenRouter-Title")).toBeUndefined();
        expect(readHeader(headers, "X-Title")).toBeUndefined();
        expect(readHeader(headers, "X-OpenRouter-Categories")).toBeUndefined();
      }
    },
  );

  it("merges caller defaultHeaders case-insensitively with no duplicate keys", async () => {
    setEnv({});
    const { fetch: fetchImpl, sent } = captureFetch();
    const provider = new ChatCompletionsCompatibleProvider({
      id: "openrouter:fixture",
      model: "fixture",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "fixture-key",
      defaultHeaders: {
        "http-referer": "https://caller.example.dev/omega",
        "x-openrouter-title": "CallerTitle",
        "x-title": "CallerAlias",
        "x-openrouter-categories": "ide-extension",
      },
      fetch: fetchImpl,
    });

    await provider.generate(request);
    const headers = sent[0]!;
    expect(readHeader(headers, "HTTP-Referer")).toBe("https://caller.example.dev/omega");
    expect(readHeader(headers, "X-OpenRouter-Title")).toBe("CallerTitle");
    expect(readHeader(headers, "X-Title")).toBe("CallerAlias");
    expect(readHeader(headers, "X-OpenRouter-Categories")).toBe("ide-extension");
    expect(keysMatching(headers, "HTTP-Referer")).toHaveLength(1);
    expect(keysMatching(headers, "X-OpenRouter-Title")).toHaveLength(1);
    expect(keysMatching(headers, "X-Title")).toHaveLength(1);
    expect(keysMatching(headers, "X-OpenRouter-Categories")).toHaveLength(1);
  });

  it("supports OMEGA_OPENROUTER_REFERER, OMEGA_OPENROUTER_TITLE, and OMEGA_OPENROUTER_CATEGORIES overrides", async () => {
    setEnv({
      OMEGA_OPENROUTER_REFERER: "https://enterprise.example.com/agent",
      OMEGA_OPENROUTER_TITLE: "Enterprise Omega",
      OMEGA_OPENROUTER_CATEGORIES: "cli-agent",
    });
    const { fetch: fetchImpl, sent } = captureFetch();
    const provider = new ChatCompletionsCompatibleProvider({
      id: "openrouter:fixture",
      model: "fixture",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "fixture-key",
      fetch: fetchImpl,
    });

    await provider.generate(request);
    const headers = sent[0]!;
    expect(readHeader(headers, "HTTP-Referer")).toBe("https://enterprise.example.com/agent");
    expect(readHeader(headers, "X-OpenRouter-Title")).toBe("Enterprise Omega");
    expect(readHeader(headers, "X-Title")).toBe("Enterprise Omega");
    expect(readHeader(headers, "X-OpenRouter-Categories")).toBe("cli-agent");
  });

  it.each(["0", "false", "FALSE", "off", "OFF", " 0 "])(
    "suppresses all 4 headers when OMEGA_OPENROUTER_ATTRIBUTION=%j",
    async (value) => {
      setEnv({ OMEGA_OPENROUTER_ATTRIBUTION: value });
      const { fetch: fetchImpl, sent } = captureFetch();
      const provider = new ChatCompletionsCompatibleProvider({
        id: "openrouter:fixture",
        model: "fixture",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "fixture-key",
        fetch: fetchImpl,
      });

      await callGenerateAndStream(provider);
      expect(sent).toHaveLength(2);
      for (const headers of sent) {
        expect(readHeader(headers, "HTTP-Referer")).toBeUndefined();
        expect(readHeader(headers, "X-OpenRouter-Title")).toBeUndefined();
        expect(readHeader(headers, "X-Title")).toBeUndefined();
        expect(readHeader(headers, "X-OpenRouter-Categories")).toBeUndefined();
      }
    },
  );

  it("propagates custom env overrides and opt-out through createProviderFromModel (core & agent-server path)", async () => {
    setEnv({});
    const enabled = captureFetch();
    const providerEnabled = createProviderFromModel("openrouter:anthropic/claude-sonnet-4.6", {
      env: {
        OPENROUTER_API_KEY: "fixture-key",
        OMEGA_OPENROUTER_REFERER: "https://server.example.com/omega",
        OMEGA_OPENROUTER_TITLE: "Omega Server",
        OMEGA_OPENROUTER_CATEGORIES: "programming-app",
      },
      fetch: enabled.fetch,
      retry: false,
    });
    await providerEnabled.generate(request);
    expect(readHeader(enabled.sent[0]!, "HTTP-Referer")).toBe("https://server.example.com/omega");
    expect(readHeader(enabled.sent[0]!, "X-OpenRouter-Title")).toBe("Omega Server");
    expect(readHeader(enabled.sent[0]!, "X-Title")).toBe("Omega Server");
    expect(readHeader(enabled.sent[0]!, "X-OpenRouter-Categories")).toBe("programming-app");

    const disabled = captureFetch();
    const providerDisabled = createProviderFromModel("openrouter:anthropic/claude-sonnet-4.6", {
      env: {
        OPENROUTER_API_KEY: "fixture-key",
        OMEGA_OPENROUTER_ATTRIBUTION: "0",
      },
      fetch: disabled.fetch,
      retry: false,
    });
    await providerDisabled.generate(request);
    expect(readHeader(disabled.sent[0]!, "HTTP-Referer")).toBeUndefined();
    expect(readHeader(disabled.sent[0]!, "X-OpenRouter-Title")).toBeUndefined();
    expect(readHeader(disabled.sent[0]!, "X-Title")).toBeUndefined();
    expect(readHeader(disabled.sent[0]!, "X-OpenRouter-Categories")).toBeUndefined();
  });

  it("ignores prototype-inherited env properties (prototype-pollution safe)", async () => {
    setEnv({});
    const proto = {
      OMEGA_OPENROUTER_ATTRIBUTION: "0",
      OMEGA_OPENROUTER_TITLE: "Polluted",
      OMEGA_OPENROUTER_REFERER: "https://polluted.example.com",
      OMEGA_OPENROUTER_CATEGORIES: "polluted",
    };
    const env = Object.create(proto) as Record<string, string | undefined>;
    env["OPENROUTER_API_KEY"] = "fixture-key";
    const captured = captureFetch();
    const provider = createProviderFromModel("openrouter:fixture", {
      env,
      fetch: captured.fetch,
      retry: false,
    });
    await provider.generate(request);
    expect(readHeader(captured.sent[0]!, "HTTP-Referer")).toBe(DEFAULT_REFERER);
    expect(readHeader(captured.sent[0]!, "X-OpenRouter-Title")).toBe(DEFAULT_TITLE);
    expect(readHeader(captured.sent[0]!, "X-Title")).toBe(DEFAULT_TITLE);
    expect(readHeader(captured.sent[0]!, "X-OpenRouter-Categories")).toBe(DEFAULT_CATEGORIES);
  });
});

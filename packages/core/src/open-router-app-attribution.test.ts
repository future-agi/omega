import { afterEach, describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, createProviderFromModel } from "./models.js";
import { OPENROUTER_APP_ATTRIBUTION_DEFAULTS } from "./open-router-options.js";
import type { ModelRequest } from "./types.js";

const endpoint = "https://openrouter.ai/api/v1";
const ENV = "OMEGA_OPENROUTER_APP_ATTRIBUTION";
const request: ModelRequest = {
  agent: { id: "fixture-agent-id", name: "fixture-agent-name", instructions: "fixture-instructions" },
  messages: [{ role: "user", content: "fixture-prompt-text" }], tools: [], modalities: ["text"],
  metadata: { runId: "fixture-run-id", orgId: "fixture-org-id" }
};
type Options = ConstructorParameters<typeof ChatCompletionsCompatibleProvider>[0];

function header(headers: Record<string, string>, name: string): string | undefined {
  const key = Object.keys(headers).find((entry) => entry.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : headers[key];
}

function capture() {
  const sent: Record<string, string>[] = [];
  const fetch = async (_url: unknown, init?: RequestInit) => {
    sent.push({ ...(init?.headers as Record<string, string>) });
    const body = JSON.parse(String(init?.body)) as { stream?: boolean };
    return body.stream === true
      ? new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
      : Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
  };
  return { sent, fetch: fetch as typeof globalThis.fetch };
}

function provider(extra: Partial<Options> = {}, baseUrl = endpoint) {
  const { sent, fetch } = capture();
  const built = new ChatCompletionsCompatibleProvider({ id: "openrouter:fixture", model: "fixture", baseUrl, apiKey: "fixture-key", fetch, ...extra } as Options);
  return { built, sent };
}

async function both(built: ChatCompletionsCompatibleProvider, input: ModelRequest = request): Promise<void> {
  await built.generate(input);
  for await (const event of built.stream(input)) void event;
}

function attribution(headers: Record<string, string>) {
  return { referer: header(headers, "HTTP-Referer"), title: header(headers, "X-Title") };
}

const saved = process.env[ENV];
afterEach(() => {
  if (saved === undefined) delete process.env[ENV];
  else process.env[ENV] = saved;
});

describe("OpenRouter app attribution headers", () => {
  it("sends HTTP-Referer and X-Title with the product defaults on openrouter.ai, for generate and stream", async () => {
    delete process.env[ENV];
    const { built, sent } = provider();
    await both(built);
    expect(sent).toHaveLength(2);
    for (const headers of sent) expect(attribution(headers)).toEqual({ referer: OPENROUTER_APP_ATTRIBUTION_DEFAULTS.url, title: "Omega" });
  });

  it("sends the defaults with a trailing slash on the base URL", async () => {
    delete process.env[ENV];
    const { built, sent } = provider({}, `${endpoint}/`);
    await built.generate(request);
    expect(attribution(sent[0]!)).toEqual({ referer: OPENROUTER_APP_ATTRIBUTION_DEFAULTS.url, title: "Omega" });
  });

  it("sends neither header with appAttribution: false", async () => {
    delete process.env[ENV];
    const { built, sent } = provider({ openRouter: { appAttribution: false } } as Partial<Options>);
    await both(built);
    for (const headers of sent) expect(attribution(headers)).toEqual({ referer: undefined, title: undefined });
  });

  it.each(["off", "OFF", "0", "false", " off "])("sends neither header when %j is in process.env", async (value) => {
    process.env[ENV] = value;
    const { built, sent } = provider();
    await both(built);
    for (const headers of sent) expect(attribution(headers)).toEqual({ referer: undefined, title: undefined });
  });

  it("reads the env switch from createProviderFromModel's env", async () => {
    delete process.env[ENV];
    const off = capture(), on = capture();
    await createProviderFromModel("openrouter:fixture", { env: { OPENROUTER_API_KEY: "fixture-key", [ENV]: "off" }, fetch: off.fetch, retry: false }).generate(request);
    await createProviderFromModel("openrouter:fixture", { env: { OPENROUTER_API_KEY: "fixture-key" }, fetch: on.fetch, retry: false }).generate(request);
    expect(attribution(off.sent[0]!)).toEqual({ referer: undefined, title: undefined });
    expect(attribution(on.sent[0]!)).toEqual({ referer: OPENROUTER_APP_ATTRIBUTION_DEFAULTS.url, title: "Omega" });
  });

  it("treats an own appAttribution: undefined as absent, so createProviderFromModel's env switch applies", async () => {
    delete process.env[ENV];
    const off = capture();
    await createProviderFromModel("openrouter:fixture", {
      env: { OPENROUTER_API_KEY: "fixture-key", [ENV]: "off" }, fetch: off.fetch, retry: false,
      openRouter: { appAttribution: undefined }
    } as Parameters<typeof createProviderFromModel>[1]).generate(request);
    expect(attribution(off.sent[0]!)).toEqual({ referer: undefined, title: undefined });
  });

  it("lets an explicit appAttribution object win over the env switch", async () => {
    const custom = capture();
    await createProviderFromModel("openrouter:fixture", {
      env: { OPENROUTER_API_KEY: "fixture-key", [ENV]: "off" }, fetch: custom.fetch, retry: false,
      openRouter: { appAttribution: { title: "Fixture App" } }
    } as Parameters<typeof createProviderFromModel>[1]).generate(request);
    expect(attribution(custom.sent[0]!)).toEqual({ referer: OPENROUTER_APP_ATTRIBUTION_DEFAULTS.url, title: "Fixture App" });
  });

  it("sends a custom url and title as given, and fills an omitted one from the defaults", async () => {
    delete process.env[ENV];
    const both_ = provider({ openRouter: { appAttribution: { url: "https://app.example.com/agents", title: "Example Agents" } } } as Partial<Options>);
    await both(both_.built);
    for (const headers of both_.sent) expect(attribution(headers)).toEqual({ referer: "https://app.example.com/agents", title: "Example Agents" });
    const urlOnly = provider({ openRouter: { appAttribution: { url: "http://localhost:3000/" } } } as Partial<Options>);
    await urlOnly.built.generate(request);
    expect(attribution(urlOnly.sent[0]!)).toEqual({ referer: "http://localhost:3000/", title: "Omega" });
  });

  it("lets the caller's defaultHeaders replace a default header of the same name", async () => {
    delete process.env[ENV];
    const { built, sent } = provider({ defaultHeaders: { "x-title": "From Default Headers" } });
    await built.generate(request);
    expect(attribution(sent[0]!)).toEqual({ referer: OPENROUTER_APP_ATTRIBUTION_DEFAULTS.url, title: "From Default Headers" });
  });

  it.each([
    ["url", { url: "ftp://files.example.com/" }],
    ["url", { url: "not a url" }],
    ["url", { url: `https://example.com/${"a".repeat(512)}` }],
    ["url", { url: 42 }],
    ["url", { url: "https://example.com/é" }],
    ["title", { title: "" }],
    ["title", { title: "   " }],
    ["title", { title: "x".repeat(129) }],
    ["title", { title: "line\nbreak" }],
    ["title", { title: "café" }],
    ["title", { title: 7 }]
  ])("refuses a bad %s with a TypeError that names the field, not the value", async (field, value) => {
    let error: unknown;
    try {
      const { built } = provider({ openRouter: { appAttribution: value } } as Partial<Options>);
      await built.generate(request);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toContain(`openRouter.appAttribution.${field}`);
    const raw = (value as Record<string, unknown>)[field];
    if (typeof raw === "string" && raw.trim().length > 0) expect((error as Error).message).not.toContain(raw);
  });

  it.each([
    ["https://fixture-user:fixture-pass@example.com/", ["fixture-user", "fixture-pass"]],
    ["https://fixture-user@example.com/", ["fixture-user"]],
    ["https://:fixture-pass@example.com/", ["fixture-pass"]],
    ["http://fixture-user:fixture-pass@localhost:3000/", ["fixture-user", "fixture-pass"]]
  ])("refuses a url with userinfo (%s) with a TypeError that names the field, not the value", async (url, secrets) => {
    let error: unknown;
    const { built, sent } = provider({ openRouter: { appAttribution: { url } } } as Partial<Options>);
    try {
      await built.generate(request);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(TypeError);
    const message = (error as Error).message;
    expect(message).toContain("openRouter.appAttribution.url");
    expect(message).not.toContain(url);
    for (const secret of secrets) expect(message).not.toContain(secret);
    expect(sent).toEqual([]);
  });

  it.each([true, "on", null, ["https://example.com"], { url: "https://example.com", extra: 1 }])("refuses appAttribution %j", async (value) => {
    let error: unknown;
    try {
      const { built } = provider({ openRouter: { appAttribution: value } } as Partial<Options>);
      await built.generate(request);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toContain("openRouter.appAttribution");
  });

  it.each(["https://api.groq.com/openai/v1", "https://openrouter.ai.example.com/api/v1", "https://proxy.example.com/openrouter.ai/api/v1", "http://127.0.0.1:8080/v1"])(
    "sends neither header to the OpenAI-compatible host %s, even with an explicit appAttribution",
    async (baseUrl) => {
      delete process.env[ENV];
      for (const extra of [{}, { openRouter: { appAttribution: { url: "https://app.example.com/", title: "Example" } } }]) {
        const { built, sent } = provider(extra as Partial<Options>, baseUrl);
        await both(built);
        for (const headers of sent) expect(attribution(headers)).toEqual({ referer: undefined, title: undefined });
      }
    }
  );

  it("puts no user, session, run, prompt or org value in either header", async () => {
    delete process.env[ENV];
    const { built, sent } = provider();
    const input = { ...request, openRouterAttribution: { user: "fixture-user-id", sessionId: "fixture-session-id" } } as ModelRequest;
    await both(built, input);
    const fixtures = ["fixture-user-id", "fixture-session-id", "fixture-run-id", "fixture-org-id", "fixture-prompt-text", "fixture-agent-id", "fixture-agent-name", "fixture-instructions", "fixture-key"];
    for (const headers of sent) {
      const values = [header(headers, "HTTP-Referer"), header(headers, "X-Title")];
      expect(values).toEqual([OPENROUTER_APP_ATTRIBUTION_DEFAULTS.url, "Omega"]);
      for (const value of values) for (const needle of fixtures) expect(value).not.toContain(needle);
    }
  });
});

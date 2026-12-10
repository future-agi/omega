import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createProviderFromModel } from "./models.js";
import { describeModelRoute } from "./model-route-description.js";
import type { ModelRequest, ModelStreamEvent } from "./types.js";
import { createVertexAnthropicProvider, vertexAnthropicBaseUrl } from "./vertex-anthropic-chat.js";

// Wire shapes: https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/partner-models/claude/use-claude
// (URL publishers/anthropic/models/<model>:rawPredict | :streamRawPredict, Bearer token, body anthropic_version "vertex-2023-10-16").
// The replies below are the Anthropic Messages shapes Vertex returns unchanged; no key and no network is used.

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function recorder(reply: () => Response) {
  const seen: Seen[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => (headers[key] = value));
    seen.push({ url: String(url), headers, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return reply();
  }) as typeof globalThis.fetch;
  return { seen, fetch };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const sse = (events: readonly [string, unknown][]) =>
  new Response(events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });

const request = (text: string, extra: Partial<ModelRequest> = {}): ModelRequest => ({
  agent: { id: "a", name: "a", instructions: "Be brief.", model: "m" },
  messages: [{ role: "system", content: "Be brief." }, { role: "user", content: text }],
  tools: [],
  modalities: ["text"],
  ...extra
});

const MESSAGE = {
  id: "msg_01",
  type: "message",
  role: "assistant",
  model: "claude-haiku-4-5",
  content: [{ type: "text", text: "pong" }],
  stop_reason: "end_turn",
  usage: { input_tokens: 11, output_tokens: 2 }
};

const make = (fetchImpl: typeof fetch, location = "global", extra = {}) =>
  createVertexAnthropicProvider({ project: "my-proj", location, model: "claude-haiku-4-5", tokenSource: async () => "ya29.test", fetch: fetchImpl, ...extra });

describe("Claude on Vertex AI wire", () => {
  it("posts the Messages body to the global rawPredict URL with a bearer token and anthropic_version", async () => {
    const { seen, fetch } = recorder(() => json(MESSAGE));
    const response = await make(fetch).generate(request("ping"));
    expect(response.content).toBe("pong");
    expect(response.usage).toMatchObject({ inputTokens: 11, outputTokens: 2 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/publishers/anthropic/models/claude-haiku-4-5:rawPredict");
    expect(seen[0]!.headers["authorization"]).toBe("Bearer ya29.test");
    expect(seen[0]!.headers["x-api-key"]).toBeUndefined();
    expect(seen[0]!.headers["anthropic-version"]).toBeUndefined();
    expect(seen[0]!.body["anthropic_version"]).toBe("vertex-2023-10-16");
    expect(seen[0]!.body).not.toHaveProperty("model");
    expect(seen[0]!.body).not.toHaveProperty("stream");
    expect(seen[0]!.body["max_tokens"]).toBe(4096);
    expect(JSON.stringify(seen[0]!.body["messages"])).toContain("ping");
  });

  it("uses the regional host for a region and keeps an @date suffix in the URL", async () => {
    const { seen, fetch } = recorder(() => json(MESSAGE));
    const provider = createVertexAnthropicProvider({
      project: "my-proj",
      location: "us-east5",
      model: "claude-3-5-sonnet-v2@20241022",
      tokenSource: async () => "t",
      fetch
    });
    await provider.generate(request("ping"));
    expect(seen[0]!.url).toBe("https://us-east5-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-east5/publishers/anthropic/models/claude-3-5-sonnet-v2@20241022:rawPredict");
    expect(provider.id).toBe("vertex-anthropic:claude-3-5-sonnet-v2@20241022@us-east5");
    expect(vertexAnthropicBaseUrl("global")).toBe("https://aiplatform.googleapis.com/v1");
    expect(vertexAnthropicBaseUrl("europe-west1")).toBe("https://europe-west1-aiplatform.googleapis.com/v1");
  });

  it("uses the multi-region hosts for us and eu (Google, use-partner-models: aiplatform.<us|eu>.rep.googleapis.com)", async () => {
    expect(vertexAnthropicBaseUrl("us")).toBe("https://aiplatform.us.rep.googleapis.com/v1");
    expect(vertexAnthropicBaseUrl("eu")).toBe("https://aiplatform.eu.rep.googleapis.com/v1");
    const { seen, fetch } = recorder(() => json(MESSAGE));
    await make(fetch, "eu").generate(request("ping"));
    expect(seen[0]!.url).toBe("https://aiplatform.eu.rep.googleapis.com/v1/projects/my-proj/locations/eu/publishers/anthropic/models/claude-haiku-4-5:rawPredict");
  });

  it("refuses a URL image before sending, and sends a base64 image as is", async () => {
    const { seen, fetch } = recorder(() => json(MESSAGE));
    const withImage = (part: Record<string, unknown>) =>
      request("x", { messages: [{ role: "user", content: [{ type: "text", text: "look" }, part as never] }] });
    const error = (await make(fetch).generate(withImage({ type: "image", url: "https://example.com/a.png" })).catch((caught: Error) => caught)) as Error;
    expect(error.message).toMatch(/does not accept URL image or document sources/);
    expect(seen).toHaveLength(0);
    await make(fetch).generate(withImage({ type: "image", data: "aGk=", mimeType: "image/png" }));
    expect(JSON.stringify(seen[0]!.body)).toContain('"type":"base64"');
  });

  it("refuses a project, location or model that could change the URL path", async () => {
    const { fetch } = recorder(() => json(MESSAGE));
    expect(() => make(fetch, "global", { project: "a/../b" })).toThrow(/not a valid name/);
    expect(() => vertexAnthropicBaseUrl("us/evil")).toThrow(/not a valid name/);
    expect(() => make(fetch, "global", { model: "m:rawPredict?x=1" })).toThrow(/not a valid name/);
  });

  it("sends tools and parses a tool_use reply back to the declared tool name", async () => {
    const { seen, fetch } = recorder(() =>
      json({ ...MESSAGE, stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu_1", name: "get_weather", input: { city: "Paris" } }] })
    );
    const response = await make(fetch).generate(
      request("weather?", { tools: [{ name: "get_weather", description: "Weather", inputSchema: { type: "object", properties: { city: { type: "string" } } } }] })
    );
    // A first request that offers tools caches its prefix from turn one (the last tool carries the breakpoint).
    expect(seen[0]!.body["tools"]).toEqual([{ name: "get_weather", description: "Weather", input_schema: { type: "object", properties: { city: { type: "string" } } }, cache_control: { type: "ephemeral", ttl: "1h" } }]);
    expect(response.toolCalls).toMatchObject([{ id: "tu_1", name: "get_weather", arguments: { city: "Paris" } }]);
  });

  it("streams through streamRawPredict with stream: true and parses the SSE events", async () => {
    const { seen, fetch } = recorder(() =>
      sse([
        ["message_start", { type: "message_start", message: { ...MESSAGE, content: [], usage: { input_tokens: 9, output_tokens: 1 } } }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "po" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ng" } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }],
        ["message_stop", { type: "message_stop" }]
      ])
    );
    const events: ModelStreamEvent[] = [];
    for await (const event of make(fetch).stream!(request("ping"))) events.push(event);
    expect(seen[0]!.url).toMatch(/\/publishers\/anthropic\/models\/claude-haiku-4-5:streamRawPredict$/);
    expect(seen[0]!.body["stream"]).toBe(true);
    expect(seen[0]!.body["anthropic_version"]).toBe("vertex-2023-10-16");
    expect(seen[0]!.headers["accept"]).toBe("text/event-stream");
    const done = events.find((event) => event.kind === "model.stream.completed");
    expect(done).toMatchObject({ response: { content: "pong" } });
  });

  it("streams a tool call", async () => {
    const { fetch } = recorder(() =>
      sse([
        ["message_start", { type: "message_start", message: { ...MESSAGE, content: [] } }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_2", name: "get_weather", input: {} } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"city\":" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "\"Rome\"}" } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 8 } }],
        ["message_stop", { type: "message_stop" }]
      ])
    );
    const events: ModelStreamEvent[] = [];
    const tools = [{ name: "get_weather", description: "Weather", inputSchema: { type: "object" } }];
    for await (const event of make(fetch).stream!(request("w", { tools }))) events.push(event);
    const call = events.find((event) => event.kind === "model.stream.tool_call");
    expect(call).toMatchObject({ toolCall: { id: "tu_2", name: "get_weather", arguments: { city: "Rome" } } });
  });

  it("marks the system prompt and last tool for caching when promptCaching is on, and sends thinking", async () => {
    const { seen, fetch } = recorder(() => json(MESSAGE));
    const tools = [{ name: "t", description: "d", inputSchema: { type: "object" } }];
    await make(fetch, "global", { promptCaching: true, promptCacheTtl: false, thinkingBudget: 2048 }).generate(request("x", { tools }));
    expect(seen[0]!.body["system"]).toEqual([{ type: "text", text: "Be brief.", cache_control: { type: "ephemeral" } }]);
    expect((seen[0]!.body["tools"] as { cache_control?: unknown }[])[0]!.cache_control).toEqual({ type: "ephemeral" });
    expect(seen[0]!.body["thinking"]).toEqual({ type: "enabled", budget_tokens: 2048 });
    expect(seen[0]!.headers["anthropic-beta"]).toBeUndefined();
  });

  it("keeps native structured output off (output_config) unless asked", async () => {
    const { seen, fetch } = recorder(() => json(MESSAGE));
    const responseFormat = { type: "json_schema" as const, name: "r", schema: { type: "object", properties: { a: { type: "string" } }, required: ["a"] } };
    await make(fetch).generate(request("x", { responseFormat } as Partial<ModelRequest>));
    expect(seen[0]!.body).not.toHaveProperty("output_config");
  });
});

describe("Claude on Vertex AI errors", () => {
  it("explains a 404 as a model that is not enabled, with the status and Google's own text kept", async () => {
    const google = JSON.stringify({ error: { code: 404, message: "Publisher Model `publishers/anthropic/models/claude-haiku-4-5` not found.", status: "NOT_FOUND" } });
    const { fetch } = recorder(() => new Response(google, { status: 404 }));
    const error = await make(fetch).generate(request("x")).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("failed: 404");
    expect(message).toContain("NOT_FOUND");
    expect(message).toContain("Model Garden");
    expect(message).toContain("my-proj");
    expect(message).not.toContain("ya29.test");
  });

  it("explains a 403 with the role and API to enable", async () => {
    const { fetch } = recorder(() => new Response(JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED" } }), { status: 403 }));
    const error = (await make(fetch).generate(request("x")).catch((caught: Error) => caught)) as Error;
    expect(error.message).toMatch(/failed: 403.*PERMISSION_DENIED[\s\S]*roles\/aiplatform\.user/);
  });

  it("words a 429 by location", async () => {
    const quota = () => new Response("{}", { status: 429 });
    const global = (await make(recorder(quota).fetch).generate(request("x")).catch((caught: Error) => caught)) as Error;
    expect(global.message).toMatch(/Quota[^\n]*in global is used up; request more\.$/);
    const regional = (await make(recorder(quota).fetch, "us-east5").generate(request("x")).catch((caught: Error) => caught)) as Error;
    expect(regional.message).toMatch(/or use the global location\.$/);
  });

  it("leaves other errors as Google sent them", async () => {
    const { fetch } = recorder(() => new Response("{\"error\":{\"code\":400,\"message\":\"bad\"}}", { status: 400 }));
    const error = (await make(fetch).generate(request("x")).catch((caught: Error) => caught)) as Error;
    expect(error.message).toBe("Model provider vertex-anthropic:claude-haiku-4-5 failed: 400 {\"error\":{\"code\":400,\"message\":\"bad\"}}");
  });
});

describe("the vertex-anthropic: route", () => {
  function keyFile(projectId?: string): string {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const dir = mkdtempSync(join(tmpdir(), "omega-vertex-anthropic-"));
    const file = join(dir, "sa.json");
    writeFileSync(
      file,
      JSON.stringify({ client_email: "sa@my-proj.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), token_uri: "https://oauth2.test/token", ...(projectId ? { project_id: projectId } : {}) })
    );
    return file;
  }

  it("mints a token from the key file, takes the project from the key and the location from the environment", async () => {
    const urls: string[] = [];
    const auth: (string | null)[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(String(url));
      if (String(url) === "https://oauth2.test/token") return json({ access_token: "ya29.minted", expires_in: 3600 });
      auth.push(new Headers(init?.headers).get("authorization"));
      return json(MESSAGE);
    }) as typeof fetch;
    const provider = createProviderFromModel("vertex-anthropic:claude-sonnet-4-5", {
      env: { OMEGA_VERTEX_CREDS: keyFile("from-key"), OMEGA_VERTEX_LOCATION: "us-east5" },
      fetch: fetchImpl
    });
    expect(provider.id).toBe("vertex-anthropic:claude-sonnet-4-5");
    await provider.generate(request("ping"));
    expect(urls[1]).toBe("https://us-east5-aiplatform.googleapis.com/v1/projects/from-key/locations/us-east5/publishers/anthropic/models/claude-sonnet-4-5:rawPredict");
    expect(auth).toEqual(["Bearer ya29.minted"]);
  });

  it("lets OMEGA_VERTEX_PROJECT win over the key, and an apiKey option stand for an access token", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      urls.push(String(url));
      return json(MESSAGE);
    }) as typeof fetch;
    await createProviderFromModel("vertex-anthropic:claude-haiku-4-5", { env: { OMEGA_VERTEX_CREDS: keyFile("from-key"), OMEGA_VERTEX_PROJECT: "named" }, fetch: (async (u: string | URL | Request, i?: RequestInit) => (String(u).includes("oauth2") || String(u).includes("token") ? json({ access_token: "t", expires_in: 3600 }) : fetchImpl(u, i))) as typeof fetch }).generate(request("x"));
    expect(urls.at(-1)).toContain("/projects/named/");
    const tokenOnly = createProviderFromModel("vertex-anthropic:claude-haiku-4-5", { apiKey: "ya29.given", env: { GOOGLE_CLOUD_PROJECT: "p2" }, fetch: fetchImpl });
    await tokenOnly.generate(request("x"));
    expect(urls.at(-1)).toContain("/projects/p2/locations/global/");
  });

  it("names what is missing", () => {
    expect(() => createProviderFromModel("vertex-anthropic:claude-haiku-4-5", { env: {} })).toThrow(/OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS/);

  });

  it("builds without reading the key, and the first call names a bad file or a missing project", async () => {
    const never = (async () => json(MESSAGE)) as typeof fetch;
    const missing = createProviderFromModel("vertex-anthropic:claude-haiku-4-5", { env: { OMEGA_VERTEX_CREDS: join(tmpdir(), "no-such-key.json") }, fetch: never });
    await expect(missing.generate(request("x"))).rejects.toThrow(/could not be read/);
    const noProject = createProviderFromModel("vertex-anthropic:claude-haiku-4-5", { env: { OMEGA_VERTEX_CREDS: keyFile() }, fetch: never });
    await expect(noProject.generate(request("x"))).rejects.toThrow(/needs a project/);
  });

  it("is described by describeModelRoute", () => {
    expect(describeModelRoute("vertex-anthropic:claude-haiku-4-5", { env: {} })).toMatchObject({
      vendor: "vertex-anthropic",
      source: "native",
      requiredEnv: [["OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "GOOGLE_APPLICATION_CREDENTIALS"]]
    });
  });
});

import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runAgent } from "./framework.js";
import { describeModelRoute } from "./model-route-description.js";
import { createProviderFromModel } from "./models.js";
import "./native-protocol-routes.js";
import type { AgentSpec, ModelRequest } from "./types.js";

/**
 * `ollama:` and `vertex:` as model-string prefixes: a recording `fetch` stands in for the server, so the tests
 * read the URL, the auth header, the model id and the body each provider sends, and need no key and no network.
 * The real servers are exercised by `ollama-chat.live.test.ts` and the live model matrix.
 */

const agent: AgentSpec = { id: "agent_local", name: "Probe", instructions: "Answer.", model: "x", sandbox: { mode: "none" } };
const tool = { name: "get_weather", description: "Weather.", inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } };
const request = (extra: Partial<ModelRequest> = {}): ModelRequest => ({ agent, messages: [{ role: "user", content: "Weather in Paris?" }], tools: [tool], modalities: ["text"], ...extra });

interface Seen { readonly url: string; readonly headers: Record<string, string>; readonly body: Record<string, any> }

/** A JSON body, or `{}` for the form-encoded token exchange. */
function parseBody(body: BodyInit | null | undefined): Record<string, any> {
  try {
    return body === undefined || body === null ? {} : (JSON.parse(String(body)) as Record<string, any>);
  } catch {
    return {};
  }
}

function recorder(respond: (seen: Seen) => Response): { seen: Seen[]; fetch: typeof fetch } {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
    const entry = { url: String(input instanceof Request ? input.url : input), headers, body: parseBody(init?.body) };
    seen.push(entry);
    return respond(entry);
  }) as typeof fetch;
  return { seen, fetch: fetchImpl };
}

describe("ollama:", () => {
  const reply = () => Response.json({
    model: "qwen2.5:0.5b",
    message: { role: "assistant", content: "", tool_calls: [{ function: { name: "get_weather", arguments: { city: "Paris" } } }] },
    done: true,
    done_reason: "stop",
    prompt_eval_count: 3,
    eval_count: 2
  });

  it("builds the native /api/chat provider on the default local server, with the spec as its id", async () => {
    const { seen, fetch } = recorder(reply);
    const provider = createProviderFromModel("ollama:qwen2.5:0.5b", { env: {}, fetch });
    const response = await provider.generate(request());
    expect(provider.id).toBe("ollama:qwen2.5:0.5b");
    expect(seen[0]!.url).toBe("http://localhost:11434/api/chat");
    expect(seen[0]!.headers.authorization).toBeUndefined();
    expect(seen[0]!.body.model).toBe("qwen2.5:0.5b");
    expect(seen[0]!.body.tools[0].function.name).toBe("get_weather");
    expect(response.toolCalls?.[0]).toMatchObject({ name: "get_weather", arguments: { city: "Paris" } });
  });

  it("reads OLLAMA_HOST with or without a scheme, and OLLAMA_API_KEY as a Bearer token", async () => {
    const bare = recorder(reply);
    await createProviderFromModel("ollama:m", { env: { OLLAMA_HOST: "gpu-box:11500/" }, fetch: bare.fetch }).generate(request());
    expect(bare.seen[0]!.url).toBe("http://gpu-box:11500/api/chat");
    const cloud = recorder(reply);
    await createProviderFromModel("ollama:m", { env: { OLLAMA_HOST: "https://ollama.com", OLLAMA_API_KEY: "k-cloud" }, fetch: cloud.fetch }).generate(request());
    expect(cloud.seen[0]!.url).toBe("https://ollama.com/api/chat");
    expect(cloud.seen[0]!.headers.authorization).toBe("Bearer k-cloud");
  });

  it("reads OLLAMA_HOST like Ollama: default port 11434, 0.0.0.0 is this machine", async () => {
    const cases: Record<string, string> = {
      "0.0.0.0": "http://127.0.0.1:11434/api/chat",
      "localhost": "http://localhost:11434/api/chat",
      "127.0.0.1": "http://127.0.0.1:11434/api/chat",
      "10.0.0.5:9999": "http://10.0.0.5:9999/api/chat",
      "0.0.0.0:11500": "http://127.0.0.1:11500/api/chat",
      "http://127.0.0.1:11434/": "http://127.0.0.1:11434/api/chat",
      "http://gpu-box": "http://gpu-box:11434/api/chat",
      "https://ollama.example.com": "https://ollama.example.com/api/chat"
    };
    for (const [host, url] of Object.entries(cases)) {
      const { seen, fetch } = recorder(() => Response.json({}));
      const provider = createProviderFromModel("ollama:qwen2.5:3b", { env: { OLLAMA_HOST: host }, fetch });
      await provider.generate(request()).catch(() => undefined);
      expect(seen[0]?.url, host).toBe(url);
    }
  });

  it("surfaces the server's error status", async () => {
    const { fetch } = recorder(() => new Response("{\"error\":\"model 'nope' not found\"}", { status: 404 }));
    await expect(createProviderFromModel("ollama:nope", { env: {}, fetch }).generate(request())).rejects.toThrow(/404.*not found/);
  });

  it("is described without a provider, and never ollama-cloud:", () => {
    expect(describeModelRoute("ollama:m", { env: {} })).toMatchObject({ source: "omega", requestUrl: "http://localhost:11434/api/chat", requiredEnv: [] });
    expect(describeModelRoute("ollama-cloud:m", { env: {} }).requestUrl).toBe("https://ollama.com/v1/chat/completions");
  });
});

describe("vertex:", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-vertex-prefix-"));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const file = join(dir, "sa.json");
  writeFileSync(file, JSON.stringify({ client_email: "probe@probe-project.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }), project_id: "probe-project" }));
  const bare = join(dir, "no-project.json");
  writeFileSync(bare, JSON.stringify({ client_email: "probe@example.iam.gserviceaccount.com", private_key: "k" }));

  const respond = (seen: Seen): Response =>
    seen.url.includes("oauth2") || seen.url.includes("token")
      ? Response.json({ access_token: "ya29.probe", expires_in: 3600, token_type: "Bearer" })
      : Response.json({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "get_weather", args: { city: "Paris" } } }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } });

  it("builds the native Gemini provider from the service-account file, project and location", async () => {
    const { seen, fetch } = recorder(respond);
    const provider = createProviderFromModel("vertex:gemini-3.5-flash", { env: { OMEGA_VERTEX_CREDS: file }, fetch });
    expect(provider.id).toBe("vertex:gemini-3.5-flash");
    const response = await provider.generate(request());
    const call = seen.find((entry) => entry.url.includes("generateContent"))!;
    expect(call.url).toBe("https://aiplatform.googleapis.com/v1/projects/probe-project/locations/global/publishers/google/models/gemini-3.5-flash:generateContent");
    expect(call.headers.authorization).toBe("Bearer ya29.probe");
    expect(response.toolCalls?.[0]).toMatchObject({ name: "get_weather", arguments: { city: "Paris" } });
  });

  it("reads GOOGLE_CLOUD_PROJECT over the file, and the region from the spec's @region suffix", async () => {
    const { seen, fetch } = recorder(respond);
    const spec = "vertex:gemini-3.5-flash@us-central1";
    const provider = createProviderFromModel(spec, { env: { OMEGA_VERTEX_CREDS: file, GOOGLE_CLOUD_PROJECT: "other", GOOGLE_CLOUD_LOCATION: "us-central1" }, fetch });
    expect(provider.id).toBe(spec);
    await provider.generate(request());
    expect(seen.find((entry) => entry.url.includes("generateContent"))!.url).toContain("us-central1-aiplatform.googleapis.com/v1/projects/other/locations/us-central1/publishers/google/models/gemini-3.5-flash:");
  });

  it("runs through runAgent with a regional spec and GOOGLE_CLOUD_LOCATION set (provider id equals the spec)", async () => {
    const answer = (seen: Seen): Response =>
      seen.url.includes("oauth2") || seen.url.includes("token")
        ? Response.json({ access_token: "ya29.probe", expires_in: 3600, token_type: "Bearer" })
        : new Response(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "42" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    const { fetch } = recorder(answer);
    const spec = "vertex:gemini-3.5-flash@us-central1";
    const provider = createProviderFromModel(spec, { env: { OMEGA_VERTEX_CREDS: file, GOOGLE_CLOUD_LOCATION: "us-central1" }, fetch });
    const result = await runAgent({ name: "Probe", instructions: "Answer.", model: spec }, "27 + 15?", { providers: [provider] });
    expect(JSON.stringify(result)).toContain("42");
  });

  it("refuses a bare vertex: spec while GOOGLE_CLOUD_LOCATION names a region, and says how to fix it", () => {
    expect(() => createProviderFromModel("vertex:gemini-3.5-flash", { env: { OMEGA_VERTEX_CREDS: file, GOOGLE_CLOUD_LOCATION: "us-central1" } })).toThrow(
      "write 'vertex:gemini-3.5-flash@us-central1' or unset GOOGLE_CLOUD_LOCATION"
    );
    expect(() => createProviderFromModel("vertex:gemini-3.5-flash", { env: { OMEGA_VERTEX_CREDS: file, GOOGLE_CLOUD_LOCATION: "global" } })).not.toThrow();
    expect(() => createProviderFromModel("vertex:gemini-3.5-flash@", { env: { OMEGA_VERTEX_CREDS: file } })).toThrow("no region");
  });

  it("names what is missing instead of a vendor 401", () => {
    expect(() => createProviderFromModel("vertex:m", { env: {} })).toThrow("Vertex credentials are required; set one of OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS");
    expect(() => createProviderFromModel("vertex:m", { env: { OMEGA_VERTEX_CREDS: bare } })).toThrow("needs a Google Cloud project: set GOOGLE_CLOUD_PROJECT");
    expect(() => createProviderFromModel("vertex:m", { env: { OMEGA_VERTEX_CREDS: join(dir, "missing.json") } })).toThrow("not readable");
  });
});

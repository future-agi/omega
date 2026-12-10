import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runAgent, tool } from "../framework.js";
import "../native-protocol-routes.js";
import type { ModelRequest } from "../types.js";
import { createVertexGeminiProvider } from "../vertex-auth.js";
import { withCallBudget } from "./call-budget.js";
import { LIVE_ENV_VARS, createLiveModel, isLive, liveModelName, liveModelSpec, liveOrScripted } from "./live-model.js";

// Every test passes its own `env`: nothing here reads process.env, so a key or a credential file in the
// shell that runs the suite is never read.

const add = tool({ name: "add", description: "Add two numbers.", inputSchema: { a: "number", b: "number" }, execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b }) });
const request = (text: string): ModelRequest => ({ agent: { id: "a", name: "a", instructions: "", model: "m" }, messages: [{ role: "user", content: text }], tools: [], modalities: ["text"] });

const dir = mkdtempSync(join(tmpdir(), "omega-live-model-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
/** A fake service-account key file (never a real one). */
function keyFile(name: string, content: Record<string, unknown>): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(content));
  return path;
}
const SA = { client_email: "cookbook@example.iam.gserviceaccount.com", private_key: "not-used-until-a-call", project_id: "from-key" };

/** A fetch that records each request and answers 418, so a provider's call fails without the network. */
function recordingFetch() {
  const sent: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => (headers[name] = value));
    sent.push({ url: String(url), headers, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    return new Response("refused by the test", { status: 418 });
  }) as typeof globalThis.fetch;
  return { sent, fetch };
}

describe("liveModelSpec, isLive and liveModelName", () => {
  it("OMEGA_LIVE_MODEL wins; OMEGA_LIVE_VERTEX=1 alone means vertex plus OMEGA_VERTEX_MODEL", () => {
    expect(liveModelSpec({})).toBeUndefined();
    expect(liveModelSpec({ OMEGA_LIVE_MODEL: "  " })).toBeUndefined();
    expect(liveModelSpec({ OMEGA_LIVE_MODEL: " groq:openai/gpt-oss-20b " })).toBe("groq:openai/gpt-oss-20b");
    expect(liveModelSpec({ OMEGA_LIVE_VERTEX: "1" })).toBe("vertex:gemini-3.5-flash");
    expect(liveModelSpec({ OMEGA_LIVE_VERTEX: "1", OMEGA_VERTEX_MODEL: "gemini-2.5-flash" })).toBe("vertex:gemini-2.5-flash");
    expect(liveModelSpec({ OMEGA_LIVE_VERTEX: "true" })).toBeUndefined();
    expect(liveModelSpec({ OMEGA_LIVE_VERTEX: "1", OMEGA_LIVE_MODEL: "openai:gpt-4o-mini" })).toBe("openai:gpt-4o-mini");
    expect(isLive({})).toBe(false);
    expect(isLive({ OMEGA_LIVE_MODEL: "openai:gpt-4o-mini" })).toBe(true);
  });

  it("ignores OMEGA_LIVE_MODEL in any env that carries NODE_TEST_CONTEXT", () => {
    const underTest = { NODE_TEST_CONTEXT: "child-v8", OMEGA_LIVE_MODEL: "openai:gpt-4o-mini", OPENAI_API_KEY: "placeholder" };
    expect(liveModelSpec(underTest)).toBeUndefined();
    expect(isLive(underTest)).toBe(false);
    expect(liveModelName(underTest)).toBeUndefined();
    expect(liveOrScripted({ scripted: { id: "still-keyless", turns: ["x"] }, env: underTest }).id).toBe("still-keyless");
    expect(liveModelSpec({ NODE_TEST_CONTEXT: "1", OMEGA_LIVE_VERTEX: "1" })).toBe("vertex:gemini-3.5-flash");
  });

  it("still reads OMEGA_LIVE_VERTEX=1 under NODE_TEST_CONTEXT, as the docs warn: a keyless test deletes it", () => {
    // The module TSDoc and reference/core/testing.md say so. If this ever flips, change both.
    const underTest = { NODE_TEST_CONTEXT: "child-v8", OMEGA_LIVE_VERTEX: "1", OMEGA_VERTEX_CREDS: keyFile("node-test.json", SA) };
    expect(liveOrScripted({ scripted: { id: "keyless", turns: ["x"] }, env: underTest }).id).toBe("vertex:gemini-3.5-flash");
    const { OMEGA_LIVE_VERTEX: _deleted, ...keyless } = underTest;
    expect(liveOrScripted({ scripted: { id: "keyless", turns: ["x"] }, env: keyless }).id).toBe("keyless");
  });

  it("names the model a live run bills: the spec, plus @<location> for vertex: outside global", () => {
    expect(liveModelName({})).toBeUndefined();
    expect(liveModelName({ OMEGA_LIVE_MODEL: "groq:openai/gpt-oss-20b" })).toBe("groq:openai/gpt-oss-20b");
    expect(liveModelName({ OMEGA_LIVE_MODEL: "openai-compatible:qwen2.5:7b-instruct" })).toBe("openai-compatible:qwen2.5:7b-instruct");
    expect(liveModelName({ OMEGA_LIVE_MODEL: "vertex:gemini-2.5-flash", OMEGA_VERTEX_LOCATION: "us-central1" })).toBe("vertex:gemini-2.5-flash@us-central1");
    expect(liveModelName({ OMEGA_LIVE_VERTEX: "1" })).toBe("vertex:gemini-3.5-flash");
  });

  it("LIVE_ENV_VARS lists the nine switches and settings", () => {
    expect(LIVE_ENV_VARS).toEqual([
      "OMEGA_LIVE_MODEL", "OMEGA_LIVE_VERTEX", "OMEGA_LIVE_BASE_URL", "OMEGA_LIVE_API_KEY", "OMEGA_VERTEX_CREDS",
      "OMEGA_VERTEX_PROJECT", "OMEGA_VERTEX_LOCATION", "OMEGA_VERTEX_MODEL", "OMEGA_LIVE_SPEND_LOG"
    ]);
    expect(Object.isFrozen(LIVE_ENV_VARS)).toBe(true);
  });
});

// What each prefix must reach: the vendor's endpoint, the key variable it reads, the header the key
// travels in, and the model name on the wire.
const ROUTES: readonly [string, string, string, string, string][] = [
  ["openai:gpt-4o-mini", "https://api.openai.com/v1/responses", "OPENAI_API_KEY", "authorization", "gpt-4o-mini"],
  ["anthropic:claude-sonnet-4-6", "https://api.anthropic.com/v1/messages", "ANTHROPIC_API_KEY", "x-api-key", "claude-sonnet-4-6"],
  ["claude:claude-sonnet-4-6", "https://api.anthropic.com/v1/messages", "ANTHROPIC_API_KEY", "x-api-key", "claude-sonnet-4-6"],
  ["google:gemini-3.5-flash", "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", "GEMINI_API_KEY", "authorization", "gemini-3.5-flash"],
  ["gemini:gemini-3.5-flash", "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", "GEMINI_API_KEY", "authorization", "gemini-3.5-flash"],
  ["groq:openai/gpt-oss-20b", "https://api.groq.com/openai/v1/chat/completions", "GROQ_API_KEY", "authorization", "openai/gpt-oss-20b"],
  ["openrouter:qwen/qwen3-coder", "https://openrouter.ai/api/v1/chat/completions", "OPENROUTER_API_KEY", "authorization", "qwen/qwen3-coder"],
  ["xai:grok-4", "https://api.x.ai/v1/chat/completions", "XAI_API_KEY", "authorization", "grok-4"],
  ["grok:grok-4", "https://api.x.ai/v1/chat/completions", "XAI_API_KEY", "authorization", "grok-4"],
  ["deepseek:deepseek-chat", "https://api.deepseek.com/v1/chat/completions", "DEEPSEEK_API_KEY", "authorization", "deepseek-chat"],
  ["mistral:mistral-large-latest", "https://api.mistral.ai/v1/chat/completions", "MISTRAL_API_KEY", "authorization", "mistral-large-latest"]
];

describe("createLiveModel", () => {
  it("sends each vendor prefix to its endpoint, with only its own key, and no network", async () => {
    // Every vendor's key is set at once, each to a different value: a request must carry its own only.
    const env = Object.fromEntries(ROUTES.map(([, , keyVar]) => [keyVar, `key-for-${keyVar}`]));
    for (const [spec, url, keyVar, header, wireModel] of ROUTES) {
      const { sent, fetch } = recordingFetch();
      const model = createLiveModel(spec, { env, fetch });
      expect(model.id, spec).toBe(spec);
      await expect(model.generate(request("hi"))).rejects.toThrow(/418/);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.url, spec).toBe(url);
      expect(sent[0]!.body.model, spec).toBe(wireModel);
      expect(sent[0]!.headers[header], spec).toBe(header === "authorization" ? `Bearer key-for-${keyVar}` : `key-for-${keyVar}`);
      const everything = JSON.stringify(sent[0]);
      for (const other of Object.values(env).filter((value) => value !== `key-for-${keyVar}`)) {
        expect(everything.includes(other), `${spec} carried another vendor's key`).toBe(false);
      }
    }
  });

  it("serves every vendor createProviderFromModel routes: azure, a native protocol and a models.dev vendor", async () => {
    const azure = recordingFetch();
    const azureModel = createLiveModel("azure:my-gpt-4o", {
      env: { AZURE_OPENAI_API_KEY: "azure-key", AZURE_OPENAI_ENDPOINT: "https://my-resource.openai.azure.com" },
      fetch: azure.fetch
    });
    await expect(azureModel.generate(request("hi"))).rejects.toThrow(/418/);
    expect(azure.sent[0]!.url).toBe("https://my-resource.openai.azure.com/openai/deployments/my-gpt-4o/chat/completions?api-version=2024-10-21");
    expect(azure.sent[0]!.headers["api-key"]).toBe("azure-key");

    expect(createLiveModel("cohere:command-r", { env: { COHERE_API_KEY: "co" } }).id).toBe("cohere:command-r");
    expect(createLiveModel("cohere:command-r", { env: { CO_API_KEY: "co" } }).id).toBe("cohere:command-r");

    const catalog = recordingFetch();
    const cerebras = createLiveModel("cerebras:llama-3.3-70b", { env: { CEREBRAS_API_KEY: "cb" }, fetch: catalog.fetch });
    await expect(cerebras.generate(request("hi"))).rejects.toThrow(/418/);
    expect(catalog.sent[0]!.headers.authorization).toBe("Bearer cb");
  });

  it("reaches any Chat Completions server at OMEGA_LIVE_BASE_URL for openai-compatible:<model>", async () => {
    const keyless = recordingFetch();
    const local = createLiveModel("openai-compatible:qwen2.5:7b-instruct", { env: { OMEGA_LIVE_BASE_URL: "http://localhost:11434/v1" }, fetch: keyless.fetch });
    expect(local.id).toBe("openai-compatible:qwen2.5:7b-instruct");
    await expect(local.generate(request("hi"))).rejects.toThrow(/418/);
    expect(keyless.sent[0]!.url).toBe("http://localhost:11434/v1/chat/completions");
    expect(keyless.sent[0]!.body.model, "the model keeps its own colons").toBe("qwen2.5:7b-instruct");
    expect(keyless.sent[0]!.headers.authorization, "no key, no header").toBeUndefined();

    const keyed = recordingFetch();
    const hosted = createLiveModel("openai-compatible:my-model", {
      env: { OMEGA_LIVE_BASE_URL: "https://llm.internal.example/v1", OMEGA_LIVE_API_KEY: "internal-key" },
      fetch: keyed.fetch
    });
    await expect(hosted.generate(request("hi"))).rejects.toThrow(/418/);
    expect(keyed.sent[0]!.url).toBe("https://llm.internal.example/v1/chat/completions");
    expect(keyed.sent[0]!.headers.authorization).toBe("Bearer internal-key");
  });

  it("refuses a spec it cannot serve before any request, and says what to set", () => {
    const { sent, fetch } = recordingFetch();
    const refuse = (spec: string, env: Record<string, string>, message: string | RegExp) =>
      expect(() => createLiveModel(spec, { env: { OMEGA_LIVE_MODEL: spec, ...env }, fetch })).toThrow(message);
    refuse("openai:gpt-4o-mini", {}, /^OMEGA_LIVE_MODEL=openai:gpt-4o-mini needs OPENAI_API_KEY\. Set it, or unset OMEGA_LIVE_MODEL to run keyless\.$/);
    refuse("google:gemini-3.5-flash", { GOOGLE_AI_KEY: "ignored" }, "needs GEMINI_API_KEY or GOOGLE_API_KEY");
    refuse("groq:openai/gpt-oss-120b", { GROQ_API_KEY: "   " }, "needs GROQ_API_KEY");
    refuse("azure:my-gpt-4o", { AZURE_OPENAI_API_KEY: "k" }, "OMEGA_LIVE_MODEL=azure:my-gpt-4o needs AZURE_OPENAI_ENDPOINT.");
    refuse("cohere:command-r", {}, "needs COHERE_API_KEY or CO_API_KEY.");
    refuse("nonesuch:llama3", {}, "OMEGA_LIVE_MODEL=nonesuch:llama3: Unknown model vendor 'nonesuch' in 'nonesuch:llama3'.");
    refuse("constructor:x", {}, "Unknown model vendor 'constructor'");
    refuse("echo:hello", {}, "Unknown model vendor 'echo'");
    refuse("gpt-4o-mini", {}, "name the model as <vendor>:<model>");
    refuse("openai:", { OPENAI_API_KEY: "k" }, "name the model as <vendor>:<model>");
    refuse("openai-compatible:qwen2.5", {}, /OMEGA_LIVE_MODEL=openai-compatible:qwen2\.5 needs OMEGA_LIVE_BASE_URL/);
    refuse("vertex:gemini-2.5-flash", {}, /^OMEGA_LIVE_MODEL=vertex:gemini-2\.5-flash needs OMEGA_VERTEX_CREDS/);
    expect(sent).toHaveLength(0);
  });

  it("names the createLiveModel call, not a variable, when no variable named the spec", () => {
    const { sent, fetch } = recordingFetch();
    const messages: string[] = [];
    const refuse = (spec: string, env: Record<string, string>, message: RegExp) => {
      expect(() => createLiveModel(spec, { env, fetch })).toThrow(message);
      try {
        createLiveModel(spec, { env, fetch });
      } catch (error) {
        messages.push((error as Error).message);
      }
    };
    refuse("openai:gpt-4o-mini", {}, /^createLiveModel\("openai:gpt-4o-mini"\) needs OPENAI_API_KEY\.$/);
    refuse("azure:my-gpt-4o", { AZURE_OPENAI_API_KEY: "k" }, /^createLiveModel\("azure:my-gpt-4o"\) needs AZURE_OPENAI_ENDPOINT\.$/);
    refuse("nonesuch:llama3", {}, /^createLiveModel\("nonesuch:llama3"\): Unknown model vendor 'nonesuch' in 'nonesuch:llama3'\./);
    refuse("gpt-4o-mini", {}, /^createLiveModel\("gpt-4o-mini"\): name the model as <vendor>:<model>/);
    refuse("openai-compatible:qwen2.5", {}, /^createLiveModel\("openai-compatible:qwen2\.5"\) needs OMEGA_LIVE_BASE_URL: /);
    refuse(
      "vertex:gemini-2.5-flash",
      {},
      /^createLiveModel\("vertex:gemini-2\.5-flash"\) needs OMEGA_VERTEX_CREDS set to the path of a Vertex AI service-account key file \(OMEGA_VERTEX_SA and GOOGLE_APPLICATION_CREDENTIALS are read too\)\.$/
    );
    // OMEGA_LIVE_MODEL names another spec, or is ignored under node --test: either way it did not ask for this one.
    refuse("openai:gpt-4o-mini", { OMEGA_LIVE_MODEL: "anthropic:claude-sonnet-4-6" }, /^createLiveModel\("openai:gpt-4o-mini"\) needs OPENAI_API_KEY\.$/);
    refuse("openai:gpt-4o-mini", { NODE_TEST_CONTEXT: "child-v8", OMEGA_LIVE_MODEL: "openai:gpt-4o-mini" }, /^createLiveModel\("openai:gpt-4o-mini"\) needs OPENAI_API_KEY\.$/);
    expect(messages).toHaveLength(8);
    for (const message of messages) expect(message).not.toMatch(/OMEGA_LIVE_MODEL|OMEGA_LIVE_VERTEX|keyless/);
    expect(sent).toHaveLength(0);
  });

  it("names the variable when the spec came from it: liveModelSpec(env), or liveOrScripted", () => {
    const env = { OMEGA_LIVE_MODEL: " mistral:mistral-large-latest " };
    expect(() => createLiveModel(liveModelSpec(env)!, { env })).toThrow(
      /^OMEGA_LIVE_MODEL=mistral:mistral-large-latest needs MISTRAL_API_KEY\. Set it, or unset OMEGA_LIVE_MODEL to run keyless\.$/
    );
    expect(() => liveOrScripted({ scripted: { turns: ["x"] }, env })).toThrow(
      /^OMEGA_LIVE_MODEL=mistral:mistral-large-latest needs MISTRAL_API_KEY\. Set it, or unset OMEGA_LIVE_MODEL to run keyless\.$/
    );
    const vertex = { NODE_TEST_CONTEXT: "child-v8", OMEGA_LIVE_MODEL: "openai:gpt-4o-mini", OMEGA_LIVE_VERTEX: "1" };
    expect(() => liveOrScripted({ scripted: { turns: ["x"] }, env: vertex })).toThrow(/^OMEGA_LIVE_VERTEX=1 needs OMEGA_VERTEX_CREDS .* Unset it to run keyless\.$/);
  });

  it("ends a missing-variable refusal with the caller's otherwise instead of the keyless advice", () => {
    const { sent, fetch } = recordingFetch();
    const otherwise = "pass another vendor:model id";
    const named = { OMEGA_LIVE_MODEL: "groq:llama-3.3-70b-versatile" };
    expect(() => createLiveModel(liveModelSpec(named)!, { env: named, fetch, otherwise })).toThrow(
      /^OMEGA_LIVE_MODEL=groq:llama-3\.3-70b-versatile needs GROQ_API_KEY\. Set it, or pass another vendor:model id\.$/
    );
    expect(() => createLiveModel("openai:gpt-4o-mini", { env: {}, fetch, otherwise })).toThrow(
      /^createLiveModel\("openai:gpt-4o-mini"\) needs OPENAI_API_KEY\. Set it, or pass another vendor:model id\.$/
    );
    const vertex = { OMEGA_LIVE_VERTEX: "1" };
    expect(() => createLiveModel(liveModelSpec(vertex)!, { env: vertex, fetch, otherwise })).toThrow(
      /^OMEGA_LIVE_VERTEX=1 needs OMEGA_VERTEX_CREDS .*\(OMEGA_VERTEX_SA and GOOGLE_APPLICATION_CREDENTIALS are read too\)\. Set it, or pass another vendor:model id\.$/
    );
    // An empty otherwise ends the refusal at the variable's name; a trailing period is not doubled.
    expect(() => createLiveModel(liveModelSpec(named)!, { env: named, fetch, otherwise: "" })).toThrow(/^OMEGA_LIVE_MODEL=groq:llama-3\.3-70b-versatile needs GROQ_API_KEY\.$/);
    expect(() => createLiveModel("openai:gpt-4o-mini", { env: {}, fetch, otherwise: " see the README. " })).toThrow(
      /^createLiveModel\("openai:gpt-4o-mini"\) needs OPENAI_API_KEY\. Set it, or see the README\.$/
    );
    // A refusal that is not about a missing variable keeps its own wording.
    expect(() => createLiveModel("gpt-4o-mini", { env: {}, fetch, otherwise })).toThrow(
      /^createLiveModel\("gpt-4o-mini"\): name the model as <vendor>:<model>, such as openai:gpt-4o-mini\.$/
    );
    expect(sent).toHaveLength(0);
  });
});

describe("createLiveModel on Vertex AI", () => {
  it("builds Gemini on Vertex AI from the key file, with the spec's model and the OMEGA_VERTEX_* settings", () => {
    const creds = keyFile("sa-key", SA);
    const env = { OMEGA_LIVE_MODEL: "vertex:gemini-2.5-flash", OMEGA_VERTEX_CREDS: creds };
    expect(createLiveModel(liveModelSpec(env)!, { env }).id).toBe("vertex:gemini-2.5-flash");
    expect(createLiveModel("vertex:gemini-2.5-flash", { env: { ...env, OMEGA_VERTEX_LOCATION: "us-central1" } }).id).toBe("vertex:gemini-2.5-flash@us-central1");
  });

  it("reads OMEGA_VERTEX_SA and GOOGLE_APPLICATION_CREDENTIALS when OMEGA_VERTEX_CREDS is unset, and names the variable it read", () => {
    const creds = keyFile("sa-alt", SA);
    expect(createLiveModel("vertex:gemini-2.5-flash", { env: { OMEGA_VERTEX_SA: creds } }).id).toBe("vertex:gemini-2.5-flash");
    expect(createLiveModel("vertex:gemini-2.5-flash", { env: { GOOGLE_APPLICATION_CREDENTIALS: creds } }).id).toBe("vertex:gemini-2.5-flash");
    expect(() => createLiveModel("vertex:x", { env: { GOOGLE_APPLICATION_CREDENTIALS: join(dir, "missing") } })).toThrow(
      /^GOOGLE_APPLICATION_CREDENTIALS could not be read as a service-account key/
    );
  });

  it("refuses to start without credentials or a project, and says what to set", () => {
    expect(() => liveOrScripted({ scripted: { turns: ["x"] }, env: { OMEGA_LIVE_VERTEX: "1" } })).toThrow(/^OMEGA_LIVE_VERTEX=1 needs OMEGA_VERTEX_CREDS/);
    expect(() => liveOrScripted({ scripted: { turns: ["x"] }, env: { OMEGA_LIVE_VERTEX: "1", OMEGA_VERTEX_CREDS: join(dir, "missing-key") } })).toThrow(
      "OMEGA_VERTEX_CREDS could not be read as a service-account key"
    );
    const notAKey = keyFile("not-a-key", { hello: "world" });
    expect(() => createLiveModel("vertex:x", { env: { OMEGA_VERTEX_CREDS: notAKey } })).toThrow("client_email or private_key is missing");
    const noProject = keyFile("no-project", { client_email: "a@b", private_key: "k" });
    expect(() => createLiveModel("vertex:x", { env: { OMEGA_VERTEX_CREDS: noProject } })).toThrow("Set OMEGA_VERTEX_PROJECT");
    expect(createLiveModel("vertex:x", { env: { OMEGA_VERTEX_CREDS: noProject, OMEGA_VERTEX_PROJECT: "explicit" } }).id).toBe("vertex:x");
  });

  it("the live path end to end with a fake fetch: Vertex request shape, thinking off, two calls, no streaming", async () => {
    const sent: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    const replies = [
      { choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: "", tool_calls: [{ id: "t1", type: "function", function: { name: "add", arguments: "{\"a\":1,\"b\":2}" } }] } }], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } },
      { choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "3" } }], usage: { prompt_tokens: 40, completion_tokens: 1, total_tokens: 41 } }
    ];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), headers: init!.headers as Record<string, string>, body: JSON.parse(String(init!.body)) as Record<string, unknown> });
      return new Response(JSON.stringify(replies[sent.length - 1]), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof globalThis.fetch;
    const vertex = createVertexGeminiProvider({
      serviceAccount: { client_email: "unit@example.iam.gserviceaccount.com", private_key: "unused" },
      project: "demo-project",
      location: "global",
      model: "gemini-3.5-flash",
      reasoningEffort: "",
      tokenSource: async () => "fake-token",
      fetch
    });
    const model = withCallBudget(vertex, { maxCalls: 2, label: "unit" });
    const result = await runAgent({ name: "Math", instructions: "Use add.", model: model.id, tools: [add] }, "1 + 2?", { providers: [model] });
    expect(result.content).toBe("3");
    expect(model.calls).toBe(2);
    expect(model.usage).toEqual({ inputTokens: 60, outputTokens: 6, totalTokens: 66 });
    expect(sent[0]!.url).toBe("https://aiplatform.googleapis.com/v1/projects/demo-project/locations/global/endpoints/openapi/chat/completions");
    expect(sent[0]!.headers.authorization).toBe("Bearer fake-token");
    expect(sent[0]!.body.model).toBe("google/gemini-3.5-flash");
    expect(Boolean(sent[0]!.body.stream)).toBe(false);
    expect(sent[0]!.body.extra_body).toEqual({ google: { thinking_config: { thinking_budget: 0 } } });
  });
});

describe("liveOrScripted", () => {
  it("is scripted unless a live model is named", () => {
    const model = liveOrScripted({ scripted: { id: "keyless", turns: ["x"] }, env: {} });
    expect(model.id).toBe("keyless");
    expect(Array.isArray((model as { requests?: unknown }).requests)).toBe(true);
  });

  it("puts the named live model behind the call cap, with streaming hidden and no network call", () => {
    const model = liveOrScripted({
      scripted: { id: "keyless", turns: ["x"] },
      maxCalls: 3,
      label: "unit",
      env: { OMEGA_LIVE_MODEL: "anthropic:claude-sonnet-4-6", ANTHROPIC_API_KEY: "placeholder" }
    });
    expect(model.id).toBe("anthropic:claude-sonnet-4-6");
    expect(model.stream).toBeUndefined();
    expect(model.calls).toBe(0);
    expect(() => liveOrScripted({ scripted: { turns: ["x"] }, env: { OMEGA_LIVE_MODEL: "mistral:mistral-large-latest" } })).toThrow(
      "OMEGA_LIVE_MODEL=mistral:mistral-large-latest needs MISTRAL_API_KEY"
    );
  });

  it("builds a provider whose id is liveModelName, a regional Vertex AI location included", () => {
    const creds = keyFile("sa-names", { ...SA, project_id: "p" });
    const cases: Record<string, string>[] = [
      { OMEGA_LIVE_MODEL: "groq:openai/gpt-oss-20b", GROQ_API_KEY: "placeholder" },
      { OMEGA_LIVE_MODEL: "anthropic:claude-sonnet-4-6", ANTHROPIC_API_KEY: "placeholder" },
      { OMEGA_LIVE_MODEL: "openai-compatible:qwen2.5:7b-instruct", OMEGA_LIVE_BASE_URL: "http://127.0.0.1:1/v1" },
      { OMEGA_LIVE_MODEL: "vertex:gemini-2.5-flash", OMEGA_VERTEX_CREDS: creds },
      { OMEGA_LIVE_MODEL: "Vertex:gemini-2.5-flash", OMEGA_VERTEX_CREDS: creds, OMEGA_VERTEX_LOCATION: "us-central1" },
      { OMEGA_LIVE_VERTEX: "1", OMEGA_VERTEX_CREDS: creds, OMEGA_VERTEX_LOCATION: "europe-west4" }
    ];
    const ids = cases.map((env) => {
      const name = liveModelName(env);
      expect(liveOrScripted({ scripted: { turns: ["x"] }, env }).id, JSON.stringify(env)).toBe(name);
      return name;
    });
    expect(ids.slice(3)).toEqual(["vertex:gemini-2.5-flash", "vertex:gemini-2.5-flash@us-central1", "vertex:gemini-3.5-flash@europe-west4"]);
  });
});

describe("createLiveModel toolResultImageBridge", () => {
  it("lets images a tool returns reach a vertex: model always, and an openai-compatible: model only when asked", () => {
    const vertexEnv = { OMEGA_VERTEX_CREDS: keyFile("bridge.json", SA) };
    expect(createLiveModel("vertex:gemini-3.5-flash", { env: vertexEnv }).toolResultMedia).toEqual(["image"]);
    expect(createLiveModel("vertex:gemini-3.5-flash", { env: vertexEnv, toolResultImageBridge: "user-message" }).toolResultMedia).toEqual(["image"]);
    const localEnv = { OMEGA_LIVE_BASE_URL: "http://localhost:11434/v1" };
    expect(createLiveModel("openai-compatible:qwen2.5vl", { env: localEnv }).toolResultMedia).toBeUndefined();
    expect(createLiveModel("openai-compatible:qwen2.5vl", { env: localEnv, toolResultImageBridge: "user-message" }).toolResultMedia).toEqual(["image"]);
  });
});

describe("createLiveModel: a live run meets rate limits", () => {
  const ask = (provider: { generate(r: ModelRequest): Promise<unknown> }) => provider.generate(request("hi"));
  const statuses = (codes: number[]) => {
    const seen: number[] = [];
    const fetch = (async () => {
      const code = codes[Math.min(seen.length, codes.length - 1)]!;
      seen.push(code);
      return new Response("{}", { status: code, headers: { "retry-after": "0" } });
    }) as unknown as typeof globalThis.fetch;
    return { seen, fetch };
  };

  it("sends a call the vendor refuses with 429 again, then reports the answer that follows", async () => {
    const s = statuses([429, 418]);
    await expect(ask(createLiveModel("groq:m", { env: { GROQ_API_KEY: "k" }, fetch: s.fetch }))).rejects.toThrow(/418/);
    expect(s.seen).toEqual([429, 418]);
  });

  it("OMEGA_MODEL_RETRY=off sends each call once", async () => {
    const s = statuses([429, 200]);
    await expect(ask(createLiveModel("groq:m", { env: { GROQ_API_KEY: "k", OMEGA_MODEL_RETRY: "off" }, fetch: s.fetch }))).rejects.toThrow(/429/);
    expect(s.seen).toEqual([429]);
  });
});

describe("createLiveModel: vertex refused-call retry", () => {
  it("a 429 on the token exchange is sent again when retry is on, and fails at once when OMEGA_MODEL_RETRY=off", async () => {
    const { generateKeyPairSync } = await import("node:crypto");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const file = join(mkdtempSync(join(tmpdir(), "vx-")), "sa.json");
    writeFileSync(file, JSON.stringify({ client_email: "a@b.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }), project_id: "p" }));
    const run = async (retry: string) => {
      const urls: string[] = [];
      const f = (async (u: string | URL | Request) => {
        urls.push(String(u));
        if (urls.length === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
        if (String(u).includes("token")) return Response.json({ access_token: "t", expires_in: 3600 });
        return Response.json({ id: "c", model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      }) as typeof fetch;
      const model = createLiveModel("vertex:gemini-x", { env: { OMEGA_VERTEX_CREDS: file, OMEGA_LIVE: "1", OMEGA_MODEL_RETRY: retry } as never, fetch: f });
      const out = await model.generate({ messages: [{ role: "user", content: "hi" }] } as never).then((r) => r, (e: unknown) => e);
      return { out, urls };
    };
    const on = await run("on");
    expect((on.out as { content: string }).content).toBe("ok");
    expect(on.urls.length).toBeGreaterThanOrEqual(3);
    const off = await run("off");
    expect(off.out).toBeInstanceOf(Error);
    expect(off.urls).toHaveLength(1);
  });
});

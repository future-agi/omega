import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The mark is a `Symbol.for` key, so it reads the same in the fresh module graphs the tests below import.
import { markTestFetch } from "./test-fetch-mark.js";

/**
 * The `cohere:`, `watsonx:` and `sap-ai-core:` prefixes live in `native-protocol-routes.ts`, which
 * fills `native-protocol-registry.ts` when it is loaded. These tests load modules WITHOUT the package
 * index, the way a caller of a subpath export (`@omega/core/framework`) does, so a subpath that reaches
 * `createProviderFromModel` but never loads the routes fails here. Each test starts from a fresh module
 * graph (`vi.resetModules`), and only the last describe block, which checks the exported route table
 * against the routes' behaviour, imports `./index.js`.
 */

const SERVICE_KEY = JSON.stringify({
  clientid: "sb-client",
  clientsecret: "client-secret",
  url: "https://tenant.authentication.eu10.hana.ondemand.com",
  serviceurls: { AI_API_URL: "https://api.ai.prod.eu-central-1.aws.ml.hana.ondemand.com" }
});

const PRE_LANE_KNOWN = "openai, anthropic, azure, google/gemini, groq, openrouter, xai/grok, deepseek, mistral, bedrock";

/** Each test loads a fresh module graph (framework.js alone is ~120 modules), which takes seconds on a busy machine. */
const FRESH_GRAPH_TIMEOUT_MS = 60_000;

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("the native-protocol prefixes through the @omega/core/framework subpath", () => {
  it("createProviderFromModel resolves cohere:, watsonx: and sap-ai-core: once framework.js is loaded", async () => {
    await import("./framework.js");
    const { createProviderFromModel } = await import("./models.js");
    const { CohereChatProvider } = await import("./cohere-chat.js");
    const { WatsonxChatProvider } = await import("./watsonx-chat.js");
    const { SapAiCoreChatProvider } = await import("./sap-ai-core-chat.js");
    const fetchImpl = (async () => new Response("unused", { status: 599 })) as typeof fetch;

    expect(createProviderFromModel("cohere:command-a-03-2025", { apiKey: "k", fetch: fetchImpl, retry: false })).toBeInstanceOf(CohereChatProvider);
    expect(
      createProviderFromModel("watsonx:ibm/granite-3-3-8b-instruct", { apiKey: "k", env: { WATSONX_AI_PROJECT_ID: "p" }, fetch: fetchImpl, retry: false })
    ).toBeInstanceOf(WatsonxChatProvider);
    expect(createProviderFromModel("sap-ai-core:gpt-5-mini", { apiKey: SERVICE_KEY, env: {}, fetch: fetchImpl, retry: false })).toBeInstanceOf(
      SapAiCoreChatProvider
    );
  }, FRESH_GRAPH_TIMEOUT_MS);

  it("runAgent from framework.js builds the cohere: provider on its own and answers through it", async () => {
    const { runAgent } = await import("./framework.js");
    const requests: string[] = [];
    vi.stubEnv("COHERE_API_KEY", "co-key");
    // Marked as a test's stand-in: a provider built with no `fetch` calls no other replaced global fetch.
    vi.stubGlobal("fetch", markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
      requests.push(String(input));
      const streaming = (JSON.parse(String(init?.body)) as { stream?: boolean }).stream === true;
      if (streaming) {
        const events = [
          { type: "message-start", id: "c-1", delta: { message: { role: "assistant" } } },
          { type: "content-start", index: 0, delta: { message: { content: { type: "text", text: "" } } } },
          { type: "content-delta", index: 0, delta: { message: { content: { text: "Sunny, 24 degrees." } } } },
          { type: "content-end", index: 0 },
          { type: "message-end", id: "c-1", delta: { finish_reason: "COMPLETE", usage: { billed_units: { input_tokens: 9, output_tokens: 5 } } } }
        ];
        const text = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
        return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(
        JSON.stringify({
          id: "c-1",
          finish_reason: "COMPLETE",
          message: { role: "assistant", content: [{ type: "text", text: "Sunny, 24 degrees." }] },
          usage: { billed_units: { input_tokens: 9, output_tokens: 5 } }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch));

    const result = await runAgent({ name: "Weather", instructions: "Answer briefly.", model: "cohere:command-a-03-2025" }, "Weather in Lisbon?");

    expect(result.content).toBe("Sunny, 24 degrees.");
    expect(requests).toEqual(["https://api.cohere.com/v2/chat"]);
  }, FRESH_GRAPH_TIMEOUT_MS);
});

describe("the Unknown model vendor message", () => {
  it("names only the vendors that are registered when it is thrown", async () => {
    const { createProviderFromModel } = await import("./models.js");
    const { registerNativeProtocolRoute } = await import("./native-protocol-registry.js");

    // Without the native routes, `cohere:` falls through to the models.dev catalog, which knows the id but
    // has no protocol Omega speaks for it.
    expect(() => createProviderFromModel("cohere:command-a-03-2025", { apiKey: "k" })).toThrow(
      /^Model vendor 'cohere' \(Cohere\) in 'cohere:command-a-03-2025' has no route in Omega/
    );

    registerNativeProtocolRoute("acme", () => {
      throw new Error("not called");
    });
    expect(() => createProviderFromModel("nonsense:model-1")).toThrow(
      `Unknown model vendor 'nonsense' in 'nonsense:model-1'. Known: ${PRE_LANE_KNOWN}, acme — or pass an explicit provider.`
    );
  }, FRESH_GRAPH_TIMEOUT_MS);

  it("lists the native vendors after the built-in ones once the routes are loaded", async () => {
    const { createProviderFromModel } = await import("./models.js");
    await import("./native-protocol-routes.js");

    expect(() => createProviderFromModel("nonesuch:llama3.2")).toThrow(
      `Unknown model vendor 'nonesuch' in 'nonesuch:llama3.2'. Known: ${PRE_LANE_KNOWN}, cohere, ollama, sap-ai-core, vertex, vertex-anthropic, watsonx — or pass an explicit provider.`
    );
  }, FRESH_GRAPH_TIMEOUT_MS);
});

describe("the native-protocol route table's exports", () => {
  it("NATIVE_PROTOCOL_VENDORS lists exactly the vendors the registry holds", async () => {
    const { NATIVE_PROTOCOL_VENDORS } = await import("./native-protocol-routes.js");
    const { nativeProtocolVendors } = await import("./native-protocol-registry.js");

    expect(NATIVE_PROTOCOL_VENDORS).toEqual(["cohere", "sap-ai-core", "vertex-anthropic", "watsonx"]);
    expect(nativeProtocolVendors()).toEqual([...NATIVE_PROTOCOL_VENDORS, "ollama", "vertex"].sort());
  }, FRESH_GRAPH_TIMEOUT_MS);

  it("createNativeProtocolProviderFromModelSpec answers from the registry createProviderFromModel reads", async () => {
    const { createNativeProtocolProviderFromModelSpec } = await import("./native-protocol-routes.js");
    const { registerNativeProtocolRoute } = await import("./native-protocol-registry.js");
    const { CohereChatProvider } = await import("./cohere-chat.js");

    const cohere = createNativeProtocolProviderFromModelSpec("cohere", "cohere:command-a-03-2025", "command-a-03-2025", {}, { apiKey: "k" });
    expect(cohere).toBeInstanceOf(CohereChatProvider);
    expect(cohere?.id).toBe("cohere:command-a-03-2025");
    expect(createNativeProtocolProviderFromModelSpec("nonesuch", "nonesuch:llama3.2", "llama3.2", {}, {})).toBeUndefined();
    expect(createNativeProtocolProviderFromModelSpec("__proto__", "__proto__:m", "m", {}, {})).toBeUndefined();

    const echo = { id: "acme:m" } as never;
    registerNativeProtocolRoute("acme", () => echo);
    expect(createNativeProtocolProviderFromModelSpec("acme", "acme:m", "m", {}, {})).toBe(echo);
  }, FRESH_GRAPH_TIMEOUT_MS);
});

describe("NATIVE_PROTOCOL_VENDOR_INFO", () => {
  /** A probe value for a variable: the service key's JSON for SAP, else `probe-<NAME>`. */
  const probe = (name: string): string => (name === "AICORE_SERVICE_KEY" ? SERVICE_KEY : `probe-${name}`);

  /** Answers token exchanges and the SAP deployment lookup, then refuses the model call with 599. */
  function wire(): { fetch: typeof fetch; seen: string[] } {
    const seen: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers: string[] = [];
      new Headers(init?.headers).forEach((value, name) => headers.push(`${name}: ${value}`));
      seen.push([url, ...headers, typeof init?.body === "string" ? init.body : ""].join("\n"));
      if (/\/(oauth|identity)\/token$/.test(url)) return Response.json({ access_token: "probe-token", expires_in: 3600 });
      if (url.includes("/v2/lm/deployments")) return Response.json({ resources: [{ id: "d-1" }] });
      return new Response("probe", { status: 599 });
    }) as typeof fetch;
    return { fetch: fetchImpl, seen };
  }

  async function firstCall(spec: string, env: Record<string, string>): Promise<{ provider: { id: string; constructor: { name: string } }; seen: string[] }> {
    const { createProviderFromModel } = await import("./index.js");
    const recorder = wire();
    const provider = createProviderFromModel(spec, { env, fetch: recorder.fetch, retry: false });
    await provider.generate({ messages: [{ role: "user", content: "probe" }] } as never).catch(() => undefined);
    return { provider, seen: recorder.seen };
  }

  it("has one entry per registered vendor, and each names the variables its route reads", async () => {
    const { NATIVE_PROTOCOL_VENDOR_INFO, NATIVE_PROTOCOL_VENDORS } = await import("./index.js");
    expect(NATIVE_PROTOCOL_VENDOR_INFO.map((info) => info.vendor)).toEqual([...NATIVE_PROTOCOL_VENDORS]);

    for (const info of NATIVE_PROTOCOL_VENDOR_INFO) {
      // Its credential is a key FILE read on the first call and its URL names the project: vertex-anthropic-chat.test.ts covers it.
      if (info.vendor === "vertex-anthropic") continue;
      const spec = `${info.vendor}:m`;
      const full = Object.fromEntries(info.requiredEnv.map((group) => [group[0]!, probe(group[0]!)]));

      const built = await firstCall(spec, full);
      expect(built.provider.constructor.name, spec).toBe(info.providerClass);
      expect(built.provider.id).toBe(spec);
      if (info.defaultBaseUrl !== undefined) expect(built.seen.at(-1)!.startsWith(info.defaultBaseUrl), spec).toBe(true);

      for (const [index, group] of info.requiredEnv.entries()) {
        for (const name of group) {
          const only = { ...full, [group[0]!]: undefined, [name]: probe(name) } as Record<string, string>;
          const call = await firstCall(spec, only);
          expect(call.seen.some((request) => request.includes(name === "AICORE_SERVICE_KEY" ? "client-secret" : probe(name))), `${spec} reads ${name}`).toBe(true);
        }
        const without = Object.fromEntries(Object.entries(full).filter(([name]) => !group.includes(name)));
        let refused: unknown;
        try {
          const call = await firstCall(spec, without);
          // A route that builds anyway (Cohere) sends no credential.
          expect(call.seen.some((request) => request.includes("probe-")), `${spec} without group ${index}`).toBe(false);
        } catch (error) {
          refused = error;
        }
        if (refused !== undefined) expect(String(refused), `${spec} without group ${index}`).toContain(group[0]);
      }

      for (const name of info.optionalEnv) {
        const call = await firstCall(spec, { ...full, [name]: `https://${probe(name).toLowerCase()}.example` });
        expect(call.seen.some((request) => request.includes(`${probe(name).toLowerCase()}.example`)), `${spec} reads ${name}`).toBe(true);
      }
    }
  }, FRESH_GRAPH_TIMEOUT_MS);
});

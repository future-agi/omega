import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { runAgent, tool } from "../framework.js";
import { modelsDevPrefixRoutes } from "../models.js";
import { MODELS_DEV_PROVIDERS, findModelsDevProvider, modelsDevRoute } from "../model-registry/index.js";
import { withReplay, type ReplayFixture } from "./replay-fetch.js";
import { replyExchange, vendorEndpoint, vendorReply, type ReplyOptions } from "./wire-replies.js";

/**
 * Golden outputs of the docs' `wire-builders.ts` from before the builders moved here, for the twelve
 * prefixes it knew (`azure:` on the docs' resource). The core builders must reproduce them byte for byte:
 * many docs fixtures and printed outputs depend on these bodies.
 */
interface GoldenCase {
  readonly kind: "endpoint" | "exchange" | "reply";
  readonly model: string;
  readonly reply?: ReplyOptions;
  readonly expect?: Record<string, unknown>;
  readonly result: unknown;
}
const GOLDEN = JSON.parse(readFileSync(new URL("../../test/fixtures/wire-replies.golden.json", import.meta.url), "utf8")) as {
  readonly vendorEndpoints: Record<string, { readonly url: string; readonly wire: string }>;
  readonly cases: readonly GoldenCase[];
};
const DOCS_AZURE = { env: { AZURE_OPENAI_ENDPOINT: "https://my-resource.openai.azure.com" } };

const add = () => tool({ name: "add", description: "Add two numbers.", inputSchema: { a: "number", b: "number" }, execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b }) });
const askMath = (model: string, streaming: "auto" | "off") =>
  runAgent({ name: "Math", instructions: "Use the add tool.", model, tools: [add()] }, "What is 27 + 15?", streaming === "off" ? { streaming: "off" } : {});

afterEach(() => {
  delete process.env.AZURE_OPENAI_ENDPOINT;
});

describe("the wire builders are byte-identical to the docs' copy", () => {
  it("vendorEndpoint gives the URL and wire the docs' VENDOR_ENDPOINTS table had, from describeModelRoute", () => {
    for (const [vendor, { url, wire }] of Object.entries(GOLDEN.vendorEndpoints)) {
      const endpoint = vendorEndpoint(`${vendor}:some-model`, DOCS_AZURE);
      expect(endpoint.wire, vendor).toBe(wire);
      expect(endpoint.url, vendor).toBe(vendor === "azure" ? url.replace("my-gpt-4o", "some-model") : url);
    }
  });

  it("reproduces every recorded reply, exchange and endpoint", () => {
    expect(GOLDEN.cases.length).toBe(60);
    for (const golden of GOLDEN.cases) {
      const actual =
        golden.kind === "endpoint"
          ? vendorEndpoint(golden.model, DOCS_AZURE)
          : golden.kind === "reply"
            ? vendorReply(golden.model, golden.reply!, DOCS_AZURE)
            : replyExchange(golden.model, golden.reply!, golden.expect, DOCS_AZURE);
      expect(JSON.stringify(actual), `${golden.kind} ${golden.model}`).toBe(JSON.stringify(golden.result));
    }
  });

  it("gives the docs' Azure URL for azure:my-gpt-4o on the docs' resource", () => {
    expect(vendorEndpoint("azure:my-gpt-4o", { env: { AZURE_OPENAI_ENDPOINT: "https://my-resource.openai.azure.com" } }).url).toBe(
      "https://my-resource.openai.azure.com/openai/deployments/my-gpt-4o/chat/completions?api-version=2024-10-21"
    );
  });
});

describe("vendorEndpoint", () => {
  it("refuses a vendor with no HTTP wire, and azure: with no endpoint", () => {
    expect(() => vendorEndpoint("bedrock:us.amazon.nova-pro-v1:0", { env: {} })).toThrow("No replay endpoint for 'bedrock:us.amazon.nova-pro-v1:0'");
    expect(() => vendorEndpoint("cohere:command-r", { env: {} })).toThrow("does not speak the Responses, Chat Completions or Anthropic Messages wire");
    expect(() => vendorEndpoint("azure:dep", { env: {} })).toThrow("its URL needs AZURE_OPENAI_ENDPOINT set");
    const withUrlEnv = MODELS_DEV_PROVIDERS.find((provider) => provider.urlEnv.length > 0 && modelsDevRoute(provider).ok)!;
    expect(() => vendorEndpoint(`${withUrlEnv.id}:m`, { env: {} })).toThrow(`its URL needs ${withUrlEnv.urlEnv.join(" and ")} set`);
    expect(() => vendorEndpoint("nonsense:x", { env: {} })).toThrow("Unknown model vendor 'nonsense'");
  });

  it("reads AZURE_OPENAI_ENDPOINT from process.env by default", () => {
    process.env.AZURE_OPENAI_ENDPOINT = "https://from-env.openai.azure.com";
    expect(vendorEndpoint("azure:dep").url).toBe("https://from-env.openai.azure.com/openai/deployments/dep/chat/completions?api-version=2024-10-21");
  });
});

// Anthropic's own API gets the web search and web fetch server tools unless `serverTools: {}` is set; `anthropic:` and
// `claude:` model specs take the default.
const ANTHROPIC_DEFAULT_SERVER_TOOLS = ["web_search", "web_fetch"];

describe("replies run the real providers", () => {
  const vendors = ["openai", "anthropic", "claude", "google", "gemini", "groq", "openrouter", "xai", "grok", "deepseek", "mistral", "azure"];
  for (const vendor of vendors) {
    it(`speaks ${vendor}:'s wire, streamed and as JSON`, async () => {
      // `azure:` reads its endpoint when runAgent builds the provider.
      if (vendor === "azure") process.env.AZURE_OPENAI_ENDPOINT = DOCS_AZURE.env.AZURE_OPENAI_ENDPOINT;
      const model = `${vendor}:some-model`;
      const bare = vendorEndpoint(model).model;
      for (const streaming of ["auto", "off"] as const) {
        const fixture: ReplayFixture = {
          exchanges: [
            replyExchange(model, { id: "01", toolCalls: [{ id: "call_7", name: "add", arguments: { a: 27, b: 15 } }] }, { model: bare, tools: ["add", ...(vendor === "anthropic" || vendor === "claude" ? ANTHROPIC_DEFAULT_SERVER_TOOLS : [])], stream: streaming === "auto", userIncludes: ["27 + 15"] }),
            replyExchange(model, { id: "02", text: "The sum is 42." }, { toolResultIncludes: ['"sum":42'] })
          ]
        };
        const { result } = await withReplay(fixture, () => askMath(model, streaming));
        expect(result.content).toBe("The sum is 42.");
      }
    });
  }

  it("serves a models.dev vendor on each wire the catalog routes", async () => {
    const byProtocol = new Map<string, string>();
    for (const entry of modelsDevPrefixRoutes()) {
      const provider = findModelsDevProvider(entry.id);
      if (entry.route !== "models.dev" || provider === undefined || provider.urlEnv.length > 0 || byProtocol.has(provider.protocol)) continue;
      byProtocol.set(provider.protocol, entry.id);
    }
    expect([...byProtocol.keys()].sort()).toEqual(["anthropic", "openai-compatible", "openai-responses"]);
    for (const id of byProtocol.values()) {
      const model = `${id}:some-model`;
      const fixture: ReplayFixture = { exchanges: [replyExchange(model, { text: "Hello from the catalog." })] };
      const { result } = await withReplay(fixture, () => runAgent({ name: "Hi", instructions: "Say hello.", model, tools: [] }, "hi", { streaming: "off" }));
      expect(result.content, id).toBe("Hello from the catalog.");
    }
  });
});

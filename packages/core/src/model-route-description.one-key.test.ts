import { markTestFetch } from "./test-fetch-mark.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeModelRoute } from "./model-route-description.js";
import { createProviderFromModel, type CreateProviderFromModelOptions } from "./models.js";
import { resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import type { ModelRequest } from "./types.js";

// Every factory call uses a literal environment and a local recording fetch. No real keys,
// credential files, catalogue requests or model requests are used by these controls.
const GATEWAY = "https://gateway.futureagi.com/v1";
const GROQ = "https://api.groq.com/openai/v1/chat/completions";
const SPEC = "groq:onekey-truth-control";
const CANDIDATE = "groq/onekey-truth-control";
const REQUEST: ModelRequest = {
  agent: { id: "route-control", name: "route-control", instructions: "", model: "m" },
  messages: [{ role: "user", content: "route control" }],
  tools: [],
  modalities: ["text"]
};

function gatewayEnv(extra: Record<string, string> = {}): Record<string, string> {
  // The documented prefix plus runtime filler, never a credential copied from an environment.
  return { AGENTCC_API_KEY: "sk-agentcc-" + "x".repeat(32), ...extra };
}

const unexpectedFetch = vi.fn(async () => {
  throw new Error("Unexpected global fetch: route controls require the injected recorder");
});

beforeEach(() => {
  resetOneKeyCatalogueCacheForTests();
  unexpectedFetch.mockClear();
  vi.stubGlobal("fetch", unexpectedFetch);
});

afterEach(() => {
  try {
    expect(unexpectedFetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    resetOneKeyCatalogueCacheForTests();
  }
});

interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly model?: unknown;
}

/** Only URLs, methods and model ids are recorded; never headers or credential values. */
function recorder(catalogue: readonly string[] = [CANDIDATE]) {
  const calls: RecordedCall[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const model = body !== null && typeof body === "object" ? (body as { model?: unknown }).model : undefined;
    calls.push({ url, method, ...(model !== undefined ? { model } : {}) });
    if (method === "GET" && url.endsWith("/models")) {
      return new Response(JSON.stringify({ data: catalogue.map((id) => ({ id })) }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
    // Deliberate terminal response: exercises real dispatch without parsing a model answer or retrying.
    return new Response("offline route control", { status: 418 });
  }) as typeof globalThis.fetch;
  // A marked stand-in, so a call with no key still reaches it: these tests check the route a keyless call takes.
  markTestFetch(fetch);
  return { calls, fetch };
}

async function observedRoute(
  spec: string,
  options: CreateProviderFromModelOptions,
  expected: { readonly url: string; readonly model: string; readonly catalogue?: string }
) {
  const transport = recorder(expected.catalogue === undefined ? [] : [expected.catalogue]);
  const provider = createProviderFromModel(spec, { ...options, fetch: transport.fetch, retry: false });
  expect(provider.id).toBe(spec);
  await expect(provider.generate(REQUEST)).rejects.toThrow();
  expect(transport.calls.filter((call) => call.method === "POST")).toEqual([
    { method: "POST", url: expected.url, model: expected.model }
  ]);
  expect(transport.calls.filter((call) => call.method === "GET")).toEqual(
    expected.catalogue === undefined ? [] : [
      { method: "GET", url: expected.url.replace(/\/chat\/completions$/, "/models") }
    ]
  );
  // Observe the real factory first, so RED is about the descriptor, not a mocked decision.
  const route = describeModelRoute(spec, options);
  expect(route.requestUrl).toBe(expected.url);
  return route;
}

function expectGateway(route: ReturnType<typeof describeModelRoute>) {
  expect(route.wire).toBe("chat-completions");
  expect(route.requiredEnv).toEqual([["AGENTCC_API_KEY"]]);
  // Do not prescribe a new public field name: the description must carry the billing truth.
  expect(JSON.stringify(route)).toContain("Future AGI credits");
  expect(JSON.stringify(route)).not.toContain(gatewayEnv().AGENTCC_API_KEY);
}

function expectDirect(route: ReturnType<typeof describeModelRoute>, spec: string, env: Record<string, string> = {}) {
  expect(route).toEqual(describeModelRoute(spec, { env }));
  expect(JSON.stringify(route)).not.toContain("Future AGI credits");
}

function factoryError(spec: string, options: CreateProviderFromModelOptions): Error {
  const transport = recorder();
  let caught: unknown;
  try {
    createProviderFromModel(spec, { ...options, fetch: transport.fetch, retry: false });
  } catch (error) {
    caught = error;
  }
  expect(transport.calls).toEqual([]);
  expect(caught).toBeInstanceOf(Error);
  return caught as Error;
}

describe("describeModelRoute agrees with the effective one-key factory route", () => {
  it("a: describes automatic gateway dispatch and Future AGI credits", async () => {
    const route = await observedRoute(SPEC, { env: gatewayEnv() }, {
      url: `${GATEWAY}/chat/completions`, model: CANDIDATE, catalogue: CANDIDATE
    });
    expectGateway(route);
  });

  it("b: a vendor's own key keeps the vendor route", async () => {
    const route = await observedRoute(SPEC, { env: gatewayEnv({ GROQ_API_KEY: "synthetic-vendor-control" }) }, {
      url: GROQ, model: "onekey-truth-control"
    });
    expectDirect(route, SPEC);
    expect(route.requiredEnv).toEqual([["GROQ_API_KEY"]]);
  });

  it("c: oneKey false keeps the vendor route even without a vendor key", async () => {
    const options: CreateProviderFromModelOptions = { env: gatewayEnv(), oneKey: false };
    const route = await observedRoute(SPEC, options, { url: GROQ, model: "onekey-truth-control" });
    expectDirect(route, SPEC);
  });

  it("d: Azure remains on its deployment route", async () => {
    const azure = { AZURE_OPENAI_ENDPOINT: "https://route-control.openai.azure.com" };
    const env = gatewayEnv({ ...azure, AZURE_OPENAI_API_KEY: "synthetic-azure-control" });
    const route = await observedRoute("azure:deployment-control", { env }, {
      url: `${azure.AZURE_OPENAI_ENDPOINT}/openai/deployments/deployment-control/chat/completions?api-version=2024-10-21`,
      model: "deployment-control"
    });
    expectDirect(route, "azure:deployment-control", azure);
    expect(route.requiredEnv).toEqual([["AZURE_OPENAI_API_KEY"], ["AZURE_OPENAI_ENDPOINT"]]);
  });

  it("e: explicit futureagi keeps its exact model id and skips the catalogue", async () => {
    const model = "google/explicit-control";
    const route = await observedRoute(`futureagi:${model}`, { env: gatewayEnv() }, {
      url: `${GATEWAY}/chat/completions`, model
    });
    expectGateway(route);
  });

  it("no gateway key preserves the complete direct description", async () => {
    const route = await observedRoute(SPEC, { env: {} }, { url: GROQ, model: "onekey-truth-control" });
    expect(route).toEqual({
      vendor: "groq", model: "onekey-truth-control", source: "omega", wire: "chat-completions",
      requestUrl: GROQ, requiredEnv: [["GROQ_API_KEY"]]
    });
  });

  it.each(["synthetic-explicit-control", ""])("an explicit apiKey suppresses inference (including empty): %j", async (apiKey) => {
    const route = await observedRoute(SPEC, { env: gatewayEnv(), apiKey }, { url: GROQ, model: "onekey-truth-control" });
    expectDirect(route, SPEC);
  });

  it("a whitespace vendor key still suppresses inference, as the factory's untrimmed check does", async () => {
    const route = await observedRoute(SPEC, { env: gatewayEnv({ GROQ_API_KEY: " " }) }, {
      url: GROQ, model: "onekey-truth-control"
    });
    expectDirect(route, SPEC);
  });

  it("oneKey true overrides an own-vendor key", async () => {
    const route = await observedRoute(SPEC, { env: gatewayEnv({ GROQ_API_KEY: "synthetic-vendor-control" }), oneKey: true }, {
      url: `${GATEWAY}/chat/completions`, model: CANDIDATE, catalogue: CANDIDATE
    });
    expectGateway(route);
  });

  it("the alias candidate and gateway URL override match actual dispatch", async () => {
    const base = "https://route-control.example.invalid/custom/v1";
    const candidate = "google/alias-control";
    const route = await observedRoute("gemini:alias-control", { env: gatewayEnv({ AGENTCC_BASE_URL: ` ${base}/// ` }) }, {
      url: `${base}/chat/completions`, model: candidate, catalogue: candidate
    });
    expectGateway(route);
  });

  it("Bedrock stays direct unless oneKey is explicitly true, without reading AWS credentials", () => {
    const spec = "bedrock:bedrock-control";
    const options: CreateProviderFromModelOptions = { env: gatewayEnv(), retry: false, fetch: recorder().fetch };
    const provider = createProviderFromModel(spec, options);
    // Construction only: never invoke the direct provider's AWS credential chain.
    expect(provider.id).toBe(spec);
    expect(provider.constructor.name).toBe("BedrockConverseProvider");
    expect(describeModelRoute(spec, options)).toEqual({ vendor: "bedrock", model: "bedrock-control", source: "omega", requiredEnv: [] });
  });

  it("oneKey true makes Bedrock's gateway route explicit", async () => {
    const candidate = "bedrock/bedrock-control";
    const route = await observedRoute("bedrock:bedrock-control", { env: gatewayEnv(), oneKey: true }, {
      url: `${GATEWAY}/chat/completions`, model: candidate, catalogue: candidate
    });
    expectGateway(route);
  });

  it.each([
    { name: "invalid gateway key", spec: SPEC, options: { env: { AGENTCC_API_KEY: "synthetic-invalid-control" } } },
    { name: "refused gateway URL", spec: SPEC, options: { env: gatewayEnv({ AGENTCC_BASE_URL: "http://nonloopback.example.invalid/v1" }) } },
    { name: "forced Azure", spec: "azure:deployment-control", options: { env: gatewayEnv(), oneKey: true } },
    { name: "forced unsupported vendor", spec: "not-a-route:control", options: { env: gatewayEnv(), oneKey: true } },
    { name: "forced without gateway key", spec: SPEC, options: { env: {}, oneKey: true } },
    { name: "forced with explicit apiKey", spec: SPEC, options: { env: gatewayEnv(), apiKey: "synthetic-explicit-control", oneKey: true } },
    { name: "explicit gateway disabled", spec: "futureagi:google/explicit-control", options: { env: gatewayEnv(), oneKey: false } },
    { name: "explicit gateway with apiKey", spec: "futureagi:google/explicit-control", options: { env: gatewayEnv(), apiKey: "synthetic-explicit-control" } }
  ])("describes no successful route when the factory refuses: $name", ({ spec, options }) => {
    const error = factoryError(spec, options);
    expect(() => describeModelRoute(spec, options)).toThrow(error.message);
  });
});

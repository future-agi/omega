// @vitest-environment node
// Try this call and a vendor:model whose vendor credential is not in the environment (STUDIO-TRY-OPTOUT-R2-2): while
// Core's one-key route is off (the default) Studio refuses it before any request, as it refuses any model nobody
// provides: reason no-provider, a message that names the missing variable, and not one fetch of any kind (every injected
// fetch and the global one are counted). A credential that is there changes nothing, nor do futureagi: ids and the
// project's own providers. Node-only: HTTP is an injected stand-in, no server, worker, credential file or network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider } from "@omega/core";
import { studioTryModel, type StudioTryModelRequest } from "./try-model.js";

const GATEWAY = "https://try-credential.example.test/v1";
/** Made-up values, built at run time so no credential-shaped literal sits in this file. */
const GATEWAY_KEY = ["sk", "agentcc", "try-credential", "synthetic"].join("-");
const OWN_KEY = ["vendor", "synthetic", "try-credential"].join("-");
const OPENAI_RESPONSES = "https://api.openai.com/v1/responses";
const FUTUREAGI_REFUSAL = "createProviderFromModel: 'futureagi:' always goes through the gateway, so oneKey: false cannot apply.";

/** Only a gateway key (the route on, it takes the gateway leg; switched off, it is refused): what a person with the one key and no vendor key has. */
const ONLY_GATEWAY: Record<string, string> = { AGENTCC_API_KEY: GATEWAY_KEY, AGENTCC_BASE_URL: GATEWAY };

function request(model: string): StudioTryModelRequest {
  return {
    entryId: "probe", model,
    agent: { id: "probe", name: "Probe", model, instructions: "Answer briefly.", tools: [] },
    messages: [{ role: "user", content: "Hello" }], tools: [], timeoutMs: 1_000
  };
}

/** An injected fetch that records every call, whatever its URL, and answers a vendor's refusal (so a bypass is `failed`, never a pass). */
function recordingFetch() {
  const calls: Array<{ url: string; method: string; authorization: string | null }> = [];
  const fetchStandIn = vi.fn<typeof fetch>(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    calls.push({ url, method: init?.method ?? (input instanceof Request ? input.method : "GET"), authorization: headers.get("authorization") });
    if (url === OPENAI_RESPONSES && headers.get("authorization") === `Bearer ${OWN_KEY}`) {
      return Response.json({
        id: "resp_try_credential", object: "response", model: "gpt-4o-mini",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "direct vendor control" }] }]
      });
    }
    return Response.json({ error: { message: "stand-in refused the call", type: "invalid_request_error", code: "invalid_api_key" } }, { status: 401 });
  });
  return { fetchStandIn, calls };
}

/** The global fetch, replaced by one that fails the test if anything reaches it. */
function unreachableFetch() {
  return vi.fn<typeof fetch>(async () => { throw new Error("The global fetch must not be reached"); });
}

let globalFetch: ReturnType<typeof unreachableFetch>;

beforeEach(() => {
  globalFetch = unreachableFetch();
  vi.stubGlobal("fetch", globalFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sends a vendor:model with only a gateway key through Core's gateway leg, labelled one-key", () => {
  it("goes to the gateway only, never to the vendor", async () => {
    const urls: string[] = [];
    const fetchStandIn = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      urls.push(`${method} ${url}`);
      if (method === "GET" && url === `${GATEWAY}/models`) {
        return Response.json({ object: "list", data: [{ id: "openai/gpt-4o-mini", object: "model", created: 1, owned_by: "openai" }] });
      }
      if (method === "POST" && url === `${GATEWAY}/chat/completions`) {
        return Response.json({
          id: "chatcmpl-try-credential", object: "chat.completion", created: 1, model: "openai/gpt-4o-mini",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "through the gateway" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        });
      }
      throw new Error(`unexpected request ${method} ${url}`);
    });
    const reply = await studioTryModel(undefined, request("openai:gpt-4o-mini"), { env: ONLY_GATEWAY, fetch: fetchStandIn });
    expect(reply).toMatchObject({ ok: true, content: "through the gateway", route: { kind: "one-key" } });
    expect(urls.every((entry) => entry.split(" ")[1]!.startsWith(GATEWAY))).toBe(true);
    expect(urls).toContain(`POST ${GATEWAY}/chat/completions`);
    expect(urls.some((entry) => entry.includes("https://api.openai.com/"))).toBe(false);
    expect(globalFetch).not.toHaveBeenCalled();
    expect(JSON.stringify(reply)).not.toContain(GATEWAY_KEY);
  });

  it("still refuses a vendor:model with no key at all while the route is on, before any request", async () => {
    const { fetchStandIn } = recordingFetch();
    const reply = await studioTryModel(undefined, request("openai:gpt-4o-mini"), { env: {}, fetch: fetchStandIn, oneKeyRoute: true });
    expect(reply).toEqual({ ok: false, reason: "no-provider", message: "No credential for openai:gpt-4o-mini: set OPENAI_API_KEY." });
    expect(fetchStandIn).not.toHaveBeenCalled();
    expect(globalFetch).not.toHaveBeenCalled();
  });
});

describe("Try this call with the gate off and no vendor credential", () => {
  const CASES: ReadonlyArray<readonly [string, string]> = [
    ["openai:gpt-4o-mini", "OPENAI_API_KEY"],
    ["anthropic:claude-sonnet-4-6", "ANTHROPIC_API_KEY"],
    ["claude:claude-sonnet-4-6", "ANTHROPIC_API_KEY"],
    ["google:gemini-3.5-flash", "GEMINI_API_KEY or GOOGLE_API_KEY"],
    ["groq:llama-3.3-70b-versatile", "GROQ_API_KEY"],
    ["mistral:mistral-small-latest", "MISTRAL_API_KEY"]
  ];

  it.each(CASES)("refuses %s with only a gateway key: no-provider, the variable named, no request of any kind", async (model, variables) => {
    const { fetchStandIn, calls } = recordingFetch();
    const reply = await studioTryModel(undefined, request(model), { env: ONLY_GATEWAY, fetch: fetchStandIn, oneKeyRoute: false });
    expect(reply).toEqual({ ok: false, reason: "no-provider", message: `No credential for ${model}: set ${variables}.` });
    expect(fetchStandIn, "every injected fetch call, not only gateway URLs").not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(globalFetch).not.toHaveBeenCalled();
    expect(JSON.stringify(reply)).not.toContain(GATEWAY_KEY);
  });

  it.each([{ oneKeyRoute: false }])("refuses the same way with the route switched off (%j)", async (extra) => {
    const { fetchStandIn } = recordingFetch();
    const reply = await studioTryModel(undefined, request("openai:gpt-4o-mini"), { env: ONLY_GATEWAY, fetch: fetchStandIn, ...extra });
    expect(reply).toEqual({ ok: false, reason: "no-provider", message: "No credential for openai:gpt-4o-mini: set OPENAI_API_KEY." });
    expect(fetchStandIn).not.toHaveBeenCalled();
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("treats a blank credential as absent, as Core does", async () => {
    const { fetchStandIn } = recordingFetch();
    const reply = await studioTryModel(undefined, request("openai:gpt-4o-mini"), { env: { ...ONLY_GATEWAY, OPENAI_API_KEY: "" }, fetch: fetchStandIn, oneKeyRoute: false });
    expect(reply).toMatchObject({ ok: false, reason: "no-provider" });
    expect(fetchStandIn).not.toHaveBeenCalled();
  });

  it("takes the credential from the first set variable of the vendor, whichever Core reads (google: GOOGLE_API_KEY)", async () => {
    const { fetchStandIn, calls } = recordingFetch();
    const reply = await studioTryModel(undefined, request("google:gemini-3.5-flash"), { env: { ...ONLY_GATEWAY, GOOGLE_API_KEY: OWN_KEY }, fetch: fetchStandIn });
    // The credential is there: the call is made (the stand-in refuses it on the wire), so it is a failed call, not a refusal.
    expect(reply).toMatchObject({ ok: false, reason: "failed" });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(({ url }) => url.startsWith("https://generativelanguage.googleapis.com/"))).toBe(true);
    expect(calls.some(({ url }) => url.startsWith(GATEWAY))).toBe(false);
  });
});

describe("Try this call with the vendor's credential present, and everything else the gate leaves alone", () => {
  it("makes the direct vendor call as before", async () => {
    const { fetchStandIn, calls } = recordingFetch();
    const reply = await studioTryModel(undefined, request("openai:gpt-4o-mini"), { env: { ...ONLY_GATEWAY, OPENAI_API_KEY: OWN_KEY }, fetch: fetchStandIn });
    expect(reply).toMatchObject({
      ok: true, content: "direct vendor control", route: { kind: "studio-direct", vendor: "openai", host: "api.openai.com" }
    });
    expect(calls).toEqual([{ url: OPENAI_RESPONSES, method: "POST", authorization: `Bearer ${OWN_KEY}` }]);
    expect(globalFetch).not.toHaveBeenCalled();
    expect(JSON.stringify(reply)).not.toContain(OWN_KEY);
    expect(JSON.stringify(reply)).not.toContain(GATEWAY_KEY);
  });

  it("leaves a futureagi: id on its existing refusal, with no request", async () => {
    const { fetchStandIn } = recordingFetch();
    const reply = await studioTryModel(undefined, request("futureagi:openai/gpt-4o-mini"), { env: ONLY_GATEWAY, fetch: fetchStandIn, oneKeyRoute: false });
    expect(reply).toEqual({ ok: false, reason: "no-provider", message: FUTUREAGI_REFUSAL });
    expect(fetchStandIn).not.toHaveBeenCalled();
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("leaves an id with no vendor prefix on its existing answer", async () => {
    const { fetchStandIn } = recordingFetch();
    const reply = await studioTryModel(undefined, request("gpt-4o-mini"), { env: ONLY_GATEWAY, fetch: fetchStandIn });
    expect(reply).toEqual({ ok: false, reason: "no-provider", message: "No provider here serves gpt-4o-mini: name a model the project provides, or a vendor:model id." });
    expect(fetchStandIn).not.toHaveBeenCalled();
  });

  it("calls a provider the project itself registered for the id, with no credential and no fetch", async () => {
    const own: ModelProvider = { id: "openai:gpt-4o-mini", supports: ["text"], generate: vi.fn(async () => ({ content: "from the project's provider" })) };
    const fixture = { app: { providers: { has: (id: string) => id === own.id, get: () => own } } } as never;
    const { fetchStandIn } = recordingFetch();
    const reply = await studioTryModel(fixture, request("openai:gpt-4o-mini"), { env: ONLY_GATEWAY, fetch: fetchStandIn });
    expect(reply).toMatchObject({ ok: true, content: "from the project's provider", route: { kind: "project-provider", providerId: own.id } });
    expect(own.generate).toHaveBeenCalledTimes(1);
    expect(fetchStandIn).not.toHaveBeenCalled();
    expect(globalFetch).not.toHaveBeenCalled();
  });
});

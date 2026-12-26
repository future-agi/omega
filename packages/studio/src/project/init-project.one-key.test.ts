// Node-only regressions for Studio-owned providers, including the protected loader's factory. All HTTP is an
// injected stand-in; no server, worker, credentials file or real provider is used. The factory export grants no
// bootstrap/import authority. Namespace reads keep RED collectable before the helper/factory exports exist.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as protectedLoader from "../boundary/protected-project-loader.js";
import { studioTryModel, type StudioTryModelRequest } from "../call-try/try-model.js";
import * as oneKey from "../keys/one-key.js";
import { studioRuntimeHooks } from "../tool-approvals/attempt-scope.js";
import { loadInitCompanion } from "./init-project.js";

const GATEWAY = "https://studio-optout.example.test/v1";
const KEY = ["sk", "agentcc", "studio-optout", "synthetic"].join("-");
const OWN_KEY = ["vendor", "synthetic", "unit"].join("-");
const EXPLICIT = "futureagi:openai/gpt-4o-mini";
const VENDOR = "openai:gpt-4o-mini";
const REFUSAL = "createProviderFromModel: 'futureagi:' always goes through the gateway, so oneKey: false cannot apply.";
// Studio's refusal for a vendor model whose vendor credential is not in the environment (gate off): it names the variable.
const NO_CREDENTIAL = `No credential for ${VENDOR}: set OPENAI_API_KEY.`;
const roots: string[] = [];
const sent: Array<{ url: string; method: string }> = [];

function request(model: string): StudioTryModelRequest {
  return {
    entryId: "probe", model,
    agent: { id: "probe", name: "Probe", model, instructions: "Answer briefly.", tools: [] },
    messages: [{ role: "user", content: "Hello" }], tools: [], timeoutMs: 1_000
  };
}

function env(own = false): Record<string, string> {
  return {
    [oneKey.ONE_KEY_ENV]: KEY, [oneKey.ONE_KEY_GATEWAY_URL_ENV]: GATEWAY,
    ...(own ? { OPENAI_API_KEY: OWN_KEY } : {})
  };
}

function completion(content: string): Response {
  return Response.json({
    id: "chatcmpl-studio-optout", object: "chat.completion", created: 1, model: "gpt-4o-mini",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }]
  });
}

const OPENAI_RESPONSES = "https://api.openai.com/v1/responses";
function responsesReply(text: string): Response {
  return Response.json({
    id: "resp_studio_optout", object: "response", model: "gpt-4o-mini",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }]
  });
}

const standIn: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  sent.push({ url, method });
  if (url.startsWith(`${GATEWAY}/`)) {
    // A usable catalogue and successful completion make a gateway bypass visible as success, not a fixture error.
    if (url === `${GATEWAY}/models`) {
      return Response.json({ object: "list", data: [{ id: "openai/gpt-4o-mini", object: "model", created: 1, owned_by: "openai" }] });
    }
    if (url === `${GATEWAY}/chat/completions`) return completion("through the gateway");
  }
  // Core's built-in openai vendor is kind "openai-responses" (POST <base>/responses); chat/completions kept for other kinds.
  if (url === OPENAI_RESPONSES || url === "https://api.openai.com/v1/chat/completions") {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (headers.get("authorization") === `Bearer ${OWN_KEY}`) {
      return url === OPENAI_RESPONSES ? responsesReply("direct vendor control") : completion("direct vendor control");
    }
    return Response.json({ error: { message: "OpenAI API key is not set.", type: "invalid_request_error", code: "invalid_api_key" } }, { status: 401 });
  }
  throw new Error("Unexpected stand-in route; no network is allowed");
};

beforeEach(() => {
  sent.length = 0;
  vi.stubEnv(oneKey.ONE_KEY_ENV, KEY);
  vi.stubEnv(oneKey.ONE_KEY_GATEWAY_URL_ENV, GATEWAY);
  vi.stubEnv("OPENAI_API_KEY", undefined);
  vi.stubEnv("OPENAI_BASE_URL", undefined);
  vi.stubGlobal("fetch", vi.fn(standIn));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

type App = {
  readonly providers?: Registry;
  readonly runtime?: { readonly providers?: Registry };
};
type Registry = { has(model: string): boolean; get(model: string): ModelProvider };

async function initApp(...models: string[]): Promise<App> {
  const root = await mkdtemp(path.join(tmpdir(), "studio-one-key-optout-"));
  roots.push(root);
  const importModule = vi.fn(async () => { throw new Error("An empty companion imports no project module"); });
  const companion = await loadInitCompanion(root, [{ nested: models.flatMap((model) => [request(model).agent, request(model).agent]) }], importModule);
  expect(importModule).not.toHaveBeenCalled();
  expect(companion.ok).toBe(true);
  if (!companion.ok) throw new Error("The synthetic companion did not load");
  const factory = companion.module["app"];
  if (typeof factory !== "function") throw new Error("The companion has no app factory");
  return factory(studioRuntimeHooks()) as App;
}

function protectedApp(...models: string[]): App {
  const factory: unknown = Reflect.get(protectedLoader, "modelProviders");
  expect(factory, "the protected loader's existing provider factory is testable without a bootstrap").toBeTypeOf("function");
  if (typeof factory !== "function") throw new Error("Missing protected modelProviders factory");
  return { providers: factory([{ nested: models.flatMap((model) => [request(model).agent, request(model).agent]) }]) as Registry };
}

describe("one Studio gate covers Core provider construction", () => {
  it("returns no Core opt-out while the Studio route is on", () => {
    expect(oneKey.CORE_ONE_KEY_ROUTE_AVAILABLE).toBe(true);
    const helper: unknown = Reflect.get(oneKey, "studioCoreOneKeyOption");
    expect(helper).toBeTypeOf("function");
    if (typeof helper !== "function") throw new Error("Missing studioCoreOneKeyOption helper");
    expect(helper()).toEqual({});
  });

  for (const [name, makeApp] of [["init companion", initApp], ["protected loader factory", protectedApp]] as const) {
    describe(name, () => {
      it.each([EXPLICIT, VENDOR])("goes through the gateway for %s with only a gateway key", async (model) => {
        const app = await makeApp(model);
        const registries = [app.providers, app.runtime?.providers].filter((registry): registry is Registry => registry !== undefined);
        expect(registries.length).toBeGreaterThan(0);
        // Both models are registered by the loader: the route is Core's gateway leg, labelled one-key by Try.
        const fallbackFetch = vi.fn<typeof fetch>(async () => { throw new Error("Unexpected Try fallback HTTP"); });
        const reply = await studioTryModel({ app } as never, request(model), { env: env(), fetch: fallbackFetch });
        expect(registries.some((registry) => registry.has(model))).toBe(true);
        expect(reply).toMatchObject({ ok: true, content: "through the gateway", route: { kind: "one-key" } });
        expect(sent.some(({ url, method }) => method === "POST" && url === `${GATEWAY}/chat/completions`)).toBe(true);
        expect(sent.some(({ url }) => url.startsWith("https://api.openai.com/"))).toBe(false);
        expect(fallbackFetch).not.toHaveBeenCalled();
        expect(JSON.stringify(reply)).not.toContain(KEY);
      });

      it("answers the agent's own later call with the same refusal, from the provider the project registered", async () => {
        vi.stubEnv(oneKey.ONE_KEY_ENV, undefined);
        const app = await makeApp(VENDOR);
        const registered = [app.providers, app.runtime?.providers].find((registry): registry is Registry => registry?.has(VENDOR) === true);
        expect(registered, "the load succeeded and registered a provider under the model id").toBeDefined();
        const probe = { agent: request(VENDOR).agent, messages: [{ role: "user", content: "Hello" }], tools: [], modalities: ["text"], signal: AbortSignal.timeout(2_000) };
        await expect(registered!.get(VENDOR).generate(probe as never)).rejects.toThrow(NO_CREDENTIAL);
        expect(sent, "the refusal is made before any request").toEqual([]);
      });

      it("goes to the vendor once its own key is given, and through the gateway again when that is forgotten", async () => {
        const app = await makeApp(VENDOR);
        const registry = [app.providers, app.runtime?.providers].find((item): item is Registry => item?.has(VENDOR) === true)!;
        const probe = { agent: request(VENDOR).agent, messages: [{ role: "user", content: "Hello" }], tools: [], modalities: ["text"], signal: AbortSignal.timeout(2_000) };
        const answer = async () => (await registry.get(VENDOR).generate(probe as never)).content;
        expect(registry.get(VENDOR), "one provider while nothing changes").toBe(registry.get(VENDOR));
        expect(await answer()).toBe("through the gateway");
        vi.stubEnv("OPENAI_API_KEY", OWN_KEY);
        expect(await answer()).toBe("direct vendor control");
        vi.stubEnv("OPENAI_API_KEY", undefined);
        expect(await answer()).toBe("through the gateway");
        vi.stubEnv(oneKey.ONE_KEY_ENV, undefined);
        await expect(answer()).rejects.toThrow(NO_CREDENTIAL);
      });

      it("decides each model on its own vendor's credential", async () => {
        const OTHER = "anthropic:claude-sonnet-4-6";
        vi.stubEnv(oneKey.ONE_KEY_ENV, undefined);
        vi.stubEnv("ANTHROPIC_API_KEY", OWN_KEY);
        const app = await makeApp(VENDOR, OTHER);
        const registry = [app.providers, app.runtime?.providers].find((item): item is Registry => item?.has(VENDOR) === true && item.has(OTHER))!;
        const probe = { agent: request(VENDOR).agent, messages: [{ role: "user", content: "Hello" }], tools: [], modalities: ["text"], signal: AbortSignal.timeout(2_000) };
        await expect(registry.get(VENDOR).generate(probe as never)).rejects.toThrow(NO_CREDENTIAL);
        expect(sent).toEqual([]);
        // The model whose credential is set gets its real provider: its call leaves for its own vendor (the stand-in refuses the wire).
        await registry.get(OTHER).generate({ ...probe, agent: request(OTHER).agent } as never).catch(() => undefined);
        expect(sent.length).toBeGreaterThan(0);
        expect(sent.every(({ url }) => url.startsWith("https://api.anthropic.com/"))).toBe(true);
        expect(sent.some(({ url }) => url.startsWith(`${GATEWAY}/`))).toBe(false);
      });

      it("keeps an explicitly configured vendor credential on the direct route", async () => {
        vi.stubEnv("OPENAI_API_KEY", OWN_KEY);
        const app = await makeApp(VENDOR);
        const fallbackFetch = vi.fn<typeof fetch>(async () => { throw new Error("Unexpected Try fallback HTTP"); });
        const reply = await studioTryModel({ app } as never, request(VENDOR), { env: env(true), fetch: fallbackFetch });
        expect(reply).toMatchObject({ ok: true, content: "direct vendor control" });
        expect(sent).toEqual([{ url: OPENAI_RESPONSES, method: "POST" }]);
        expect(fallbackFetch).not.toHaveBeenCalled();
        expect(JSON.stringify(reply)).not.toContain(OWN_KEY);
      });
    });
  }
});

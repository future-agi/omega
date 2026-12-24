// providerDefaults: false on createProviderFromModel reaches the wire: the requests carry none of the route's billed
// defaults, whether the provider is used directly, through runAgent's providers, or registered on an app.
import { describe, expect, it, vi } from "vitest";
import { ProviderRegistry, agent, createOmega, createProviderFromModel, runAgent } from "./index.js";

// A streamed call to the fake below ends before any output, which the run's own transient retry (on by default)
// resends after a 2 to 20 s wait on the real clock, past the 5 s test timeout. Its resends stay, and each one is
// checked like the first; only the wait is instant.
vi.mock("./model-transient-retry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-transient-retry.js")>();
  return {
    ...actual,
    resolveRuntimeModelRetryOptions: (...args: Parameters<typeof actual.resolveRuntimeModelRetryOptions>) =>
      ({ ...actual.resolveRuntimeModelRetryOptions(...args), sleep: async () => {} })
  };
});

type Seen = { url: string; headers: Record<string, string>; body: string };

function capture() {
  const seen: Seen[] = [];
  const fetch = (async (url: unknown, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
    seen.push({ url: String(url), headers, body: String(init?.body ?? "") });
    // A JSON body, not a stream: enough to read the request; a streamed call fails afterwards, which these tests ignore.
    return new Response(JSON.stringify({ id: "m", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { seen, fetch };
}

const ANTHROPIC = "anthropic:claude-sonnet-4-6";
const twoTurns = { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }, { role: "user", content: "again" }] };

function anthropicDefaults(request: Seen) {
  return {
    beta: request.headers["anthropic-beta"] ?? null,
    serverTools: /"web_search_|"web_fetch_/.test(request.body),
    contextManagement: /"context_management"/.test(request.body),
    oneHourTtl: /"ttl":"1h"/.test(request.body)
  };
}
const NONE = { beta: null, serverTools: false, contextManagement: false, oneHourTtl: false };

async function ignoringStreamEnd(run: () => Promise<unknown>): Promise<void> {
  try { await run(); } catch { /* the fake answers with JSON, so a streamed call fails after the request is read */ }
}

describe("createProviderFromModel providerDefaults: false on the wire", () => {
  it("sends the Anthropic defaults without the option, so the capture sees them when they are on", async () => {
    const { seen, fetch } = capture();
    await (createProviderFromModel(ANTHROPIC, { apiKey: "test-placeholder", fetch }) as any).generate(twoTurns);
    expect(anthropicDefaults(seen[0]!)).toEqual({ beta: "context-management-2025-06-27,compact-2026-01-12", serverTools: true, contextManagement: true, oneHourTtl: true });
  });

  it("drops every Anthropic default when the provider is used directly", async () => {
    const { seen, fetch } = capture();
    await (createProviderFromModel(ANTHROPIC, { apiKey: "test-placeholder", providerDefaults: false, fetch }) as any).generate(twoTurns);
    expect(seen).toHaveLength(1);
    expect(anthropicDefaults(seen[0]!)).toEqual(NONE);
  });

  it("drops them through runAgent's providers and providerFromModel, for an agent that sets nothing", async () => {
    for (const options of ["providers", "providerFromModel"] as const) {
      const { seen, fetch } = capture();
      const build = (model: string) => createProviderFromModel(model, { apiKey: "test-placeholder", providerDefaults: false, fetch });
      await ignoringStreamEnd(() => runAgent(agent({ name: "a", instructions: "x", model: ANTHROPIC }), "hi",
        options === "providers" ? { providers: new ProviderRegistry().register(build(ANTHROPIC)) } : { providerFromModel: build }));
      expect(seen.length).toBeGreaterThan(0);
      for (const request of seen) expect(anthropicDefaults(request)).toEqual(NONE);
    }
  });

  it("drops them for a provider registered on an app, as the docs register one", async () => {
    const { seen, fetch } = capture();
    const app = createOmega({
      providers: [createProviderFromModel(ANTHROPIC, { apiKey: "test-placeholder", providerDefaults: false, fetch })],
      agents: [agent({ name: "a", instructions: "x", model: ANTHROPIC })]
    });
    await ignoringStreamEnd(() => app.run("a", "hi"));
    expect(seen.length).toBeGreaterThan(0);
    for (const request of seen) expect(anthropicDefaults(request)).toEqual(NONE);
  });

  it("sends OpenAI's priority tier on the Responses route only when the app asked for it", async () => {
    for (const [providerDefaults, tier] of [[undefined, undefined], [false, undefined], [{ serviceTier: "priority" }, "priority"]] as const) {
      const { seen, fetch } = capture();
      const provider = createProviderFromModel("openai:o4-mini", { apiKey: "test-placeholder", fetch, ...(providerDefaults !== undefined ? { providerDefaults } : {}) });
      await ignoringStreamEnd(() => runAgent(agent({ name: "a", instructions: "x", model: "openai:o4-mini" }), "hi", { providers: new ProviderRegistry().register(provider) }));
      expect(seen[0]!.url).toBe("https://api.openai.com/v1/responses");
      expect(JSON.parse(seen[0]!.body).service_tier).toBe(tier);
    }
  });
});

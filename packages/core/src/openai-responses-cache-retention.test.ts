import { afterEach, describe, expect, it, vi } from "vitest";
import { createProviderFromModel, StructuredResponsesProvider, type AgentSpec, type ModelRequest } from "./index.js";

// OpenAI's prompt caching: `prompt_cache_retention` is "in_memory" or "24h" (extended retention, listed models only).
// Deterministic wire fixtures: a fake fetch, no network.

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "responses", sandbox: { mode: "none" } };
const request = (): ModelRequest => ({ agent, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as never);
const completed = { id: "resp_1", object: "response", status: "completed", model: "m", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] };

function build(model: string, baseUrl: string, extra: Record<string, unknown> = {}, refuse = 0) {
  const bodies: Record<string, any>[] = [];
  const provider = new StructuredResponsesProvider({
    id: "p", model, baseUrl, apiKey: "k", ...extra,
    fetch: async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (bodies.length <= refuse && "prompt_cache_retention" in body) {
        return Response.json({ error: { message: "Unsupported parameter: 'prompt_cache_retention' is not supported with this organization.", type: "invalid_request_error" } }, { status: 400 });
      }
      return Response.json(completed);
    }
  } as never);
  return { provider, bodies };
}

const OPENAI = "https://api.openai.com/v1";

describe("OpenAI Responses promptCacheRetention", () => {
  it("sends 24h by default for a listed model on OpenAI's own API", async () => {
    for (const model of ["gpt-5.1", "gpt-5", "gpt-4.1", "gpt-5.1-codex-max", "gpt-5.2-2025-12-11"]) {
      const { provider, bodies } = build(model, OPENAI);
      await provider.generate(request());
      expect(bodies[0]?.prompt_cache_retention, model).toBe("24h");
    }
  });

  it("sends nothing for a model OpenAI does not list", async () => {
    for (const model of ["gpt-5-mini", "gpt-5-nano", "gpt-4o", "o3", "gpt-5.1-mini"]) {
      const { provider, bodies } = build(model, OPENAI);
      await provider.generate(request());
      expect("prompt_cache_retention" in bodies[0]!, model).toBe(false);
    }
  });

  it("sends nothing on a gateway, Azure or OpenRouter base URL unless the caller sets it", async () => {
    for (const baseUrl of ["https://openrouter.ai/api/v1", "https://gateway.example.test/v1", "https://r.openai.azure.com/openai/v1"]) {
      const { provider, bodies } = build("gpt-5.1", baseUrl);
      await provider.generate(request());
      expect("prompt_cache_retention" in bodies[0]!, baseUrl).toBe(false);
    }
    const { provider, bodies } = build("gpt-5.1", "https://gateway.example.test/v1", { promptCacheRetention: "24h" });
    await provider.generate(request());
    expect(bodies[0]?.prompt_cache_retention).toBe("24h");
  });

  it("false sends nothing and an explicit in_memory is sent as given", async () => {
    const off = build("gpt-5.1", OPENAI, { promptCacheRetention: false });
    await off.provider.generate(request());
    expect("prompt_cache_retention" in off.bodies[0]!).toBe(false);
    const memory = build("gpt-5.1", OPENAI, { promptCacheRetention: "in_memory" });
    await memory.provider.generate(request());
    expect(memory.bodies[0]?.prompt_cache_retention).toBe("in_memory");
  });

  it("rejects a value outside in_memory, 24h and false", () => {
    for (const bad of ["1h", "", 24, null, true]) {
      expect(() => build("gpt-5.1", OPENAI, { promptCacheRetention: bad }), String(bad)).toThrow(/promptCacheRetention/);
    }
  });

  it("sends once more without the field after a 400 that names it, in generate and in stream", async () => {
    const generated = build("gpt-5.1", OPENAI, {}, 1);
    const response = await generated.provider.generate(request());
    expect(generated.bodies.map((body) => "prompt_cache_retention" in body)).toEqual([true, false]);
    expect(response.content).toBe("ok");

    const bodies: Record<string, any>[] = [];
    const streamer = new StructuredResponsesProvider({
      id: "p", model: "gpt-5.1", baseUrl: OPENAI, apiKey: "k",
      fetch: async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        bodies.push(body);
        if ("prompt_cache_retention" in body) return Response.json({ error: { message: "bad prompt_cache_retention" } }, { status: 400 });
        const events = [{ type: "response.completed", response: completed }];
        return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
    } as never);
    let done = false;
    for await (const event of streamer.stream(request())) if (event.kind === "model.stream.completed") done = true;
    expect(done).toBe(true);
    expect(bodies.map((body) => "prompt_cache_retention" in body)).toEqual([true, false]);
  });

  it("does not retry a 400 that names another field, and retries only once", async () => {
    const other = new StructuredResponsesProvider({
      id: "p", model: "gpt-5.1", baseUrl: OPENAI, apiKey: "k",
      fetch: async () => Response.json({ error: { message: "bad input" } }, { status: 400 })
    } as never);
    await expect(other.generate(request())).rejects.toThrow(/400/);
    const seen: Record<string, any>[] = [];
    const stubborn = new StructuredResponsesProvider({
      id: "p", model: "gpt-5.1", baseUrl: OPENAI, apiKey: "k",
      fetch: async (_url: unknown, init?: RequestInit) => { seen.push(JSON.parse(String(init?.body))); return Response.json({ error: { message: "bad prompt_cache_retention" } }, { status: 400 }); }
    } as never);
    await expect(stubborn.generate(request())).rejects.toThrow(/400/);
    expect(seen.map((body) => "prompt_cache_retention" in body)).toEqual([true, false]);
  });
});

describe("OpenAI Responses promptCacheRetention default by billing source and deployment", () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const sent = async (billingSource: "managed" | "caller" | "unknown" | undefined, extra: Record<string, unknown> = {}, baseUrl = OPENAI) => {
    const { provider, bodies } = build("gpt-5.1", baseUrl, extra);
    await (billingSource === undefined ? provider : Object.assign(provider, { billingSource })).generate(request());
    return bodies[0]!;
  };

  it("sends in_memory for a managed or unknown billing source with no caller value", async () => {
    expect((await sent("managed")).prompt_cache_retention).toBe("in_memory");
    expect((await sent("unknown")).prompt_cache_retention).toBe("in_memory");
  });

  it("sends in_memory when any Future AGI deployment signal is set", async () => {
    for (const name of ["OMEGA_DEPLOY_ID", "OMEGA_DEPLOY_ENV", "OMEGA_RUN_SOURCE", "OMEGA_RUN_EVENTS_URL", "OMEGA_PLATFORM_CREDENTIAL_DIGEST", "OMEGA_REVISION_CONTROL_DIGEST"]) {
      vi.stubEnv(name, "x");
      expect((await sent(undefined)).prompt_cache_retention, name).toBe("in_memory");
      vi.unstubAllEnvs();
    }
  });

  it("keeps 24h for the operator's own key with no signal, and a blank signal is no signal", async () => {
    expect((await sent("caller")).prompt_cache_retention).toBe("24h");
    vi.stubEnv("OMEGA_DEPLOY_ID", "  ");
    expect((await sent(undefined)).prompt_cache_retention).toBe("24h");
    vi.stubEnv("OMEGA_DEPLOY_NAME", "support-agent");
    vi.stubEnv("OMEGA_DEPLOY_REVISION", "3");
    expect((await sent(undefined)).prompt_cache_retention).toBe("24h");
  });

  it("an explicit 24h wins under a managed source or signal, and false sends nothing", async () => {
    expect((await sent("managed", { promptCacheRetention: "24h" })).prompt_cache_retention).toBe("24h");
    vi.stubEnv("OMEGA_DEPLOY_ID", "dep-0123456789abcdef");
    expect((await sent(undefined, { promptCacheRetention: "24h" })).prompt_cache_retention).toBe("24h");
    expect("prompt_cache_retention" in (await sent("managed", { promptCacheRetention: false }))).toBe(false);
    expect("prompt_cache_retention" in (await sent(undefined, { promptCacheRetention: false }))).toBe(false);
  });

  it("sends nothing on a non-OpenAI base URL under a managed source or signal", async () => {
    expect("prompt_cache_retention" in (await sent("managed", {}, "https://gateway.example.test/v1"))).toBe(false);
    vi.stubEnv("OMEGA_DEPLOY_ID", "dep-0123456789abcdef");
    expect("prompt_cache_retention" in (await sent(undefined, {}, "https://gateway.example.test/v1"))).toBe(false);
  });

  it("retries once without the field after a 400 under the in_memory default", async () => {
    const { provider, bodies } = build("gpt-5.1", OPENAI, {}, 1);
    await Object.assign(provider, { billingSource: "managed" as const }).generate(request());
    expect(bodies.map((b) => b.prompt_cache_retention)).toEqual(["in_memory", undefined]);
  });
});

describe("OpenAI Responses: where the system text goes", () => {
  const withSystem = (): ModelRequest => ({ ...request(), messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "hi" }] }) as never;

  it("GPT-6.2 and later get it as the first developer message, which is the part OpenAI can cache", async () => {
    for (const model of ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra"]) {
      const { provider, bodies } = build(model, OPENAI);
      await provider.generate(withSystem());
      expect(bodies[0]?.input[0], model).toEqual({ role: "developer", content: "Be brief." });
      expect(bodies[0]?.instructions, model).not.toContain("Be brief.");
    }
  });

  it("earlier models, another base URL and an explicit false keep it in instructions", async () => {
    const cases: [string, string, Record<string, unknown>][] = [
      ["gpt-4o", OPENAI, {}], ["gpt-6-luna", OPENAI, {}], ["gpt-6.1-terra", OPENAI, {}],
      ["gpt-6.2-sol", "https://gateway.example.test/v1", {}], ["gpt-6.2-sol", OPENAI, { cacheSystemInInput: false }]
    ];
    for (const [model, baseUrl, extra] of cases) {
      const { provider, bodies } = build(model, baseUrl, extra);
      await provider.generate(withSystem());
      expect(bodies[0]?.instructions, `${model} ${baseUrl}`).toBe("Be brief.");
    }
  });

  const chain = { previousResponseId: "resp_1", newMessagesFrom: 1 };
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["conversation", { conversation: "conv_1" }, {}],
    ["prompt", { prompt: { id: "pmpt_1" } }, {}],
    ["truncation of the provider", { truncation: "auto" }, {}],
    ["truncation of the request", {}, { truncation: "auto" }],
    ["the first call of a chain", {}, { responsesChain: {} }],
    ["a chained call", {}, { responsesChain: chain }],
    ["a response id as an option", { previousResponseId: "resp_1" }, {}],
    ["compaction by the server", { contextManagement: [{ type: "compaction" }] }, {}],
    ["an option nobody knows", { somethingNew: true }, {}]
  ])("stays in instructions, as for earlier models, with %s", async (_name, options, extra) => {
    for (const model of ["gpt-4o", "gpt-6.3-astra"]) {
      const { provider, bodies } = build(model, OPENAI, options);
      await provider.generate({ ...withSystem(), ...extra });
      expect(bodies[0]?.instructions, model).toBe("Be brief.");
      expect(bodies[0]?.input.map((item: { role: string }) => item.role), model).toEqual(["user"]);
      expect(bodies[0]?.previous_response_id, model).toBe(extra.responsesChain === chain ? "resp_1" : undefined);
    }
  });

  it("goes in input with options that leave the input alone, for a model given as text too, and wherever cacheSystemInInput is true", async () => {
    const bodies: Record<string, any>[] = [];
    const named = createProviderFromModel("openai:gpt-6.3-astra", {
      env: { OPENAI_API_KEY: "k" }, reasoningEffort: "low", timeoutMs: 1000,
      fetch: (async (_url: unknown, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); return Response.json(completed); }) as typeof fetch
    });
    await named.generate(withSystem());
    for (const options of [
      { truncation: "disabled", store: false, metadata: { team: "a" }, serviceTier: "flex", include: ["reasoning.encrypted_content"], conversation: undefined },
      { conversation: "conv_1", cacheSystemInInput: true }
    ]) {
      const built = build("gpt-6.3-astra", OPENAI, options);
      await built.provider.generate(withSystem());
      bodies.push(built.bodies[0]!);
    }
    expect(bodies.map((body) => body.input[0])).toEqual(bodies.map(() => ({ role: "developer", content: "Be brief." })));
    expect(bodies).toHaveLength(3);
  });
});

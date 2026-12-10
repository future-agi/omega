import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider
} from "./models.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import type { ModelProvider, ModelRequest } from "./types.js";

// Keep these tests compilable on BASE: the new field must fail by assertion, not collection.
type RequestWithBudget = ModelRequest & { readonly thinkingBudget?: number };
type Kind = "chat" | "responses" | "anthropic" | "gemini2" | "gemini3";
type Mode = "generate" | "stream";
const kinds: readonly Kind[] = ["chat", "responses", "anthropic", "gemini2", "gemini3"];
const modes: readonly Mode[] = ["generate", "stream"];
const request = (extra: Partial<RequestWithBudget> = {}): RequestWithBudget => ({
  agent: { id: "reasoning-test", name: "Reasoning test", instructions: "Answer.", model: "test" },
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  modalities: ["text"],
  ...extra
});

function harness(kind: Kind, tuning: { thinkingBudget?: number; thinkingEffort?: string; reasoningEffort?: string } = {}) {
  const bodies: string[] = [];
  let authCalls = 0;
  // Stop at the wire boundary: no provider response shape can mask a validation failure.
  const dispatched = new Error("request captured by test transport");
  const token = async () => { authCalls += 1; return "test-only"; };
  const fetchImpl: typeof fetch = async (_url, init) => {
    bodies.push(String(init?.body));
    throw dispatched;
  };
  const common = { id: "reasoning-test", model: "test", baseUrl: "https://provider.invalid", token, fetch: fetchImpl };
  const provider: ModelProvider = kind === "chat"
    ? new ChatCompletionsCompatibleProvider({ ...common, ...tuning })
    : kind === "responses"
      ? new StructuredResponsesProvider({ ...common, ...tuning })
      : kind === "anthropic"
        ? new AnthropicMessagesProvider({ ...common, authMode: "apiKey", ...tuning })
        : createVertexGeminiStreamingProvider({
            project: "test-project", location: "global",
            model: kind === "gemini2" ? "gemini-2.5-flash" : "gemini-3.5-flash",
            tokenSource: token, fetch: fetchImpl,
            ...(tuning.reasoningEffort !== undefined ? { reasoningEffort: tuning.reasoningEffort } : {})
          });
  const invoke = async (input: ModelRequest, mode: Mode) => {
    if (mode === "generate") await provider.generate(input);
    else {
      if (provider.stream === undefined) throw new Error("missing stream implementation");
      for await (const _event of provider.stream(input)) { /* drain to the dispatch boundary */ }
    }
  };
  const send = async (input: ModelRequest, mode: Mode) => {
    await expect(invoke(input, mode)).rejects.toBe(dispatched);
    return JSON.parse(bodies[bodies.length - 1]!) as Record<string, unknown>;
  };
  return { provider, bodies, invoke, send, authCalls: () => authCalls };
}

function baseline(kind: Kind, mode: Mode): string {
  const messages = [{ role: "user", content: "hi" }];
  if (kind === "chat") return JSON.stringify({ model: "test", messages,
    ...(mode === "stream" ? { stream: true, stream_options: { include_usage: true } } : {}) });
  if (kind === "responses") return JSON.stringify({ model: "test", input: messages,
    ...(mode === "stream" ? { stream: true } : {}) });
  if (kind === "anthropic") return JSON.stringify({ model: "test", max_tokens: 4096, messages,
    ...(mode === "stream" ? { stream: true } : {}) });
  return JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }],
    generationConfig: { thinkingConfig: kind === "gemini2" ? { thinkingBudget: -1 } : { thinkingLevel: "HIGH" } } });
}

for (const mode of modes) {
  describe(`per-request reasoning (${mode})`, () => {
    it("overrides the Anthropic provider budget for one call only", async () => {
      const h = harness("anthropic", { thinkingBudget: 4096 });
      const one = await h.send(request({ thinkingBudget: 2048, temperature: 0.25 }), mode);
      expect(one.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
      expect(one.max_tokens).toBe(10240);
      expect(one).not.toHaveProperty("temperature");
      const next = await h.send(request(), mode);
      expect(next.thinking).toEqual({ type: "enabled", budget_tokens: 4096 });
      expect(next.max_tokens).toBe(12288);
    });

    it("lets a request budget select budgeted thinking over the provider adaptive default", async () => {
      const h = harness("anthropic", { thinkingEffort: "high" });
      const body = await h.send(request({ thinkingBudget: 2048 }), mode);
      expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
      expect(body).not.toHaveProperty("output_config");
      expect((await h.send(request(), mode)).thinking).toEqual({ type: "adaptive" });
    });

    it("uses a zero request budget to turn off Anthropic thinking for one call", async () => {
      const h = harness("anthropic", { thinkingBudget: 4096, thinkingEffort: "high" });
      const body = await h.send(request({ thinkingBudget: 0, temperature: 0.25 }), mode);
      expect(body).not.toHaveProperty("thinking");
      expect(body).not.toHaveProperty("output_config");
      expect(body.temperature).toBe(0.25);
      expect(body.max_tokens).toBe(4096);
      expect((await h.send(request(), mode)).thinking).toEqual({ type: "adaptive" });
    });

    it("refuses a positive Anthropic request budget below 1024 before auth or dispatch", async () => {
      const h = harness("anthropic");
      for (const thinkingBudget of [1, 1023]) {
        await expect(h.invoke(request({ thinkingBudget }), mode)).rejects.toThrow(RangeError);
      }
      expect(h.authCalls()).toBe(0);
      expect(h.bodies).toEqual([]);
    });

    it("checks the Anthropic output cap against the request budget, not the provider default", async () => {
      const h = harness("anthropic", { thinkingBudget: 1024 });
      await expect(h.invoke(request({ thinkingBudget: 4096, maxOutputTokens: 2048 }), mode))
        .rejects.toThrow("max_tokens to be greater than budget_tokens");
      expect(h.authCalls()).toBe(0);
      expect(h.bodies).toEqual([]);
    });

    it("rebuilds and validates Anthropic headroom before retry authentication", async () => {
      let authCalls = 0;
      const bodies: string[] = [];
      const options = {
        id: "reasoning-retry-test", model: "test", baseUrl: "https://provider.invalid",
        authMode: "apiKey" as const, thinkingBudget: 1024,
        token: async () => { authCalls += 1; return "test-only"; },
        onUnauthorized: async () => { options.thinkingBudget = 4096; },
        fetch: (async (_url, init) => {
          bodies.push(String(init?.body));
          return new Response("unauthorized", { status: 401 });
        }) as typeof fetch
      };
      const provider = new AnthropicMessagesProvider(options);
      const input = request({ maxOutputTokens: 2048 });
      const invoke = async () => {
        if (mode === "generate") await provider.generate(input);
        else for await (const _event of provider.stream(input)) { /* drain */ }
      };
      await expect(invoke()).rejects.toThrow("max_tokens to be greater than budget_tokens");
      // One initial header resolution and one refresh precheck; no retry header resolution.
      expect(authCalls).toBe(2);
      expect(bodies).toHaveLength(1);
      expect(JSON.parse(bodies[0]!).thinking).toEqual({ type: "enabled", budget_tokens: 1024 });
    });

    it("preserves non-enumerable own Anthropic budgets through masking without mutating the caller", async () => {
      const h = harness("anthropic", { thinkingBudget: 4096 });
      for (const thinkingBudget of [0, 2048]) {
        const input = Object.freeze(Object.defineProperty(request({ temperature: 0.25 }), "thinkingBudget", { value: thinkingBudget }));
        const before = Object.getOwnPropertyDescriptor(input, "thinkingBudget");
        const body = await h.send(input, mode);
        if (thinkingBudget === 0) {
          expect(body).not.toHaveProperty("thinking");
          expect(body.temperature).toBe(0.25);
          expect(body.max_tokens).toBe(4096);
        } else {
          expect(body.thinking).toEqual({ type: "enabled", budget_tokens: thinkingBudget });
          expect(body.max_tokens).toBe(10240);
        }
        expect(Object.getOwnPropertyDescriptor(input, "thinkingBudget")).toEqual(before);
      }
      expect((await h.send(request(), mode)).thinking).toEqual({ type: "enabled", budget_tokens: 4096 });
    });

    it("refuses non-enumerable own Anthropic budgets below 1024 before masking or auth", async () => {
      const h = harness("anthropic", { thinkingBudget: 4096 });
      let messageReads = 0;
      for (const thinkingBudget of [1, 1023]) {
        const input = Object.defineProperty(request(), "thinkingBudget", { value: thinkingBudget });
        Object.defineProperty(input, "messages", { get: () => { messageReads += 1; throw new Error("masking must not run"); } });
        await expect(h.invoke(input, mode)).rejects.toThrow(RangeError);
      }
      expect(messageReads).toBe(0);
      expect(h.authCalls()).toBe(0);
      expect(h.bodies).toEqual([]);
    });

    it("retains explicit Anthropic effort precedence and the empty-effort off switch", async () => {
      const h = harness("anthropic", { thinkingBudget: 4096 });
      const adaptive = await h.send(request({ thinkingBudget: 2048, reasoningEffort: "future-effort" }), mode);
      expect(adaptive.thinking).toEqual({ type: "adaptive" });
      expect(adaptive.output_config).toEqual({ effort: "future-effort" });
      expect(await h.send(request({ thinkingBudget: 2048, reasoningEffort: "" }), mode)).not.toHaveProperty("thinking");
    });

    for (const kind of ["gemini2", "gemini3"] as const) {
      it(`${kind} maps a request budget to native thinkingConfig without leaking it to the next call`, async () => {
        const h = harness(kind);
        for (const thinkingBudget of [2048, 0, 512]) {
          const body = await h.send(request({ thinkingBudget }), mode);
          expect(body.generationConfig).toEqual({ thinkingConfig: { thinkingBudget } });
        }
        await h.send(request(), mode);
        expect(h.bodies[h.bodies.length - 1]).toBe(baseline(kind, mode));
      });

      it(`${kind} preserves non-enumerable own budgets through masking without mutating the caller`, async () => {
        const h = harness(kind);
        for (const thinkingBudget of [2048, 0, 512]) {
          const input = Object.freeze(Object.defineProperty(request(), "thinkingBudget", { value: thinkingBudget }));
          const before = Object.getOwnPropertyDescriptor(input, "thinkingBudget");
          expect((await h.send(input, mode)).generationConfig).toEqual({ thinkingConfig: { thinkingBudget } });
          expect(Object.getOwnPropertyDescriptor(input, "thinkingBudget")).toEqual(before);
        }
        await h.send(request(), mode);
        expect(h.bodies[h.bodies.length - 1]).toBe(baseline(kind, mode));
      });

      it(`${kind} request budget overrides provider suppression but explicit empty effort still wins`, async () => {
        const h = harness(kind, { reasoningEffort: "" });
        expect((await h.send(request({ thinkingBudget: 2048 }), mode)).generationConfig)
          .toEqual({ thinkingConfig: { thinkingBudget: 2048 } });
        expect((await h.send(request({ thinkingBudget: 2048, reasoningEffort: "" }), mode)).generationConfig)
          .toEqual({ thinkingConfig: { thinkingBudget: 0 } });
      });
    }

    for (const kind of kinds) {
      it(`${kind} rejects malformed budgets before auth or dispatch`, async () => {
        const h = harness(kind);
        for (const thinkingBudget of [1.5, -1, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
          await expect(h.invoke(request({ thinkingBudget }), mode)).rejects.toThrow(RangeError);
        }
        for (const thinkingBudget of [null, "2048", false, {}]) {
          await expect(h.invoke({ ...request(), thinkingBudget } as unknown as ModelRequest, mode)).rejects.toThrow(TypeError);
        }
        expect(h.authCalls()).toBe(0);
        expect(h.bodies).toEqual([]);
      });

      it(`${kind} rejects non-string effort before auth or dispatch`, async () => {
        const h = harness(kind);
        for (const reasoningEffort of [null, 7, false, {}, ["high"]]) {
          await expect(h.invoke({ ...request(), reasoningEffort } as unknown as ModelRequest, mode)).rejects.toThrow(TypeError);
        }
        expect(h.authCalls()).toBe(0);
        expect(h.bodies).toEqual([]);
      });

      it(`${kind} refuses accessor reasoning fields without invoking them`, async () => {
        const h = harness(kind);
        let reads = 0;
        for (const field of ["reasoningEffort", "thinkingBudget"] as const) {
          const input = request();
          Object.defineProperty(input, field, { enumerable: true, get: () => { reads += 1; return field === "thinkingBudget" ? 2048 : "high"; } });
          await expect(h.invoke(input, mode)).rejects.toThrow(TypeError);
        }
        expect(reads).toBe(0);
        expect(h.authCalls()).toBe(0);
        expect(h.bodies).toEqual([]);
      });

      it(`${kind} keeps absent fields byte-identical to the BASE wire fixture`, async () => {
        const h = harness(kind);
        await h.send(request(), mode);
        expect(h.bodies[0]).toBe(baseline(kind, mode));
        await h.send({ ...request(), reasoningEffort: undefined, thinkingBudget: undefined } as unknown as ModelRequest, mode);
        expect(h.bodies[1]).toBe(baseline(kind, mode));
      });

      it(`${kind} ignores inherited reasoning fields`, async () => {
        const h = harness(kind);
        const input = Object.assign(Object.create({ reasoningEffort: null, thinkingBudget: -1 }), request()) as ModelRequest;
        await h.send(input, mode);
        expect(h.bodies[0]).toBe(baseline(kind, mode));
      });

      it(`${kind} preserves non-enumerable own efforts through masking without mutating the caller`, async () => {
        const h = harness(kind);
        for (const reasoningEffort of ["future-effort", ""]) {
          const input = Object.freeze(Object.defineProperty(request(), "reasoningEffort", { value: reasoningEffort }));
          const before = Object.getOwnPropertyDescriptor(input, "reasoningEffort");
          const body = await h.send(input, mode);
          if (kind === "chat") {
            if (reasoningEffort === "") expect(body).not.toHaveProperty("reasoning_effort");
            else expect(body.reasoning_effort).toBe(reasoningEffort);
          } else if (kind === "responses") {
            if (reasoningEffort === "") expect(body).not.toHaveProperty("reasoning");
            else expect(body.reasoning).toEqual({ effort: reasoningEffort });
          } else if (kind === "anthropic") {
            if (reasoningEffort === "") expect(body).not.toHaveProperty("thinking");
            else expect(body.output_config).toEqual({ effort: reasoningEffort });
          } else {
            expect(body.generationConfig).toEqual({ thinkingConfig: reasoningEffort === ""
              ? { thinkingBudget: 0 }
              : kind === "gemini2" ? { thinkingBudget: -1 } : { thinkingLevel: "FUTURE-EFFORT" } });
          }
          expect(Object.getOwnPropertyDescriptor(input, "reasoningEffort")).toEqual(before);
        }
        await h.send(request(), mode);
        expect(h.bodies[h.bodies.length - 1]).toBe(baseline(kind, mode));
      });

      it(`${kind} accepts future effort strings without an allowlist`, async () => {
        const body = await harness(kind).send(request({ reasoningEffort: "future-effort" }), mode);
        if (kind === "chat") expect(body.reasoning_effort).toBe("future-effort");
        else if (kind === "responses") expect(body.reasoning).toEqual({ effort: "future-effort" });
        else if (kind === "anthropic") expect(body.output_config).toEqual({ effort: "future-effort" });
        else expect(body.generationConfig).toEqual({ thinkingConfig: kind === "gemini2" ? { thinkingBudget: -1 } : { thinkingLevel: "FUTURE-EFFORT" } });
      });
    }
  });
}

/**
 * The conformance-kit builder must build its provider from EVERY provider option it accepts, not from a
 * fixed list: a kit run with only `token` used to send no Authorization header.
 */
import { describe, expect, it } from "vitest";
import { createOmegaChatModelProvider, createOmegaChatModelProviderConformanceKitOptions, runOmegaChatModelProviderConformanceKit } from "./index.js";

type WireCall = { readonly headers: Record<string, string>; readonly body: Record<string, unknown> };

// Core masks the sent credential in HTTP-error diagnostics, so the leak these tests need is a provider that
// echoes the credential in a successful reply: only the kit's live redaction list can catch that.
function chatEcho(text: (authorization: string) => string): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => Response.json({
    choices: [{ index: 0, message: { role: "assistant", content: text((init?.headers as Record<string, string>).authorization!) }, finish_reason: "stop" }]
  })) as typeof fetch;
}

function chatFetch(calls: WireCall[]): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      headers: { ...(init?.headers as Record<string, string> | undefined) },
      body: JSON.parse(String(init?.body)) as Record<string, unknown>
    });
    return Response.json({
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
    });
  }) as typeof fetch;
}

describe("chat conformance-kit builder forwards provider options", () => {
  it("redacts every callback token from evidence, including tokens used after building the kit", async () => {
    const tokens = ["fixture-chat-token-one", "fixture-chat-token-two"];
    let call = 0;
    const options = createOmegaChatModelProviderConformanceKitOptions({
      baseUrl: "http://127.0.0.1/v1",
      model: "fixture",
      live: true,
      token: async () => tokens[Math.min(call++, 1)]!,
      fetch: chatEcho((authorization) => `echo ${authorization}; previous=${tokens[0]}`)
    });
    const { runOmegaModelProviderConformanceKit } = await import("@omega/model-provider-adapter");
    for (let index = 0; index < 2; index += 1) {
      const result = await runOmegaModelProviderConformanceKit(options);
      for (const token of tokens) expect(JSON.stringify(result)).not.toContain(token);
      expect(result.report.gates.find((gate) => gate.id === "no_secret_values")?.status).toBe("failed");
    }
    expect(options.redactionSecrets).toEqual(expect.arrayContaining(tokens));
  });

  it("redacts a rotating callback token through the one-call runOmegaChatModelProviderConformanceKit as well", async () => {
    let call = 0;
    const secret = (n: number) => `fixture-chat-one-call-token-${n}`;
    const result = await runOmegaChatModelProviderConformanceKit({
      baseUrl: "http://127.0.0.1/v1",
      model: "fixture",
      live: true,
      token: async () => secret((call += 1)),
      fetch: chatEcho((authorization) => `echo ${authorization}`)
    });
    expect(call).toBeGreaterThan(0);
    for (let n = 1; n <= call; n += 1) expect(JSON.stringify(result)).not.toContain(secret(n));
    expect(result.report.gates.find((gate) => gate.id === "no_secret_values")?.status).toBe("failed");
  });

  it("token, reasoningEffort and extraBody reach the wire", async () => {
    const calls: WireCall[] = [];
    await runOmegaChatModelProviderConformanceKit({
      baseUrl: "http://gateway.test/v1",
      model: "qwen2.5-7b-instruct",
      live: true,
      fetch: chatFetch(calls),
      token: () => "rotating-token",
      reasoningEffort: "low",
      extraBody: { priority: "batch" }
    });
    expect(calls[0]?.headers.authorization).toBe("Bearer rotating-token");
    expect(calls[0]?.body.reasoning_effort).toBe("low");
    expect(calls[0]?.body.extra_body).toEqual({ priority: "batch" });
  });

  it("kit-only options stay with the kit and do not leak into the provider", () => {
    const options = createOmegaChatModelProviderConformanceKitOptions({
      baseUrl: "http://gateway.test/v1",
      model: "m",
      requiredModalities: ["text"],
      timeoutMs: 1234,
      prompt: "say ok",
      reasoningEffort: "high"
    });
    expect(options.timeoutMs).toBe(1234);
    expect(options.prompt).toBe("say ok");
    expect("reasoningEffort" in options).toBe(false);
  });

  it("streamIntegrity stays with the kit and runs its stream-integrity gate", async () => {
    const streamIntegrity = {
      wire: "chat-completions" as const,
      createProvider: (fetch: typeof globalThis.fetch) => createOmegaChatModelProvider({ baseUrl: "http://127.0.0.1/v1", model: "m", fetch })
    };
    const options = createOmegaChatModelProviderConformanceKitOptions({ baseUrl: "http://127.0.0.1/v1", model: "m", streamIntegrity, fetch: chatFetch([]) });
    expect(options.streamIntegrity).toBe(streamIntegrity);
    const result = await runOmegaChatModelProviderConformanceKit({ baseUrl: "http://127.0.0.1/v1", model: "m", streamIntegrity, fetch: chatFetch([]) });
    expect(result.report.gates.find((gate) => gate.id === "model_provider_stream_integrity")?.status).toBe("passed");
  });
});

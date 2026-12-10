import {
  collectModelStream,
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  type ModelRequest
} from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  createOmegaResponseModelProvider,
  createOmegaResponseModelProviderFromEnv,
  OMEGA_MODEL_RESPONSE_PROVIDER_ADAPTER_FAMILY,
  OMEGA_MODEL_RESPONSE_PROVIDER_PACKAGE_ID,
  runOmegaResponseModelProviderConformanceKit
} from "./index.js";

describe("Omega response model provider", () => {
  it("forwards the caller-proven original image capability to the wire", async () => {
    for (const supportsOriginalImageDetail of [false, true]) {
      let detail: unknown;
      const provider = createOmegaResponseModelProvider({
        id: `response-image-${supportsOriginalImageDetail}`,
        baseUrl: "https://model.example/v1",
        model: "frontier-response",
        supportsOriginalImageDetail,
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as {
            input: Array<{ content?: Array<{ detail?: string }> }>;
          };
          detail = body.input[0]?.content?.[0]?.detail;
          return Response.json({ id: "image-response", output_text: "ok", output: [] });
        }
      });
      await provider.generate({
        agent: {
          id: "image-agent",
          name: "Image Agent",
          model: "frontier-response",
          instructions: "Inspect."
        },
        messages: [{
          role: "user",
          content: [{ type: "image", data: "AA==", mimeType: "image/png", imageDetail: "original" }]
        }],
        tools: [],
        modalities: ["text", "image"]
      });
      expect(detail).toBe(supportsOriginalImageDetail ? "original" : "auto");
    }
  });

  it("runs package conformance through response-style provider calls without leaking secrets", async () => {
    const requests: Array<{
      readonly url: string;
      readonly authorization: string | undefined;
      readonly body: Record<string, unknown>;
    }> = [];
    const secret = "fixture-response-secret";
    const fetcher: typeof fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        readonly model: string;
        readonly input: readonly { readonly content: string }[];
      };
      requests.push({
        url: String(input),
        authorization: (init?.headers as Record<string, string> | undefined)?.authorization,
        body: body as unknown as Record<string, unknown>
      });
      const last = body.input.at(-1)?.content ?? "";
      return new Response(JSON.stringify({
        output_text: last.replace("Reply with exactly: ", "")
      }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    };

    const result = await runOmegaResponseModelProviderConformanceKit({
      id: "response-fixture",
      baseUrl: "https://model.example/v1",
      model: "frontier-response",
      apiKey: secret,
      credentialRef: "OMEGA_MODEL_API_KEY",
      reasoningEffort: "xhigh",
      maxOutputTokens: 32768,
      fetch: fetcher,
      generatedAt: "2026-05-31T00:00:00.000Z",
      requireLive: true,
      live: true
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: "https://model.example/v1/responses",
      authorization: `Bearer ${secret}`,
      body: {
        model: "frontier-response",
        reasoning: { effort: "xhigh" },
        max_output_tokens: 32768
      }
    });
    expect(result).toMatchObject({
      protocol: "omega-model-provider-conformance-kit/v0",
      providerId: "response-fixture",
      status: "passed",
      ready: true,
      summary: {
        package: OMEGA_MODEL_RESPONSE_PROVIDER_PACKAGE_ID,
        adapterFamily: OMEGA_MODEL_RESPONSE_PROVIDER_ADAPTER_FAMILY,
        gates: 5,
        failedGates: 0,
        noSecretGate: "passed"
      },
      releaseEvidence: {
        kind: "model_provider_smoke",
        status: "passed",
        metadata: expect.objectContaining({
          providerId: "response-fixture",
          providerKind: "responses-compatible",
          providerModel: "frontier-response",
          credentialRef: "OMEGA_MODEL_API_KEY",
          package: OMEGA_MODEL_RESPONSE_PROVIDER_PACKAGE_ID,
          adapterFamily: OMEGA_MODEL_RESPONSE_PROVIDER_ADAPTER_FAMILY
        })
      },
      proofReceipt: {
        protocol: "omega-evidence-proof/v0",
        surface: "model-provider-conformance",
        subject: expect.objectContaining({
          kind: "model_provider_smoke",
          id: "response-fixture.smoke"
        })
      }
    });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("creates a provider from environment references and preserves response streaming support", async () => {
    const fetcher: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { readonly stream?: boolean };
      if (body.stream === true) {
        return new Response(new ReadableStream({
          start(controller) {
            const encoder = new TextEncoder();
            controller.enqueue(encoder.encode('data: {"type":"response.output_text.delta","delta":"hello"}\n\n'));
            controller.enqueue(encoder.encode('data: {"type":"response.output_text.delta","delta":" world"}\n\n'));
            controller.enqueue(encoder.encode('data: {"type":"response.completed","response":{"status":"completed"}}\n\n'));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          }
        }), {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        });
      }
      return new Response(JSON.stringify({ output_text: "hello world" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    };
    const provider = createOmegaResponseModelProviderFromEnv({
      env: {
        OMEGA_MODEL_PROVIDER_ID: "env-response",
        OMEGA_MODEL_BASE_URL: "https://model.example/v1",
        OMEGA_MODEL: "frontier-env-response",
        OMEGA_MODEL_API_KEY: "env-secret"
      },
      fetch: fetcher
    });

    expect(provider.descriptor).toMatchObject({
      id: "env-response",
      toolResultMedia: ["image"],
      providerModel: "frontier-env-response",
      credentialRef: "OMEGA_MODEL_API_KEY",
      packageId: OMEGA_MODEL_RESPONSE_PROVIDER_PACKAGE_ID,
      adapterFamily: OMEGA_MODEL_RESPONSE_PROVIDER_ADAPTER_FAMILY
    });
    expect(provider.toolResultMedia).toEqual(["image"]);
    const response = await collectModelStream(provider.stream!(requestFixture()));
    expect(response.content).toBe("hello world");
  });
});

type WireCall = { readonly url: string; readonly headers: Record<string, string>; readonly body: Record<string, any> };

function responsesFetch(calls: WireCall[], text = "ok"): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: { ...(init?.headers as Record<string, string> | undefined) },
      body: JSON.parse(String(init?.body)) as Record<string, any>
    });
    return Response.json({
      id: "resp_1",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
      usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 }
    });
  }) as typeof fetch;
}

describe("Omega response model provider under a hard spend budget (F-018)", () => {
  it("keeps the wrapped provider's budget declarations", () => {
    const provider = createOmegaResponseModelProvider({ id: "local-resp", model: "m", baseUrl: "http://fake.test/v1", fetch: responsesFetch([]) });
    expect(provider.honorsMaxOutputTokens).toBe(true);
    expect(typeof provider.hardBudget?.estimateInputTokens).toBe("function");
    expect(provider.billing).toBe("paid");
  });

  it("dispatches one capped call and records usage with a price-table entry keyed by provider.id", async () => {
    const calls: WireCall[] = [];
    const provider = createOmegaResponseModelProvider({ id: "local-resp", model: "m", baseUrl: "http://fake.test/v1", fetch: responsesFetch(calls) });
    const ledger = createSpendBudgetLedger({
      policy: {
        maxRunTokens: 100_000,
        priceTable: { [provider.id]: { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 } }
      }
    });

    const response = await createSpendBudgetedModelProvider(provider, ledger).generate(requestFixture());

    expect(response.content).toBe("ok");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body.max_output_tokens).toBe(1024);
    // The attempt was reserved and settled on the ledger. (Non-streaming Responses generate() does not
    // report usage, so the settlement is the conservative reservation; that is a separate defect.)
    expect(ledger.snapshot().totalTokens).toBeGreaterThan(0);
    expect(ledger.snapshot().usd).toBeGreaterThan(0);
    expect(ledger.reservedSnapshot().totalTokens).toBe(0);
  });
});

describe("Omega response model provider option forwarding (F-079)", () => {
  it("omits temperature when supportsTemperature is false and sends the per-request token", async () => {
    const calls: WireCall[] = [];
    let tokenCalls = 0;
    const provider = createOmegaResponseModelProvider({
      id: "forwarding-resp",
      model: "m",
      baseUrl: "http://fake.test/v1",
      fetch: responsesFetch(calls),
      supportsTemperature: false,
      token: () => {
        tokenCalls += 1;
        return "rotating-token";
      }
    });

    await provider.generate({ ...requestFixture(), temperature: 0.3 });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).not.toHaveProperty("temperature");
    expect(tokenCalls).toBe(1);
    expect(calls[0]?.headers.authorization).toBe("Bearer rotating-token");
  });

  it("declares honorsMaxOutputTokens: false when configured, and refuses a capped request before egress", async () => {
    const calls: WireCall[] = [];
    const provider = createOmegaResponseModelProvider({
      id: "uncapped-resp",
      model: "m",
      baseUrl: "http://fake.test/v1",
      fetch: responsesFetch(calls),
      honorsMaxOutputTokens: false
    });

    expect(provider.honorsMaxOutputTokens).toBe(false);
    await expect(provider.generate({ ...requestFixture(), maxOutputTokens: 64 })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it("routes generate() through the streaming transport when requireStream is set", async () => {
    const bodies: Record<string, any>[] = [];
    const sseFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, any>);
      const events = [
        { type: "response.output_text.delta", delta: "streamed" },
        { type: "response.completed", response: { id: "resp_s", output: [], usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } } }
      ];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" }
      });
    }) as typeof fetch;
    const provider = createOmegaResponseModelProvider({ id: "stream-only-resp", model: "m", baseUrl: "http://fake.test/v1", fetch: sseFetch, requireStream: true });

    const response = await provider.generate(requestFixture());

    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.stream).toBe(true);
    expect(response.content).toBe("streamed");
  });

  it("honours timeoutMs", async () => {
    const slowFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 200);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(init.signal?.reason ?? new Error("aborted"));
        });
      });
      return Response.json({ id: "resp_late", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "late" }] }] });
    }) as typeof fetch;
    const provider = createOmegaResponseModelProvider({ id: "timeout-resp", model: "m", baseUrl: "http://fake.test/v1", fetch: slowFetch, timeoutMs: 5 });

    await expect(provider.generate(requestFixture())).rejects.toThrow();
  });
});

function requestFixture(): ModelRequest {
  return {
    agent: {
      id: "agent",
      name: "Agent",
      model: "env-response",
      instructions: "Reply briefly."
    },
    messages: [{ role: "user", content: "hello" }],
    tools: [],
    modalities: ["text"]
  };
}

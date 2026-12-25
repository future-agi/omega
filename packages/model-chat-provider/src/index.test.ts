import {
  collectModelStream,
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  type ModelRequest
} from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  createOmegaChatModelProvider,
  createOmegaChatModelProviderFromEnv,
  OMEGA_MODEL_CHAT_PROVIDER_ADAPTER_FAMILY,
  OMEGA_MODEL_CHAT_PROVIDER_PACKAGE_ID,
  runOmegaChatModelProviderConformanceKit
} from "./index.js";

describe("Omega chat model provider", () => {
  it("runs package conformance through chat-style provider calls without leaking secrets", async () => {
    const requests: Array<{
      readonly url: string;
      readonly authorization: string | undefined;
      readonly body: Record<string, unknown>;
    }> = [];
    const secret = "fixture-chat-secret";
    const fetcher: typeof fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        readonly model: string;
        readonly messages: readonly { readonly content: string }[];
      };
      requests.push({
        url: String(input),
        authorization: (init?.headers as Record<string, string> | undefined)?.authorization,
        body: body as unknown as Record<string, unknown>
      });
      const last = body.messages.at(-1)?.content ?? "";
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: last.replace("Reply with exactly: ", "")
          }
        }]
      }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    };

    const result = await runOmegaChatModelProviderConformanceKit({
      id: "chat-fixture",
      baseUrl: "https://model.example/v1",
      model: "frontier-mini",
      apiKey: secret,
      credentialRef: "OMEGA_MODEL_API_KEY",
      fetch: fetcher,
      generatedAt: "2026-05-31T00:00:00.000Z",
      requireLive: true,
      live: true
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: "https://model.example/v1/chat/completions",
      authorization: `Bearer ${secret}`,
      body: {
        model: "frontier-mini"
      }
    });
    expect(result).toMatchObject({
      protocol: "omega-model-provider-conformance-kit/v0",
      providerId: "chat-fixture",
      status: "passed",
      ready: true,
      summary: {
        package: OMEGA_MODEL_CHAT_PROVIDER_PACKAGE_ID,
        adapterFamily: OMEGA_MODEL_CHAT_PROVIDER_ADAPTER_FAMILY,
        gates: 5,
        failedGates: 0,
        noSecretGate: "passed"
      },
      releaseEvidence: {
        kind: "model_provider_smoke",
        status: "passed",
        metadata: expect.objectContaining({
          providerId: "chat-fixture",
          providerKind: "chat-completions-compatible",
          providerModel: "frontier-mini",
          credentialRef: "OMEGA_MODEL_API_KEY",
          package: OMEGA_MODEL_CHAT_PROVIDER_PACKAGE_ID,
          adapterFamily: OMEGA_MODEL_CHAT_PROVIDER_ADAPTER_FAMILY
        })
      },
      proofReceipt: {
        protocol: "omega-evidence-proof/v0",
        surface: "model-provider-conformance",
        subject: expect.objectContaining({
          kind: "model_provider_smoke",
          id: "chat-fixture.smoke"
        })
      }
    });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("creates a provider from environment references and preserves streaming support", async () => {
    const fetcher: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { readonly stream?: boolean };
      if (body.stream === true) {
        return new Response(new ReadableStream({
          start(controller) {
            const encoder = new TextEncoder();
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'));
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":" world"}}]}\n\n'));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          }
        }), {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "hello world" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    };
    const provider = createOmegaChatModelProviderFromEnv({
      env: {
        OMEGA_MODEL_PROVIDER_ID: "env-chat",
        OMEGA_MODEL_BASE_URL: "https://model.example/v1",
        OMEGA_MODEL: "frontier-env",
        OMEGA_MODEL_API_KEY: "env-secret"
      },
      fetch: fetcher
    });

    expect(provider.descriptor).toMatchObject({
      id: "env-chat",
      providerModel: "frontier-env",
      credentialRef: "OMEGA_MODEL_API_KEY",
      packageId: OMEGA_MODEL_CHAT_PROVIDER_PACKAGE_ID,
      adapterFamily: OMEGA_MODEL_CHAT_PROVIDER_ADAPTER_FAMILY
    });
    const response = await collectModelStream(provider.stream!(requestFixture()));
    expect(response.content).toBe("hello world");
  });

  it("forwards an explicit tool-image bridge through the package adapter", async () => {
    let requestBody: { readonly messages: ReadonlyArray<Record<string, unknown>> } | undefined;
    const provider = createOmegaChatModelProvider({
      id: "vision-chat",
      baseUrl: "https://model.example/v1",
      model: "frontier-vision",
      toolResultImageBridge: "user-message",
      fetch: async (_input, init) => {
        requestBody = JSON.parse(String(init?.body));
        return Response.json({ choices: [{ message: { content: "visible" } }] });
      }
    });

    expect(provider.toolResultMedia).toEqual(["image"]);
    expect(provider.descriptor.toolResultMedia).toEqual(["image"]);
    await provider.generate({
      agent: {
        id: "agent",
        name: "Agent",
        model: "vision-chat",
        instructions: "Inspect the tool image."
      },
      messages: [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "capture-1", name: "capture", arguments: {} }]
        },
        {
          role: "tool",
          name: "capture",
          toolCallId: "capture-1",
          content: [
            { type: "text", text: "captured" },
            { type: "image", data: "PACKAGE_PIXELS", mimeType: "image/png" }
          ]
        }
      ],
      tools: [],
      modalities: ["text", "image"]
    });

    // A server that is not known gets a short assistant message in front of the user turn that holds the picture.
    expect(requestBody?.messages.map((message) => message.role)).toEqual(["assistant", "tool", "assistant", "user"]);
    expect(JSON.stringify(requestBody?.messages.at(-1))).toContain("PACKAGE_PIXELS");

    const textOnly = createOmegaChatModelProvider({
      id: "text-only-chat",
      baseUrl: "https://model.example/v1",
      model: "frontier-text",
      supports: ["text"],
      toolResultImageBridge: "user-message"
    });
    expect(textOnly.toolResultMedia).toBeUndefined();
    expect(textOnly.descriptor.toolResultMedia).toBeUndefined();
  });
});

type WireCall = { readonly url: string; readonly headers: Record<string, string>; readonly body: Record<string, any> };

function chatFetch(calls: WireCall[], content = "ok"): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: { ...(init?.headers as Record<string, string> | undefined) },
      body: JSON.parse(String(init?.body)) as Record<string, any>
    });
    return Response.json({
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
    });
  }) as typeof fetch;
}

describe("Omega chat model provider under a hard spend budget (F-018)", () => {
  it("keeps the wrapped provider's budget declarations", () => {
    const provider = createOmegaChatModelProvider({ id: "local-chat", model: "m", baseUrl: "http://fake.test/v1", fetch: chatFetch([]) });
    expect(provider.honorsMaxOutputTokens).toBe(true);
    expect(typeof provider.hardBudget?.estimateInputTokens).toBe("function");
    expect(provider.billing).toBe("paid");
  });

  it("dispatches one capped call and records usage with a price-table entry keyed by provider.id", async () => {
    const calls: WireCall[] = [];
    const provider = createOmegaChatModelProvider({ id: "local-chat", model: "m", baseUrl: "http://fake.test/v1", fetch: chatFetch(calls) });
    const ledger = createSpendBudgetLedger({
      policy: {
        maxRunTokens: 100_000,
        priceTable: { [provider.id]: { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 } }
      }
    });
    const budgeted = createSpendBudgetedModelProvider(provider, ledger);

    const response = await budgeted.generate(requestFixture());

    expect(response.content).toBe("ok");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body.max_tokens).toBe(1024);
    expect(ledger.snapshot()).toMatchObject({ inputTokens: 5, outputTokens: 3, totalTokens: 8 });
    expect(ledger.snapshot().usd).toBeGreaterThan(0);
  });
});

describe("Omega chat model provider option forwarding (F-079)", () => {
  it("sends reasoning_effort, extra_body and the per-request token the config type accepts", async () => {
    const calls: WireCall[] = [];
    let tokenCalls = 0;
    const provider = createOmegaChatModelProvider({
      id: "forwarding-chat",
      model: "m",
      baseUrl: "http://fake.test/v1",
      fetch: chatFetch(calls),
      reasoningEffort: "high",
      extraBody: { vendor_flag: true },
      token: () => {
        tokenCalls += 1;
        return "rotating-token";
      }
    });

    await provider.generate(requestFixture());

    expect(calls).toHaveLength(1);
    expect(calls[0]?.body.reasoning_effort).toBe("high");
    expect(calls[0]?.body.extra_body).toEqual({ vendor_flag: true });
    expect(tokenCalls).toBe(1);
    expect(calls[0]?.headers.authorization).toBe("Bearer rotating-token");
  });

  it("applies requestThinkingDisableExtraBody and thoughtSignatureFallback", async () => {
    const calls: WireCall[] = [];
    const provider = createOmegaChatModelProvider({
      id: "vertex-like-chat",
      model: "m",
      baseUrl: "http://fake.test/v1",
      fetch: chatFetch(calls),
      requestThinkingDisableExtraBody: { google: { thinking_config: { thinking_budget: 0 } } },
      thoughtSignatureFallback: true
    });

    await provider.generate({
      ...requestFixture(),
      reasoningEffort: "",
      tools: [{ name: "lookup", description: "Look up.", inputSchema: { type: "object", properties: {} } }],
      messages: [
        { role: "user", content: "look it up" },
        { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "lookup", arguments: {} }] },
        { role: "tool", toolCallId: "call_1", name: "lookup", content: "{}" }
      ]
    });

    expect(calls[0]?.body.extra_body).toEqual({ google: { thinking_config: { thinking_budget: 0 } } });
    const assistant = (calls[0]?.body.messages as Record<string, any>[]).find((message) => message.role === "assistant");
    expect(assistant?.tool_calls[0].extra_content).toEqual({ google: { thought_signature: "skip_thought_signature_validator" } });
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
      return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "late" }, finish_reason: "stop" }] });
    }) as typeof fetch;
    const provider = createOmegaChatModelProvider({ id: "timeout-chat", model: "m", baseUrl: "http://fake.test/v1", fetch: slowFetch, timeoutMs: 5 });

    await expect(provider.generate(requestFixture())).rejects.toThrow();
  });
});

function requestFixture(): ModelRequest {
  return {
    agent: {
      id: "agent",
      name: "Agent",
      model: "env-chat",
      instructions: "Reply briefly."
    },
    messages: [{ role: "user", content: "hello" }],
    tools: [],
    modalities: ["text"]
  };
}

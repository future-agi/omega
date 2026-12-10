import { ChatCompletionsCompatibleProvider, type ModelProvider } from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  createOmegaModelProviderAdapter,
  createOmegaModelProviderConformanceKitOptions,
  OMEGA_MODEL_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
  runOmegaModelProviderConformanceKit
} from "./index.js";

describe("model provider adapter kit", () => {
  it("projects unsupported tool media before arbitrary adapter generate and stream callbacks", async () => {
    const seen: unknown[] = [];
    const provider = createOmegaModelProviderAdapter({
      id: "text-only-adapter",
      supports: ["text", "image"],
      async generate({ request }) {
        seen.push(request);
        return { content: "safe" };
      },
      async *stream({ request }) {
        seen.push(request);
        yield { kind: "model.stream.completed", response: { content: "safe" } };
      }
    });
    const request = {
      agent: { id: "a", name: "A", instructions: "", model: provider.id },
      messages: [{
        role: "tool" as const,
        name: "view_image",
        toolCallId: "adapter-view",
        content: [
          { type: "text" as const, text: "{\"attached\":true}" },
          { type: "image" as const, url: "data:image/png;base64,ADAPTER_PIXEL_SECRET", mimeType: "image/png" }
        ]
      }],
      tools: [{
        name: "view_image",
        description: "View image.",
        inputSchema: { type: "object" },
        metadata: { annotations: { resultMedia: ["image"] } }
      }],
      modalities: ["text" as const, "image" as const]
    };

    await provider.generate(request);
    for await (const _event of provider.stream!(request)) { /* drain */ }

    expect(seen).toHaveLength(2);
    expect(JSON.stringify(seen)).not.toContain("ADAPTER_PIXEL_SECRET");
    for (const projected of seen as Array<typeof request>) {
      expect(projected.tools).toEqual([]);
      expect(projected.messages[0]).toMatchObject({
        toolCallId: "adapter-view",
        content: "{\"attached\":true}\n[image:image/png omitted: unsupported transport]"
      });
    }
  });

  it("runs provider package conformance with inferred package metadata and secret redaction", async () => {
    const provider = createOmegaModelProviderAdapter({
      id: "fixture-model-provider",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      providerKind: "chat-completions-compatible",
      providerModel: "frontier-fixture",
      credentialRef: "OMEGA_MODEL_API_KEY",
      packageId: "@omega/model-provider-fixture",
      adapterFamily: "chat-compatible",
      async generate({ request }) {
        const user = request.messages.find((message) => message.role === "user");
        return { content: String(user?.content ?? "").replace("Reply with exactly: ", "") };
      }
    });

    expect(provider.toolResultMedia).toEqual(["image"]);
    expect(provider.descriptor.toolResultMedia).toEqual(["image"]);

    const result = await runOmegaModelProviderConformanceKit({
      provider,
      live: true,
      requireLive: true,
      requiredModalities: ["text"],
      generatedAt: "2026-05-31T00:00:00.000Z",
      redactionSecrets: ["super-secret-provider-key"]
    });

    expect(result.protocol).toBe(OMEGA_MODEL_PROVIDER_CONFORMANCE_KIT_PROTOCOL);
    expect(result).toMatchObject({
      providerId: "fixture-model-provider",
      status: "passed",
      ready: true,
      summary: {
        providerKind: "chat-completions-compatible",
        providerModel: "frontier-fixture",
        package: "@omega/model-provider-fixture",
        adapterFamily: "chat-compatible",
        gates: 5,
        failedGates: 0,
        noSecretGate: "passed"
      },
      releaseEvidence: {
        kind: "model_provider_smoke",
        status: "passed",
        metadata: expect.objectContaining({
          providerId: "fixture-model-provider",
          providerKind: "chat-completions-compatible",
          providerModel: "frontier-fixture",
          credentialRef: "OMEGA_MODEL_API_KEY",
          package: "@omega/model-provider-fixture",
          adapterFamily: "chat-compatible",
          gates: 5,
          failedGates: 0
        })
      },
      proofReceipt: {
        protocol: "omega-evidence-proof/v0",
        surface: "model-provider-conformance",
        subject: expect.objectContaining({
          kind: "model_provider_smoke",
          id: "fixture-model-provider.smoke",
          metadata: expect.objectContaining({
            providerId: "fixture-model-provider",
            providerKind: "chat-completions-compatible",
            providerModel: "frontier-fixture"
          })
        })
      }
    });
    expect(JSON.stringify(result)).not.toContain("super-secret-provider-key");
  });

  it("creates core kit options without storing redaction secrets as evidence metadata", () => {
    const provider = createOmegaModelProviderAdapter({
      id: "option-model-provider",
      packageId: "@omega/model-provider-options",
      adapterFamily: "responses-compatible",
      async generate() {
        return { content: "ok" };
      }
    });

    const options = createOmegaModelProviderConformanceKitOptions({
      provider,
      redactionSecrets: ["secret-never-evidence"],
      metadata: { source: "unit-test" }
    });

    expect(options).toMatchObject({
      packageId: "@omega/model-provider-options",
      adapterFamily: "responses-compatible",
      forbiddenSubstrings: ["secret-never-evidence"],
      metadata: expect.objectContaining({
        source: "unit-test",
        conformanceKitSource: "@omega/model-provider-adapter",
        concreteProviderPackage: "@omega/model-provider-options",
        adapterFamily: "responses-compatible"
      })
    });
    expect(JSON.stringify(options.metadata)).not.toContain("secret-never-evidence");
  });
  // F-018: the spend-budget ledger fails closed on a provider that does not declare these fields, so an
  // adapter that drops them is refused before dispatch under every hard budget.
  it("forwards a wrapped provider's hard-budget and self-description declarations", () => {
    const inner = new ChatCompletionsCompatibleProvider({
      id: "wrapped-chat",
      model: "frontier-mini",
      baseUrl: "http://fake.test/v1",
      fetch: (async () => Response.json({ choices: [{ message: { content: "ok" } }] })) as typeof fetch
    });
    const limits: NonNullable<ModelProvider["limits"]> = { outputTokens: { value: 8192, source: "inferred" } };
    const route: NonNullable<ModelProvider["route"]> = { providerId: "fixture", endpointId: "chat", modelId: "frontier-mini" };
    const adapter = createOmegaModelProviderAdapter({
      id: inner.id,
      supports: inner.supports,
      ...(inner.honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens: inner.honorsMaxOutputTokens } : {}),
      ...(inner.hardBudget !== undefined ? { hardBudget: inner.hardBudget } : {}),
      ...(inner.billing !== undefined ? { billing: inner.billing } : {}),
      limits,
      route,
      generate: ({ request }) => inner.generate(request)
    });

    expect(inner.honorsMaxOutputTokens).toBe(true);
    expect(adapter.honorsMaxOutputTokens).toBe(true);
    expect(adapter.hardBudget).toBe(inner.hardBudget);
    expect(adapter.billing).toBe("paid");
    expect(adapter.limits).toBe(limits);
    expect(adapter.route).toBe(route);
  });

  it("declares nothing it was not given", () => {
    const adapter = createOmegaModelProviderAdapter({ id: "bare", async generate() { return { content: "ok" }; } });
    for (const key of ["honorsMaxOutputTokens", "hardBudget", "billing", "capabilities", "limits", "route"]) {
      expect(adapter).not.toHaveProperty(key);
    }
  });
});

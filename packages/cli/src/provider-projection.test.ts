import { describe, it, expect } from "vitest";
import { inspect } from "node:util";
import {
  MODEL_CAPABILITY_KEYS,
  builtinModelRegistry,
  modelCapabilitySetFrom,
  type ModelProvider
} from "@omega/core";
import { projectProviderWithoutCredentialState } from "./os-serve-provider.js";

/**
 * I8 — a capability set must survive every projection boundary.
 *
 * `withoutSerializableCredentialState` rebuilds a provider from a HAND-LISTED set of fields, which is
 * exactly the shape of defect that let `supportsTemperature` reach one Codex construction site and
 * not the other. A field added to `ModelProvider` and forgotten in that list is silently dropped on
 * the EE daemon path, and nothing would notice.
 *
 * This test constructs a provider with every projected field set to a DISTINGUISHABLE value and
 * asserts each one survives. It is the mechanism that turns "remember to update the list" into a
 * failing test.
 */
function distinguishableProvider(): ModelProvider {
  const capabilities = modelCapabilitySetFrom(
    Object.fromEntries(
      MODEL_CAPABILITY_KEYS.map((key, index) => [
        key,
        { value: index % 3 === 0 ? "yes" : index % 3 === 1 ? "no" : "unknown", source: "builtin", note: `note-${key}` }
      ])
    ),
    "builtin"
  );
  return {
    id: "probe-provider",
    supports: ["text", "image"],
    toolResultMedia: ["image"],
    honorsMaxOutputTokens: true,
    billing: "paid",
    hardBudget: { estimateInputTokens: () => 123 },
    capabilities,
    limits: {
      contextTokens: { value: 111_111, source: "builtin" },
      inputTokens: { value: 22_222, source: "builtin" },
      outputTokens: { value: 3_333, source: "builtin" }
    },
    route: { providerId: "openai", endpointId: "codex", modelId: "gpt-5.6-terra", accountId: "acct_x" },
    generate: async () => ({ content: "ok", toolCalls: [] }),
    stream: async function* () {
      yield { type: "text", text: "ok" } as never;
    }
  } as ModelProvider;
}

describe("I8 — the daemon projection drops nothing", () => {
  const original = distinguishableProvider();
  const projected = projectProviderWithoutCredentialState(original);

  it("preserves every capability key, value, source and note", () => {
    expect(projected.capabilities).toBeDefined();
    for (const key of MODEL_CAPABILITY_KEYS) {
      expect(projected.capabilities?.[key]).toEqual(original.capabilities?.[key]);
    }
  });

  it("preserves the limits, distinguishing input from context", () => {
    expect(projected.limits?.contextTokens?.value).toBe(111_111);
    expect(projected.limits?.inputTokens?.value).toBe(22_222);
    expect(projected.limits?.outputTokens?.value).toBe(3_333);
  });

  it("preserves the route identity, including the non-secret account id", () => {
    expect(projected.route).toEqual(original.route);
  });

  it("preserves the pre-existing fields it already forwarded", () => {
    expect(projected.id).toBe("probe-provider");
    expect(projected.supports).toEqual(["text", "image"]);
    expect(projected.toolResultMedia).toEqual(["image"]);
    expect(projected.honorsMaxOutputTokens).toBe(true);
    expect(projected.billing).toBe("paid");
    expect(projected.hardBudget).toBeDefined();
    expect(typeof projected.stream).toBe("function");
  });

  it("still strips credential-bearing internals", () => {
    // The projection exists to keep provider option state out of daemon serialization: whatever the
    // delegate held privately must not reappear as an own property of the projection.
    expect(Object.keys(projected).sort()).toEqual(
      [
        "billing",
        "capabilities",
        "generate",
        "hardBudget",
        "honorsMaxOutputTokens",
        "id",
        "limits",
        "route",
        "stream",
        "supports",
        "toolResultMedia"
      ].sort()
    );
    expect(inspect(projected, { depth: null })).not.toMatch(/apiKey|secret|Bearer /);
  });

  it("forwards a real registry-resolved capability set unchanged", () => {
    const routing = builtinModelRegistry().resolveRoute({
      ref: { providerId: "openai", endpointId: "codex", modelId: "gpt-5.6-terra" }
    });
    expect(routing.ok).toBe(true);
    if (!routing.ok) return;
    const real = projectProviderWithoutCredentialState({
      ...distinguishableProvider(),
      capabilities: routing.route.capabilities
    } as ModelProvider);
    expect(real.capabilities?.temperature.value).toBe("no");
    expect(real.capabilities?.nonStreaming.value).toBe("no");
  });
});

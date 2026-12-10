import { describe, expect, it } from "vitest";

import { ManagedAgentError } from "./errors.js";
import {
  createManagedEffectiveModelRouting,
  createManagedModelRoutingReceipt,
  type ManagedModelRoutingConfiguration
} from "./model-routing.js";

const routing: ManagedModelRoutingConfiguration = {
  backend: "openai",
  provider: "openai",
  model: "gpt-4.1-mini",
  providerId: "openai/gpt-4.1-mini",
  priceTable: {
    "openai/gpt-4.1-mini": { inputPerMillionUsd: 0.4, outputPerMillionUsd: 1.6 },
    "anthropic/claude-haiku": { inputPerMillionUsd: 1, outputPerMillionUsd: 5 },
    "bad/zero": { inputPerMillionUsd: 0, outputPerMillionUsd: 3 }
  }
};
const budget = { maxTokens: 10_000, maxCostUsd: 2, maxWallMs: 60_000 };

function build(over: Partial<Parameters<typeof createManagedEffectiveModelRouting>[0]> = {}) {
  return createManagedEffectiveModelRouting({
    routing,
    agentId: "agent-1",
    processId: "proc-1",
    deploymentVersion: 3,
    budget,
    actualProviderId: "openai/gpt-4.1-mini",
    honorsMaxOutputTokens: true,
    hasHardInputEstimator: true,
    ...over
  });
}

function routingCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ManagedAgentError);
    expect((error as ManagedAgentError).code).toBe("budget_exceeded");
    return (error as { details?: { routingCode?: string } }).details?.routingCode;
  }
  throw new Error("expected a routing refusal");
}

describe("managed model routing: the effective route is derived from enforced facts only", () => {
  it("records the route, the hard limits and only positive rates sorted by provider id", () => {
    const effective = build();
    expect(effective.providerId).toBe("openai/gpt-4.1-mini");
    expect(effective.hardLimits.maxTokens).toBe(10_000);
    expect(effective.hardLimits.maxCostUsd).toBe(2);
    expect(effective.hardLimits.perTask.maxWallMs).toBe(60_000);
    expect(effective.hardLimits.deadlineAbort.retriesAfterDeadline).toBe(false);
    expect(effective.hardLimits.hardInputEstimator.providerId).toBe("openai/gpt-4.1-mini");
    // zero-priced rate is dropped; the rest are in canonical (code point) order
    expect(effective.priceTable.rates.map((rate) => rate.providerId)).toEqual([
      "anthropic/claude-haiku",
      "openai/gpt-4.1-mini"
    ]);
  });

  it("hashes the rate table: a changed price changes the hash, key order does not", () => {
    const reordered = build({
      routing: {
        ...routing,
        priceTable: {
          "anthropic/claude-haiku": routing.priceTable["anthropic/claude-haiku"]!,
          "openai/gpt-4.1-mini": routing.priceTable["openai/gpt-4.1-mini"]!
        }
      }
    });
    expect(reordered.priceTable.sha256).toBe(build().priceTable.sha256);
    const repriced = build({
      routing: {
        ...routing,
        priceTable: { ...routing.priceTable, "openai/gpt-4.1-mini": { inputPerMillionUsd: 0.5, outputPerMillionUsd: 1.6 } }
      }
    });
    expect(repriced.priceTable.sha256).not.toBe(build().priceTable.sha256);
  });

  it.each([
    ["provider_mismatch", { actualProviderId: "other/provider" }],
    ["model_mismatch", { actualModelId: "gpt-4.1" }],
    ["output_cap_unsupported", { honorsMaxOutputTokens: undefined }],
    ["output_cap_unsupported", { honorsMaxOutputTokens: false }],
    ["hard_input_estimator_missing", { hasHardInputEstimator: false }],
    ["hard_limits_missing", { budget: { maxTokens: 10, maxCostUsd: 1 } }],
    ["hard_limits_missing", { budget: undefined }],
    ["hard_limits_missing", { budget: { ...budget, maxTokens: 1.5 } }],
    ["hard_limits_missing", { budget: { ...budget, maxCostUsd: Number.NaN } }],
    ["hard_limits_missing", { budget: { ...budget, maxWallMs: 2_147_483_648 } }],
    ["deployment_identity_invalid", { deploymentVersion: 0 }],
    ["deployment_identity_invalid", { processId: " padded " }],
    ["agent_identity_invalid", { agentId: "" }],
    ["agent_identity_invalid", { agentId: "a\u0000b" }]
  ] as const)("refuses with %s", (code, over) => {
    expect(routingCode(() => build(over as never))).toBe(code);
  });

  it("refuses a route whose provider has no positive price", () => {
    const noPrice = { ...routing, priceTable: { "openai/gpt-4.1-mini": { inputPerMillionUsd: 0, outputPerMillionUsd: 0 } } };
    expect(routingCode(() => build({ routing: noPrice }))).toBe("price_unknown");
  });

  it.each([
    ["canary backend", { backend: "canary" }],
    ["canary provider", { provider: "canary" }],
    ["canary model", { model: "canary" }],
    ["empty model", { model: "" }],
    ["oversized id", { providerId: "x".repeat(513) }],
    ["canary flag", { canary: true }]
  ])("refuses a %s identity", (_name, over) => {
    expect(routingCode(() => build({ routing: { ...routing, ...over } as never }))).toBe("routing_identity_invalid");
  });
});

describe("managed model routing receipt", () => {
  it("binds the task id and carries a sha256 over the whole body; tampering changes it", () => {
    const effective = build();
    const receipt = createManagedModelRoutingReceipt({ taskId: "task-9", effective });
    expect(receipt.taskId).toBe("task-9");
    expect(receipt.integrity.algorithm).toBe("sha256");
    expect(receipt.integrity.hash).toMatch(/^[0-9a-f]{64}$/u);
    const other = createManagedModelRoutingReceipt({ taskId: "task-10", effective });
    expect(other.integrity.hash).not.toBe(receipt.integrity.hash);
    const same = createManagedModelRoutingReceipt({ taskId: "task-9", effective: build() });
    expect(same.integrity.hash).toBe(receipt.integrity.hash);
  });

  it("refuses an invalid task identity", () => {
    expect(routingCode(() => createManagedModelRoutingReceipt({ taskId: "", effective: build() }))).toBe(
      "task_identity_invalid"
    );
  });
});

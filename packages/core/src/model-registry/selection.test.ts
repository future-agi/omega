import { describe, it, expect } from "vitest";
import {
  HOUSE_DEFAULT_POLICY,
  MODEL_ROLES,
  policyFromSelection,
  resolveSelection,
  selectionForRole,
  type ModelPolicy,
  type ModelSelection
} from "./selection.js";

const gpt: ModelSelection = { ref: { providerId: "openai", endpointId: "codex", modelId: "gpt-5.5" } };
const claude: ModelSelection = { ref: { providerId: "anthropic", modelId: "claude-sonnet-4-6" } };
const cheap: ModelSelection = { ref: { providerId: "groq", modelId: "openai/gpt-oss-20b" } };

describe("INVARIANT B — a selection carries an account id, never a secret", () => {
  it("serializes with no secret-bearing field", () => {
    const selection: ModelSelection = { ...gpt, accountId: "acct_openai_7f3a91c4" };
    const json = JSON.stringify(selection);
    expect(json).toContain("acct_openai_7f3a91c4");
    expect(json).not.toMatch(/"(apiKey|secret|token|refreshToken|accessToken)"\s*:/);
  });
});

describe("roles fall back to execution", () => {
  it("resolves every unset role to the execution selection", () => {
    const policy: ModelPolicy = { execution: gpt, cheap };
    for (const role of MODEL_ROLES) {
      expect(selectionForRole(policy, role)).toEqual(role === "cheap" ? cheap : gpt);
    }
  });
});

describe("the precedence ladder", () => {
  it("takes the highest layer that names a selection", () => {
    const outcome = resolveSelection({
      layers: [
        { id: "user", policy: policyFromSelection(claude) },
        { id: "conversation", policy: policyFromSelection(gpt) },
        { id: "house", policy: HOUSE_DEFAULT_POLICY }
      ]
    });
    expect(outcome.kind).toBe("resolved");
    if (outcome.kind !== "resolved") return;
    expect(outcome.layer).toBe("conversation");
    expect(outcome.selection).toEqual(gpt);
  });

  it("walks down to the house default when nothing else is set", () => {
    const outcome = resolveSelection({ layers: [{ id: "house", policy: HOUSE_DEFAULT_POLICY }] });
    expect(outcome.kind).toBe("resolved");
    if (outcome.kind !== "resolved") return;
    expect(outcome.layer).toBe("house");
    expect(outcome.selection.ref).toEqual({
      providerId: "google",
      endpointId: "vertex",
      modelId: "gemini-3.5-flash"
    });
  });

  it("reports `unset` rather than inventing a model", () => {
    expect(resolveSelection({ layers: [] }).kind).toBe("unset");
  });

  it("resolves a role at whichever layer names it first", () => {
    const outcome = resolveSelection({
      layers: [
        { id: "workspace", policy: { execution: claude, cheap } },
        { id: "house", policy: HOUSE_DEFAULT_POLICY }
      ],
      role: "cheap"
    });
    expect(outcome.kind).toBe("resolved");
    if (outcome.kind !== "resolved") return;
    expect(outcome.selection).toEqual(cheap);
  });
});

describe("org policy is a ceiling, not only a default", () => {
  it("blocks a higher-precedence personal choice, by name, and never substitutes silently", () => {
    const outcome = resolveSelection({
      layers: [{ id: "call", policy: policyFromSelection(gpt) }],
      orgPolicy: { name: "acme-approved-models", allowedProviders: ["google"] }
    });
    expect(outcome.kind).toBe("blocked_by_policy");
    if (outcome.kind !== "blocked_by_policy") return;
    expect(outcome.policyName).toBe("acme-approved-models");
    expect(outcome.reason).toContain("openai");
    // The blocked selection is returned so the UI can show what was asked for.
    expect(outcome.selection).toEqual(gpt);
  });

  it("blocks a denied model id even when its provider is allowed", () => {
    const outcome = resolveSelection({
      layers: [{ id: "call", policy: policyFromSelection(gpt) }],
      orgPolicy: { name: "p", allowedProviders: ["openai"], deniedModels: ["gpt-5.5"] }
    });
    expect(outcome.kind).toBe("blocked_by_policy");
  });

  it("allows what the policy permits", () => {
    const outcome = resolveSelection({
      layers: [{ id: "call", policy: policyFromSelection(gpt) }],
      orgPolicy: { name: "p", allowedProviders: ["openai"], allowedModels: ["gpt-5.5"] }
    });
    expect(outcome.kind).toBe("resolved");
  });
});

describe("capability overrides are narrowing by construction", () => {
  it("has no way to spell a widening override at the type level", () => {
    const selection: ModelSelection = {
      ...gpt,
      capabilityOverrides: { temperature: "no", structuredOutput: "no" }
    };
    // @ts-expect-error a widening override is unrepresentable
    const widening: ModelSelection = { ...gpt, capabilityOverrides: { temperature: "yes" } };
    expect(selection.capabilityOverrides?.temperature).toBe("no");
    expect(widening).toBeDefined();
  });
});

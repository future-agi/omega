import { describe, it, expect } from "vitest";
import {
  MODEL_CAPABILITY_KEYS,
  MODEL_HARD_GATE_CAPABILITIES,
  MODEL_REQUEST_SHAPING_CAPABILITIES,
  UNKNOWN_LIMIT_FLOOR,
  effectiveLimits,
  limitsAssumed,
  meetLimits,
  meetModelCapability,
  meetModelCapabilitySets,
  modelCapabilityRank,
  modelCapabilitySetFrom,
  resolveModelCapabilities,
  unknownModelCapabilitySet,
  type ModelCapability,
  type ModelCapabilityKey,
  type ModelCapabilityValue
} from "./capabilities.js";

const VALUES: readonly ModelCapabilityValue[] = ["no", "unknown", "yes"];

describe("capability key classification is exhaustive", () => {
  it("classifies every key exactly once as request-shaping or hard gate", () => {
    const union = [...MODEL_REQUEST_SHAPING_CAPABILITIES, ...MODEL_HARD_GATE_CAPABILITIES];
    expect(new Set(union).size).toBe(union.length);
    expect(new Set(union)).toEqual(new Set(MODEL_CAPABILITY_KEYS));
  });

  it("a total CapabilitySet has one entry per key — a missing key is not representable", () => {
    const set = unknownModelCapabilitySet();
    expect(Object.keys(set).sort()).toEqual([...MODEL_CAPABILITY_KEYS].sort());
  });
});

describe("meet — `no` is absorbing and nothing may widen", () => {
  it("matches the documented table", () => {
    const at = (value: ModelCapabilityValue): ModelCapability => ({ value, source: "catalog" });
    expect(meetModelCapability(at("no"), at("yes")).value).toBe("no");
    expect(meetModelCapability(at("no"), at("unknown")).value).toBe("no");
    expect(meetModelCapability(at("unknown"), at("yes")).value).toBe("unknown");
    expect(meetModelCapability(at("yes"), at("yes")).value).toBe("yes");
  });

  // I7 — a user or probe override may only ever NARROW.
  it("is the lattice minimum for every ordered pair (property)", () => {
    for (const a of VALUES) {
      for (const b of VALUES) {
        const met = meetModelCapability({ value: a, source: "user" }, { value: b, source: "catalog" });
        expect(modelCapabilityRank(met.value)).toBe(
          Math.min(modelCapabilityRank(a), modelCapabilityRank(b))
        );
      }
    }
  });

  it("refuses to let a user override widen a catalog `no`", () => {
    const resolved = resolveModelCapabilities([
      { temperature: { value: "no", source: "catalog", note: "temperature=false" } },
      { temperature: { value: "yes", source: "user" } }
    ]);
    expect(resolved.temperature.value).toBe("no");
    expect(resolved.temperature.source).toBe("catalog");
  });

  it("keeps the more specific provenance when two layers agree, so refusals can quote a reason", () => {
    const resolved = resolveModelCapabilities([
      { toolChoiceNone: { value: "no", source: "builtin", note: "builtin" } },
      { toolChoiceNone: { value: "no", source: "endpoint", note: "400s tool_choice:none" } }
    ]);
    expect(resolved.toolChoiceNone.source).toBe("endpoint");
    expect(resolved.toolChoiceNone.note).toBe("400s tool_choice:none");
  });
});

describe("silence is not an assertion", () => {
  it("a layer with no opinion cannot poison a layer that has one", () => {
    // The catalog says nothing about `streaming` (a transport fact). If silence meant `unknown`,
    // the transport's `yes` would be dragged down and every streaming call would fail closed.
    const resolved = resolveModelCapabilities([
      { temperature: { value: "no", source: "catalog" } },
      { streaming: { value: "yes", source: "transport" } }
    ]);
    expect(resolved.streaming.value).toBe("yes");
    expect(resolved.temperature.value).toBe("no");
  });

  it("a key nobody speaks about resolves `unknown`, never `yes`", () => {
    const resolved = resolveModelCapabilities([{ temperature: { value: "yes", source: "catalog" } }]);
    expect(resolved.audioInput.value).toBe("unknown");
    expect(resolved.videoInput.value).toBe("unknown");
  });
});

describe("sparse construction", () => {
  it("fills unmentioned keys with `unknown`", () => {
    const set = modelCapabilitySetFrom({ temperature: "yes" }, "catalog");
    expect(set.temperature.value).toBe("yes");
    expect(set.seed.value).toBe("unknown");
  });

  it("meets two total sets key by key", () => {
    const a = modelCapabilitySetFrom({ temperature: "yes", toolCalling: "yes" }, "catalog");
    const b = modelCapabilitySetFrom({ temperature: "no" }, "endpoint");
    const met = meetModelCapabilitySets(a, b);
    expect(met.temperature.value).toBe("no");
    // b says nothing about toolCalling, so its total set carries `unknown` and drags yes → unknown.
    expect(met.toolCalling.value).toBe("unknown");
  });
});

describe("limits — unknown is a conservative floor, never infinity", () => {
  it("substitutes the floor and flags the substitution", () => {
    const resolved = effectiveLimits({});
    expect(resolved.contextTokens).toBe(UNKNOWN_LIMIT_FLOOR.contextTokens);
    expect(resolved.outputTokens).toBe(UNKNOWN_LIMIT_FLOOR.outputTokens);
    expect(resolved.assumed).toBe(true);
  });

  it("keeps inputTokens distinct from contextTokens", () => {
    const limits = {
      contextTokens: { value: 1_050_000, source: "builtin" as const },
      inputTokens: { value: 922_000, source: "builtin" as const },
      outputTokens: { value: 128_000, source: "builtin" as const }
    };
    const resolved = effectiveLimits(limits);
    expect(resolved.contextTokens).toBe(1_050_000);
    expect(resolved.inputTokens).toBe(922_000);
    expect(resolved.assumed).toBe(false);
    expect(limitsAssumed(limits)).toBe(false);
  });

  it("falls back to the context window for a missing input cap rather than to the floor", () => {
    const resolved = effectiveLimits({ contextTokens: { value: 1_048_576, source: "builtin" } });
    expect(resolved.inputTokens).toBe(1_048_576);
  });

  it("takes the narrower of two limits", () => {
    const met = meetLimits(
      { contextTokens: { value: 200_000, source: "catalog" } },
      { contextTokens: { value: 128_000, source: "endpoint" } }
    );
    expect(met.contextTokens?.value).toBe(128_000);
  });
});

describe("every key is reachable by name", () => {
  it("has no duplicate keys", () => {
    const keys: ModelCapabilityKey[] = [...MODEL_CAPABILITY_KEYS];
    expect(new Set(keys).size).toBe(keys.length);
  });
});

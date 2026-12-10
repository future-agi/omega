import { describe, expect, it } from "vitest";
import {
  filterModelVendors,
  groupModelVendors,
  modelRecommendationRank,
  modelVendorTier,
  recommendedModelVendor,
  type PickerVendor
} from "./onboarding-model-picker.js";

interface V extends PickerVendor { readonly label: string; }
const v = (vendor: string, configured = false, label = vendor): V => ({ vendor, configured, label });

describe("modelVendorTier / modelRecommendationRank", () => {
  it("classifies native / compatible / local and ranks them low→high", () => {
    expect(modelVendorTier("anthropic")).toBe("native");
    expect(modelVendorTier("openai")).toBe("native");
    expect(modelVendorTier("groq")).toBe("compatible");
    expect(modelVendorTier("mistral")).toBe("compatible");
    expect(modelVendorTier("ollama")).toBe("local");
    expect(modelVendorTier("lmstudio")).toBe("local");
    expect(modelVendorTier("some-custom")).toBe("compatible");
    expect(modelRecommendationRank("anthropic")).toBe(0);
    expect(modelRecommendationRank("groq")).toBe(1);
    expect(modelRecommendationRank("ollama")).toBe(2);
  });
});

describe("groupModelVendors", () => {
  it("groups by tier (native → compatible → local), configured-first within each, omitting empty tiers", () => {
    const groups = groupModelVendors([
      v("groq", false), v("anthropic", false), v("ollama", true), v("openai", true), v("mistral", true)
    ]);
    expect(groups.map((g) => g.tier)).toEqual(["native", "compatible", "local"]);
    // native: openai (configured) before anthropic (unconfigured)
    expect(groups[0]!.vendors.map((x) => x.vendor)).toEqual(["openai", "anthropic"]);
    // compatible: mistral (configured) before groq (unconfigured)
    expect(groups[1]!.vendors.map((x) => x.vendor)).toEqual(["mistral", "groq"]);
    expect(groups[2]!.vendors.map((x) => x.vendor)).toEqual(["ollama"]);
  });

  it("omits a tier with no vendors", () => {
    const groups = groupModelVendors([v("anthropic", true), v("openai", false)]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.tier).toBe("native");
  });
});

describe("recommendedModelVendor", () => {
  it("returns the best CONFIGURED vendor (native > compatible > local), else undefined", () => {
    expect(recommendedModelVendor([v("groq", true), v("anthropic", true), v("ollama", true)])?.vendor).toBe("anthropic");
    expect(recommendedModelVendor([v("ollama", true), v("mistral", true)])?.vendor).toBe("mistral");
    expect(recommendedModelVendor([v("anthropic", false), v("groq", false)])).toBeUndefined();
    // BUG-010: real running Ollama beats dummy echo; echo alone is never recommended as a configured model.
    expect(modelRecommendationRank("ollama")).toBeLessThan(modelRecommendationRank("echo"));
    expect(recommendedModelVendor([v("echo", true), v("ollama", true)])?.vendor).toBe("ollama");
    expect(recommendedModelVendor([v("echo", true)])).toBeUndefined();
  });
});

describe("filterModelVendors (/-search)", () => {
  const list = [v("anthropic", true, "Anthropic (Claude)"), v("openai", true, "OpenAI"), v("mistral", false, "Mistral")];
  it("matches on vendor id or label, all tokens, case-insensitive; empty query returns all", () => {
    expect(filterModelVendors(list, "").map((x) => x.vendor)).toEqual(["anthropic", "openai", "mistral"]);
    expect(filterModelVendors(list, "claude").map((x) => x.vendor)).toEqual(["anthropic"]);
    expect(filterModelVendors(list, "OPEN").map((x) => x.vendor)).toEqual(["openai"]);
    expect(filterModelVendors(list, "mis tral").map((x) => x.vendor)).toEqual(["mistral"]);
    expect(filterModelVendors(list, "nomatch")).toHaveLength(0);
  });
});

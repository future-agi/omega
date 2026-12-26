import { describe, expect, it, vi } from "vitest";
import {
  completeTuiOnboardingSelection,
  modelRecommendationRank,
} from "./onboarding-completion.js";
import type { TuiModelOption } from "./types.js";

const opt = (vendor: string, configured: boolean): TuiModelOption =>
  ({ vendor, label: vendor, defaultModel: "m", configured, via: configured ? "env" : "none" });

const options: readonly TuiModelOption[] = [
  { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-sonnet-4-6", configured: false, via: "none" },
  { vendor: "openai", label: "OpenAI", defaultModel: "gpt-4o", configured: true, via: "env" },
];

describe("TUI onboarding completion", () => {
  it("modelRecommendationRank orders native < compatible < local, unknown = compatible", () => {
    expect(modelRecommendationRank("anthropic")).toBe(0); // native
    expect(modelRecommendationRank("openai")).toBe(0);    // native
    expect(modelRecommendationRank("groq")).toBe(1);      // openai-compatible cloud
    expect(modelRecommendationRank("mistral")).toBe(1);
    expect(modelRecommendationRank("ollama")).toBe(2);    // keyless local
    expect(modelRecommendationRank("lmstudio")).toBe(2);
    expect(modelRecommendationRank("some-custom-provider")).toBe(1); // unknown → compatible
  });

  it("uses the durable onboarding completion controller action when available", async () => {
    const completeOnboarding = vi.fn(() => ({
      ok: true as const,
      backend: "openai",
      model: "gpt-4o",
      completedAt: "2026-06-29T00:00:00.000Z",
    }));

    await expect(completeTuiOnboardingSelection({ completeOnboarding }, "openai")).resolves.toEqual({
      ok: true,
      persisted: true,
      vendor: "openai",
      model: "gpt-4o",
      completedAt: "2026-06-29T00:00:00.000Z",
    });
    expect(completeOnboarding).toHaveBeenCalledWith("openai");
  });

  it("supports async durable onboarding completion", async () => {
    const completeOnboarding = vi.fn(async () => ({
      ok: true as const,
      backend: "openai",
      model: "gpt-4o",
      completedAt: "2026-06-29T00:00:00.000Z",
      providerId: "gpt-4o",
      liveRebound: true,
    }));

    await expect(completeTuiOnboardingSelection({ completeOnboarding }, "openai")).resolves.toEqual({
      ok: true,
      persisted: true,
      vendor: "openai",
      model: "gpt-4o",
      completedAt: "2026-06-29T00:00:00.000Z",
      providerId: "gpt-4o",
      liveRebound: true,
    });
    expect(completeOnboarding).toHaveBeenCalledWith("openai");
  });

  it("falls back to selectModel for controllers without durable completion", async () => {
    const selectModel = vi.fn();

    await expect(completeTuiOnboardingSelection({ selectModel }, "anthropic")).resolves.toEqual({
      ok: true,
      persisted: false,
      vendor: "anthropic",
    });
    expect(selectModel).toHaveBeenCalledWith("anthropic");
  });

  it("propagates durable completion refusal without falling back to selectModel", async () => {
    const completeOnboarding = vi.fn(() => ({
      ok: false as const,
      reason: "OpenAI is not configured; log in before completing onboarding.",
    }));
    const selectModel = vi.fn();

    await expect(completeTuiOnboardingSelection({ completeOnboarding, selectModel }, "openai")).resolves.toEqual({
      ok: false,
      reason: "OpenAI is not configured; log in before completing onboarding.",
    });
    expect(selectModel).not.toHaveBeenCalled();
  });

  it("completes setup with the model that the person chose", async () => {
    const completeOnboarding = vi.fn((backend: string, model = "the default") => ({
      ok: true as const,
      backend,
      model,
      completedAt: "2026-06-29T00:00:00.000Z",
    }));

    await expect(completeTuiOnboardingSelection({ completeOnboarding }, "anthropic", "claude-opus-5-6")).resolves.toMatchObject({
      ok: true,
      persisted: true,
      vendor: "anthropic",
      model: "claude-opus-5-6",
    });
  });
});

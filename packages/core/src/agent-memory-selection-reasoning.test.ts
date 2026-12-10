import { expect, it, vi } from "vitest";
import { memorySelectionMinimumReasoning, memorySelectionProviderDeclaration, withMemorySelectionReasoning } from "./agent-memory-selection-reasoning.js";
import { modelCapabilitySetFrom } from "./model-registry/capabilities.js";
import type { ModelProvider, ModelRequest } from "./types.js";

it.each(["route", "providerId", "modelId", "capabilities", "reasoningEffort", "value"] as const)(
  "only own data can establish a floor: %s accessor", (key) => {
    const capabilities = modelCapabilitySetFrom({ reasoningEffort: "yes" }, "builtin");
    const claim = { ...capabilities.reasoningEffort };
    const route = { providerId: "openrouter", endpointId: "api", modelId: "fixture" };
    const provider: ModelProvider = { id: "fixture", supports: ["text"], route,
      capabilities: { ...capabilities, reasoningEffort: claim }, generate: async () => ({ content: "" }) };
    const holder = key === "value" ? claim : key === "reasoningEffort" ? provider.capabilities!
      : key === "modelId" || key === "providerId" ? route : provider;
    const get = vi.fn(() => { throw new Error("accessor evaluated"); });
    Object.defineProperty(holder, key, { get });
    expect(memorySelectionMinimumReasoning(provider)).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
  }
);

it("restores the selector's original thinkingBudget without evaluating the hook's replacement", () => {
  const original: ModelRequest = { agent: { id: "a", model: "m", name: "A", instructions: "" },
    messages: [], tools: [], modalities: ["text"], thinkingBudget: 0 };
  const get = vi.fn(() => 999);
  const edited = Object.defineProperty({ ...original }, "thinkingBudget", { get });
  expect(withMemorySelectionReasoning(edited, undefined, original).thinkingBudget).toBe(0);
  expect(get).not.toHaveBeenCalled();
});

it.each([true, false])("SFAST-ROUTE-GETTER-DOUBLE-READ: a getter-backed route is read exactly once (honor %s)", (honor) => {
  const route = Object.freeze({ providerId: "anthropic", endpointId: "api", modelId: "claude-sonnet-4-6" });
  const get = vi.fn(() => route);
  const provider = Object.defineProperty({ id: "fixture", supports: ["text"], generate: async () => ({ content: "" }) },
    "route", { get, enumerable: true }) as ModelProvider;
  const declaration = memorySelectionProviderDeclaration(provider, honor);
  expect(declaration.route).toBe(route);
  expect(get).toHaveBeenCalledTimes(1);
  expect(Object.getOwnPropertySymbols(declaration)).toEqual([]); // a getter route is never selector evidence
});

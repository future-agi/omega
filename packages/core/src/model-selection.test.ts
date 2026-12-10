import { describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import type { ConfiguredModel, ModelUnavailableReason } from "./model-selection.js";

type SelectionApi = typeof import("./model-selection.js");

// Namespace access keeps the frozen base collectable: missing exports fail assertions,
// rather than making every case disappear behind a missing-module/import error.
function selectionApi(): SelectionApi {
  const api = core as unknown as Partial<SelectionApi>;
  expect(api.configuredModels).toBeTypeOf("function");
  expect(api.validateModelSelection).toBeTypeOf("function");
  expect(api.OmegaModelSelectionError).toBeTypeOf("function");
  return api as SelectionApi;
}

function provider(id: string): core.ModelProvider {
  return { id, supports: ["text"], generate: vi.fn(async () => ({ content: "unused" })) };
}

function configured(id: string, available = true, reason?: ModelUnavailableReason): ConfiguredModel {
  return { id, provider: "vendor", displayName: id, available, ...(reason === undefined ? {} : { reason }) };
}

function selectionError(api: SelectionApi, model: string, models: readonly ConfiguredModel[]) {
  let thrown: unknown;
  try {
    api.validateModelSelection(model, models);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(api.OmegaModelSelectionError);
  return thrown as InstanceType<SelectionApi["OmegaModelSelectionError"]>;
}

describe("configured model selection", () => {
  it("lists registered provider ids in insertion order without moving replacements", () => {
    const registry = new core.ProviderRegistry();
    expect(registry.list).toBeTypeOf("function");
    expect(registry.list()).toEqual([]);
    registry.register(provider("vendor:zeta")).register(provider("local/alpha"));
    registry.register(provider("vendor:zeta"));
    expect(registry.list()).toEqual(["vendor:zeta", "local/alpha"]);
  });

  it("returns a detached provider-id snapshot", () => {
    const registry = new core.ProviderRegistry().register(provider("vendor:one"));
    expect(registry.list).toBeTypeOf("function");
    const ids = registry.list();
    (ids as string[]).push("not-registered");
    expect(registry.has("not-registered")).toBe(false);
    expect(registry.list()).toEqual(["vendor:one"]);
    registry.register(provider("vendor:two"));
    expect(ids).not.toContain("vendor:two");
  });

  it("enumerates only the two registered models without invoking providers", () => {
    const api = selectionApi();
    const first = provider("vendor:fast");
    const second = provider("local/small");
    const registry = new core.ProviderRegistry().register(first).register(second);
    expect(api.configuredModels(registry)).toEqual([
      { id: "vendor:fast", provider: "vendor", displayName: "vendor:fast", available: true },
      { id: "local/small", provider: "local", displayName: "local/small", available: true }
    ]);
    expect(first.generate).not.toHaveBeenCalled();
    expect(second.generate).not.toHaveBeenCalled();
  });

  it("does not populate an empty registry from prices or catalogue defaults", () => {
    const api = selectionApi();
    expect(api.configuredModels(new core.ProviderRegistry())).toEqual([]);
  });

  it("uses the id for bare providers and the prefix before the first separator", () => {
    const api = selectionApi();
    const registry = new core.ProviderRegistry()
      .register(provider("echo"))
      .register(provider("relay:vendor/small"))
      .register(provider("relay/vendor:small"));
    expect(api.configuredModels(registry)).toEqual([
      { id: "echo", provider: "echo", displayName: "echo", available: true },
      { id: "relay:vendor/small", provider: "relay", displayName: "relay:vendor/small", available: true },
      { id: "relay/vendor:small", provider: "relay", displayName: "relay/vendor:small", available: true }
    ]);
  });

  it("returns the exact matching configured entry without changing its id", () => {
    const api = selectionApi();
    const selected = Object.freeze(configured("vendor:chosen"));
    const models = Object.freeze([configured("vendor:first"), selected]);
    expect(api.validateModelSelection("vendor:chosen", models)).toBe(selected);
    expect(selected.id).toBe("vendor:chosen");
  });

  it("rejects unknown ids with a typed model_unknown error and at most five suggested ids", () => {
    const api = selectionApi();
    const models = ["model-a", "model-b", "model-c", "model-d", "model-e", "model-f"].map((id) => configured(id));
    const error = selectionError(api, "missing-model", models);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ name: "OmegaModelSelectionError", code: "model_unknown", model: "missing-model" });
    expect(error.reason).toBeUndefined();
    for (const model of models.slice(0, 5)) expect(error.hint).toContain(model.id);
    expect(error.hint).not.toContain("model-f");
  });

  it.each<ModelUnavailableReason>(["no_credentials", "not_in_catalogue", "provider_unavailable"])(
    "preserves the unavailable reason %s in a typed model_unavailable error",
    (reason) => {
      const api = selectionApi();
      const error = selectionError(api, "vendor:blocked", [configured("vendor:blocked", false, reason)]);
      expect(error).toMatchObject({ code: "model_unavailable", model: "vendor:blocked", reason });
      expect(error.hint.length).toBeGreaterThan(0);
    }
  );

  it("does not invent an unavailable reason when none was supplied", () => {
    const api = selectionApi();
    const error = selectionError(api, "vendor:blocked", [configured("vendor:blocked", false)]);
    expect(error.code).toBe("model_unavailable");
    expect(error.reason).toBeUndefined();
  });

  it("never falls back for an alias, prefix, case change, whitespace, or unknown id", () => {
    const api = selectionApi();
    const models = [configured("vendor:chosen"), configured("vendor:other")];
    for (const id of ["chosen", "vendor", "Vendor:chosen", " vendor:chosen ", "missing"]) {
      expect(selectionError(api, id, models)).toMatchObject({ code: "model_unknown", model: id });
    }
  });

  it("never substitutes an available model for an unavailable exact match", () => {
    const api = selectionApi();
    const models = [configured("vendor:other"), configured("vendor:blocked", false, "no_credentials")];
    expect(selectionError(api, "vendor:blocked", models)).toMatchObject({
      code: "model_unavailable", model: "vendor:blocked", reason: "no_credentials"
    });
  });

  it("names the requested model in both unknown and unavailable error messages", () => {
    const api = selectionApi();
    expect(selectionError(api, "vendor:missing", []).message).toContain("vendor:missing");
    expect(selectionError(api, "vendor:blocked", [configured("vendor:blocked", false)]).message).toContain("vendor:blocked");
  });

  it("rejects selection from an empty list with an actionable empty-configuration hint", () => {
    const api = selectionApi();
    const error = selectionError(api, "vendor:missing", []);
    expect(error.code).toBe("model_unknown");
    expect(error.hint).toMatch(/no.*configured|none configured/i);
    expect(error.hint).toMatch(/register|configure/i);
  });
});

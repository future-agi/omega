import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { registerNativeProtocolRoute } from "../native-protocol-registry.js";
import { createOllamaProviderFromModelSpec, createVertexProviderFromModelSpec } from "../model-spec-routes.js";

// Only these two native routes are hand routes; the others (cohere, watsonx, sap-ai-core) stay unregistered here.
registerNativeProtocolRoute("ollama", createOllamaProviderFromModelSpec);
registerNativeProtocolRoute("vertex", createVertexProviderFromModelSpec);

/**
 * `isHandRoutedModelVendor` is the one statement of which `vendor:` prefixes `createProviderFromModel`
 * routes by hand, before the models.dev catalog. The docs' provider matrix and the snapshot generator
 * read it (through `modelsDevPrefixRoutes`), so it must agree with `createProviderFromModel` itself.
 *
 * Here the catalog lookup is switched off: every prefix `createProviderFromModel` still builds is one
 * it routes by hand. A new hand-written branch that the predicate does not know about fails this test.
 */
vi.mock("./models-dev-routes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./models-dev-routes.js")>()),
  findModelsDevProvider: () => undefined
}));

vi.mock("./registry-vendor-routes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./registry-vendor-routes.js")>()),
  registryVendorRoute: () => undefined
}));

const { createProviderFromModel, isHandRoutedModelVendor, modelsDevPrefixRoutes } = await import("../models.js");
const { MODELS_DEV_PROVIDERS } = await import("./models-dev-providers.js");

/** A service-account file with a fake key, so `vertex:` builds without credentials of anyone's. */
const vertexCredentials = join(mkdtempSync(join(tmpdir(), "omega-hand-routes-")), "sa.json");
writeFileSync(vertexCredentials, JSON.stringify({ client_email: "probe@example.iam.gserviceaccount.com", private_key: "not-a-key", project_id: "probe-project" }));

function buildsWithoutCatalog(vendor: string): boolean {
  try {
    // `azure:` also needs its resource endpoint, and `vertex:` its service-account file, before it builds.
    createProviderFromModel(`${vendor}:probe-model`, { env: { AZURE_OPENAI_ENDPOINT: "https://probe.openai.azure.com", OMEGA_VERTEX_CREDS: vertexCredentials } });
    return true;
  } catch (error) {
    expect(String(error)).toContain(`Unknown model vendor '${vendor}'`);
    return false;
  }
}

describe("hand-written routes", () => {
  const candidates = [...new Set([...MODELS_DEV_PROVIDERS.map((provider) => provider.id), "claude", "gemini", "grok", "bedrock", "echo", "vertex", "ollama", "constructor", "__proto__"])];

  it.each(candidates)("%s: isHandRoutedModelVendor agrees with createProviderFromModel", (vendor) => {
    expect(isHandRoutedModelVendor(vendor)).toBe(buildsWithoutCatalog(vendor));
  });

  it("are the twelve vendors and three aliases createProviderFromModel routes by hand", () => {
    expect(candidates.filter((vendor) => isHandRoutedModelVendor(vendor)).sort()).toEqual(
      ["anthropic", "azure", "bedrock", "claude", "deepseek", "gemini", "google", "grok", "groq", "mistral", "ollama", "openai", "openrouter", "vertex", "xai"]
    );
    expect(isHandRoutedModelVendor("OpenAI")).toBe(true);
    expect(isHandRoutedModelVendor("constructor")).toBe(false);
  });

  it("an Object.prototype name is not a route (constructor: used to build a provider with no base URL)", () => {
    expect(() => createProviderFromModel("constructor:x", { env: {} })).toThrow("Unknown model vendor 'constructor'");
    expect(() => createProviderFromModel("__proto__:x", { env: {} })).toThrow("Unknown model vendor '__proto__'");
  });

  it("modelsDevPrefixRoutes marks exactly those ids as Omega's own", () => {
    const own = modelsDevPrefixRoutes().filter((entry) => entry.route === "omega").map((entry) => entry.id);
    expect(own).toEqual(MODELS_DEV_PROVIDERS.map((provider) => provider.id).filter((id) => isHandRoutedModelVendor(id)));
  });
});

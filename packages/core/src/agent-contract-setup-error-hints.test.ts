import { describe, expect, it } from "vitest";
import { assertAgentContractReady, createAgentContract } from "./agent-contract.js";
import { isHandRoutedModelVendor, ProviderRegistry } from "./models.js";
import { scriptedModel } from "./testing/scripted-model.js";

const providerHint = "Register a provider matching the agent's model id: providers: [model] for createOmega/runAgent, " +
  "or registry.register(model) on a ProviderRegistry for createAgentContract/OmegaRuntime. " +
  "runAgent's providerFromModel is consulted only for vendor:model ids when no providers are given.";

describe("missing-provider contract repair hint", () => {
  it.each(["scripted-ui", "mistake-fixtur"])("keeps %s blocked with the same issue and Error class", (id) => {
    const model = scriptedModel({ id: "registered-model", turns: ["Must not run."] });
    const contract = createAgentContract({ id: "helper", name: "Helper", instructions: "Answer.", model: id }, {
      providers: new ProviderRegistry().register(model)
    });
    const errors = contract.issues.filter((issue) => issue.severity === "error");
    expect(contract.status).toBe("blocked");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: "model.missing_provider", path: "$.model", severity: "error" });
    expect(model.calls).toBe(0);
    let failure: unknown;
    try {
      assertAgentContractReady(contract);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).constructor).toBe(Error);
    expect((failure as Error).message).toBe(`Agent contract blocked:\n$.model: ${errors[0]!.message}`);
    // RC1 and the continuation base reach this assertion but omit the registry-specific repair.
    expect(errors[0]!.message).toBe(`No provider is registered for model '${id}'. ${providerHint}`);
  });

  it("resolves a direct contract after registry.register(model) repairs the missing provider", () => {
    const model = scriptedModel({ id: "scripted-ui", turns: ["Must not run."] });
    const spec = { id: "helper", name: "Helper", instructions: "Answer.", model: model.id };
    const registry = new ProviderRegistry();
    const blocked = createAgentContract(spec, { providers: registry });
    expect(blocked.status).toBe("blocked");
    expect(blocked.model).toMatchObject({ id: model.id, status: "missing" });
    expect(blocked.issues.map((issue) => issue.code)).toContain("model.missing_provider");

    registry.register(model);
    const repaired = createAgentContract(spec, { providers: registry });
    expect(repaired.status).not.toBe("blocked");
    expect(repaired.model).toMatchObject({ id: model.id, status: "resolved" });
    expect(repaired.issues.map((issue) => issue.code)).not.toContain("model.missing_provider");
    expect(repaired.issues.filter((issue) => issue.severity === "error")).toEqual([]);
    expect(() => assertAgentContractReady(repaired)).not.toThrow();
    expect(model.calls).toBe(0);
  });

  it("shows the line that builds the provider of a known vendor's model, and nothing more for any other id", () => {
    const messageFor = (model: string) => createAgentContract({ id: "helper", name: "Helper", instructions: "Answer.", model }, { providers: new ProviderRegistry() })
      .issues.find((issue) => issue.code === "model.missing_provider")!.message;
    for (const vendor of ["openai", "anthropic", "azure", "google", "gemini", "groq", "openrouter", "xai", "grok", "deepseek", "mistral", "bedrock", "ollama", "vertex"]) {
      expect(isHandRoutedModelVendor(vendor), vendor).toBe(true);
      expect(messageFor(`${vendor}:some-model`)).toContain(`for createOmega/runAgent (for this id: providers: [createProviderFromModel("${vendor}:some-model")]), or registry.register(model)`);
    }
    for (const other of ["qwen2.5:7b-instruct", "local-llama", "openai:", ":x"]) expect(messageFor(other)).toBe(`No provider is registered for model '${other}'. ${providerHint}`);
  });
});

import { describe, expect, it } from "vitest";
import {
  agent,
  configuredModels,
  createOmega,
  OmegaRuntime,
  ProviderRegistry,
  resolveSubagentModel,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "./index.js";

class HopProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  calls = 0;
  constructor(readonly id: string, private readonly handsOff = false) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    if (this.handsOff && request.agent.id === "triage") {
      return { content: "", toolCalls: [{ id: "hop", name: "omega_handoff", arguments: { agent: "worker", reason: "route" } }] };
    }
    return { content: `from:${this.id}` };
  }
}

function handoffApp() {
  const entry = new HopProvider("subagent-entry", true), target = new HopProvider("subagent-target");
  const app = createOmega({
    providers: [entry, target], autoTracing: false, agents: [
      agent({ id: "triage", name: "Triage", model: entry.id, instructions: "route", handoffs: ["worker"], tools: [], memory: false }),
      agent({ id: "worker", name: "Worker", model: target.id, instructions: "work", tools: [], memory: false })
    ]
  });
  return { app, entry, target };
}

describe("subagent model across handoffs", () => {
  it("an allowed-list without an id is checked once on the entry run, and a handoff target on another model runs", async () => {
    const { app, entry, target } = handoffApp();
    const output = await app.run("triage", "hi", { subagentModelPolicy: { mode: "allowed-list", modelIds: ["subagent-entry"] } });
    expect(output.content).toBe("from:subagent-target");
    expect([entry.calls, target.calls]).toEqual([1, 1]);
  });

  it("inherit pins the entry run's model for the subagents of every hop", async () => {
    const { app } = handoffApp();
    const output = await app.run("triage", "hi", { subagentModelPolicy: { mode: "inherit" } });
    expect(output.subagentModel).toEqual({ policy: "fixed", requested: "subagent-entry", effective: "subagent-entry" });
  });
});

describe("subagent model ids follow the per-run model's rules", () => {
  it.each(["subagent model spaced", "m".repeat(201)])("accepts a registered id %j as subagentModelId, as the per-run model does", async (id) => {
    const provider = new HopProvider(id);
    const providers = new ProviderRegistry().register(provider);
    expect(resolveSubagentModel({ modelId: id, parentModel: id, configured: configuredModels(providers) }))
      .toEqual({ policy: "fixed", requested: id, effective: id });
    const runtime = new OmegaRuntime({ providers });
    const spec = { id: "spaced", name: "Spaced", instructions: "Answer.", model: id, sandbox: { mode: "none" as const } };
    await expect(runtime.run(spec, { input: "hi" }, { model: id })).resolves.toMatchObject({ content: `from:${id}` });
    await expect(runtime.run(spec, { input: "hi" }, { subagentModelId: id })).resolves.toMatchObject({ subagentModel: { effective: id } });
  });

  it("an unregistered id with whitespace is refused as model_unknown, as the per-run model refuses it", () => {
    const providers = new ProviderRegistry().register(new HopProvider("subagent-known"));
    expect(() => resolveSubagentModel({ modelId: "not registered", parentModel: "subagent-known", configured: configuredModels(providers) }))
      .toThrow(expect.objectContaining({ code: "model_unknown", model: "not registered" }));
  });
});

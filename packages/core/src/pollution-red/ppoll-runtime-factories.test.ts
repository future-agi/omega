/**
 * PPOLL-RUNTIME-FACTORIES: under a polluted Object.prototype, in a process that never calls hardenIntrinsics()
 * (a library embedder), the runtime's `sandboxFactory`, `executedVerifierSandboxFactory` and `toolForgeEngine` options
 * are read as the caller's options object holds them, itself or through its own class or base object
 * (runtime-gate-options.ts `runtimeGateOption`), never as `Object.prototype`'s.
 *
 * At 8ed7b215 the constructor read each by plain property access (runtime.ts `options.sandboxFactory` and the others):
 * - `Object.prototype.sandboxFactory` built every run's sandbox, where the caller meant the agent's own policy;
 * - `Object.prototype.executedVerifierSandboxFactory` was invoked for executed verification;
 * - `Object.prototype.toolForgeEngine` registered `forge_tool`;
 * - createOmega, runAgent and createOmegaAppFromBrief copy the options with a rest spread, which drops a class-held option.
 *
 * Controls: an option the caller sets as its own property, or through its class, is used polluted or not; a transparent
 * Proxy reads as its target. No model call, no network.
 */
import { describe, expect, it } from "vitest";
import { withPollution, withPollutionSync, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { agent, createOmega, runAgent, type OmegaAppOptions } from "../framework.js";
import { ProviderRegistry } from "../models.js";
import { OmegaRuntime, type OmegaRuntimeOptions } from "../runtime.js";
import { createSandbox } from "../sandbox.js";
import { ToolRegistry } from "../tools.js";
import type { AgentSpec, ModelProvider, ModelResponse } from "../types.js";

const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];
const VALUE = MODES[0]!;

const model: ModelProvider = { id: "scripted", supports: ["text"], async generate(): Promise<ModelResponse> { return { content: "done" }; } };
const spec = (): AgentSpec => ({ id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: [], sandbox: { mode: "none" } }) as AgentSpec;
const base = (): OmegaRuntimeOptions => ({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry() });

/** A sandbox factory that counts its calls. */
function counting() {
  const counter = { calls: 0 };
  const factory = () => { counter.calls += 1; return createSandbox({ mode: "none" }); };
  return { counter, factory };
}
const engineShaped = () => ({ canRepair: () => false, forge: async () => ({}), list: () => [] });

describe("PPOLL-RUNTIME-FACTORIES sandboxFactory", () => {
  for (const mode of MODES) {
    it(`${mode.name}: Object.prototype.sandboxFactory is not the runtime's, and a run never calls it (at 8ed7b215 it built the sandbox)`, async () => {
      const { counter, factory } = counting();
      await withPollution(mode.options({ sandboxFactory: factory }), async () => {
        const runtime = new OmegaRuntime(base());
        expect(runtime.sandboxFactory).not.toBe(factory);
        await runtime.run(spec(), { input: "Go." });
      });
      expect(counter.calls).toBe(0);
    });
  }

  it("createOmega under Object.prototype.sandboxFactory never calls it (at 8ed7b215 it built every sandbox)", async () => {
    const { counter, factory } = counting();
    await withPollution(VALUE.options({ sandboxFactory: factory }), async () => {
      const definition = agent({ id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: [] });
      await createOmega({ providers: [model], agents: [definition] }).run("Go.");
    });
    expect(counter.calls).toBe(0);
  });

  it("runAgent under Object.prototype.sandboxFactory never calls it (at 8ed7b215 it built the sandbox)", async () => {
    const { counter, factory } = counting();
    await withPollution(VALUE.options({ sandboxFactory: factory }), async () => {
      const definition = agent({ id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: [] });
      await runAgent(definition, "Go.", { providers: [model] });
    });
    expect(counter.calls).toBe(0);
  });

  it("a sandboxFactory only a Proxy's get trap answers is refused (at 8ed7b215 it was used)", () => {
    const { factory } = counting();
    const proxied = new Proxy({ ...base() }, { get: (target, key, receiver) => (key === "sandboxFactory" ? factory : Reflect.get(target, key, receiver)) });
    expect(() => new OmegaRuntime(proxied)).toThrow(TypeError);
    expect(() => new OmegaRuntime(proxied)).toThrow(/The OmegaRuntime options[\s\S]*sandboxFactory/u);
  });

  it("createOmega takes a class-held sandboxFactory (at 8ed7b215 the spread dropped it)", async () => {
    const { counter, factory } = counting();
    const definition = agent({ id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: [] });
    const options = Object.assign(Object.create({ sandboxFactory: factory }) as object, { providers: [model], agents: [definition] });
    await createOmega(options as OmegaAppOptions).run("Go.");
    expect(counter.calls).toBe(1);
  });

  // Controls: green at 8ed7b215 and after.
  it("control: an own sandboxFactory is used, clean or polluted", async () => {
    const own = counting();
    const polluted = counting();
    await new OmegaRuntime({ ...base(), sandboxFactory: own.factory }).run(spec(), { input: "Go." });
    expect(own.counter.calls).toBe(1);
    await withPollution(VALUE.options({ sandboxFactory: polluted.factory }), async () => {
      await new OmegaRuntime({ ...base(), sandboxFactory: own.factory }).run(spec(), { input: "Go." });
    });
    expect(own.counter.calls).toBe(2);
    expect(polluted.counter.calls).toBe(0);
  });

  it("control: a transparent Proxy reads as its target, and a runtime with no options builds its own sandboxes", async () => {
    const { counter, factory } = counting();
    const transparent = new Proxy({ ...base(), sandboxFactory: factory }, {
      get: (object, key, receiver) => Reflect.get(object, key, receiver) as unknown,
      has: (object, key) => Reflect.has(object, key),
      ownKeys: (object) => Reflect.ownKeys(object)
    });
    await new OmegaRuntime(transparent).run(spec(), { input: "Go." });
    expect(counter.calls).toBe(1);
    expect(new OmegaRuntime(base()).buildsOwnSandboxes).toBe(true);
  });
});

describe("PPOLL-RUNTIME-FACTORIES executedVerifierSandboxFactory", () => {
  for (const mode of MODES) {
    it(`${mode.name}: Object.prototype.executedVerifierSandboxFactory is absent (at 8ed7b215 the runtime held it)`, () => {
      const { factory } = counting();
      withPollutionSync(mode.options({ executedVerifierSandboxFactory: factory }), () => {
        expect(new OmegaRuntime(base()).executedVerifierSandboxFactory).toBeUndefined();
      });
    });
  }

  it("control: an own executedVerifierSandboxFactory is held", () => {
    const { factory } = counting();
    expect(new OmegaRuntime({ ...base(), executedVerifierSandboxFactory: factory }).executedVerifierSandboxFactory).toBe(factory);
  });

  it("an executedVerifierSandboxFactory only a Proxy's get trap answers reads as absent, without throwing (at 8ed7b215 it was held)", () => {
    const { factory } = counting();
    const proxied = new Proxy({ ...base() }, { get: (target, key, receiver) => (key === "executedVerifierSandboxFactory" ? factory : Reflect.get(target, key, receiver)) });
    expect(new OmegaRuntime(proxied).executedVerifierSandboxFactory).toBeUndefined();
  });
});

describe("PPOLL-RUNTIME-FACTORIES toolForgeEngine", () => {
  it("Object.prototype.toolForgeEngine (an engine-shaped value) registers no forge_tool (at 8ed7b215 it did)", () => {
    withPollutionSync(VALUE.options({ toolForgeEngine: engineShaped() }), () => {
      const runtime = new OmegaRuntime(base());
      expect(runtime.tools.get("forge_tool")).toBeUndefined();
      expect(runtime.toolForgeEngine).toBeUndefined();
    });
  });

  it("JSON merge: Object.prototype.toolForgeEngine = {} constructs, and registers no forge_tool (at 8ed7b215 it was held)", () => {
    withPollutionSync({ mode: "value", fields: ["toolForgeEngine"], values: { toolForgeEngine: {} }, enumerable: true }, () => {
      const runtime = new OmegaRuntime(base());
      expect(runtime.tools.get("forge_tool")).toBeUndefined();
      expect(runtime.toolForgeEngine).toBeUndefined();
    });
  });

  it("control: an own toolForgeEngine registers forge_tool, polluted or not", () => {
    const engine = engineShaped() as unknown as NonNullable<OmegaRuntimeOptions["toolForgeEngine"]>;
    expect(new OmegaRuntime({ ...base(), toolForgeEngine: engine }).tools.get("forge_tool")).toBeDefined();
    withPollutionSync(VALUE.options({ toolForgeEngine: {} }), () => {
      expect(new OmegaRuntime({ ...base(), toolForgeEngine: engine }).tools.get("forge_tool")).toBeDefined();
    });
  });
});

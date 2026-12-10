import { describe, expect, it } from "vitest";
import {
  createOmega,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  runAgent,
  type AgentSpec,
  type ModelProvider,
  type ModelResponse
} from "./index.js";

// The same named, generate-only test-provider pattern as runtime.test.ts's routing test.
class SelectionProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  calls = 0;

  constructor(readonly id: string, private readonly content = `from:${id}`) {}

  async generate(): Promise<ModelResponse> {
    this.calls += 1;
    return { content: this.content };
  }
}

function fixture(json = false) {
  const primary = new SelectionProvider("selection-primary", json ? '{"provider":"primary"}' : undefined);
  const secondary = new SelectionProvider("selection-secondary", json ? '{"provider":"secondary"}' : undefined);
  const providers = new ProviderRegistry().register(primary).register(secondary);
  const trace = new InMemoryTraceSink();
  const spec: AgentSpec = {
    id: "selection-agent",
    name: "Selection agent",
    instructions: "Answer directly.",
    model: primary.id,
    sandbox: { mode: "none" }
  };
  const runtime = new OmegaRuntime({ providers, trace });
  return { primary, secondary, providers, trace, spec, runtime };
}

const runSelection = {
  requested: "selection-secondary",
  effective: "selection-secondary",
  source: "run"
};

describe("per-run model selection", () => {
  it("uses the second registered provider and records the run selection", async () => {
    const { runtime, spec, primary, secondary } = fixture();
    const result = await runtime.run(spec, { input: "hi" }, { model: secondary.id });

    expect(result.content).toBe("from:selection-secondary");
    expect([primary.calls, secondary.calls]).toEqual([0, 1]);
    expect(result.modelSelection).toEqual(runSelection);
  });

  it.each(["selection-missing", ""])("rejects unknown model %j before any provider call", async (model) => {
    const { runtime, spec, primary, secondary } = fixture();

    await expect(runtime.run(spec, { input: "hi" }, { model })).rejects.toMatchObject({
      code: "model_unknown",
      model
    });
    expect([primary.calls, secondary.calls]).toEqual([0, 0]);
  });

  it("uses the agent model and leaves run output unchanged when no override is given", async () => {
    const { runtime, spec, primary, secondary, trace } = fixture();
    const result = await runtime.run(spec, { input: "hi" });

    expect(result.content).toBe("from:selection-primary");
    expect([primary.calls, secondary.calls]).toEqual([1, 0]);
    expect(Object.hasOwn(result, "modelSelection")).toBe(false);
    expect(Object.hasOwn(trace.events.find((event) => event.kind === "run.started")?.data ?? {}, "modelSelection"))
      .toBe(false);
  });

  it("keeps the registered spec unchanged and restores the agent default on the next run", async () => {
    const { spec, primary, secondary, providers } = fixture();
    const app = createOmega({ providers, agents: [spec] });
    const registered = app.getAgent(spec.id);
    const original = { ...registered };
    Object.freeze(registered);

    const overridden = await app.run(spec.id, "hi", { model: secondary.id });
    expect(overridden.content).toBe("from:selection-secondary");
    expect(app.getAgent(spec.id)).toBe(registered);
    expect(registered).toEqual(original);
    expect(spec.model).toBe(primary.id);

    const next = await app.run(spec.id, "again");
    expect(next.content).toBe("from:selection-primary");
    expect(Object.hasOwn(next, "modelSelection")).toBe(false);
    expect([primary.calls, secondary.calls]).toEqual([1, 1]);
  });

  it("records the same override on run.started and the model request", async () => {
    const { runtime, spec, secondary, trace } = fixture();
    const result = await runtime.run(spec, { input: "hi" }, { model: secondary.id });

    expect(trace.events.find((event) => event.kind === "run.started")?.data.modelSelection)
      .toEqual(runSelection);
    expect(trace.events.find((event) => event.kind === "model.requested")?.data)
      .toMatchObject({ model: secondary.id, providerId: secondary.id });
    expect(result.modelSelection).toEqual(runSelection);
  });

  it("forwards model through the default-agent app.run overload", async () => {
    const { spec, primary, secondary, providers } = fixture();
    const app = createOmega({ providers, agents: [spec] });
    const result = await app.run("hi", { sessionId: "selection-default", model: secondary.id });

    expect(result.content).toBe("from:selection-secondary");
    expect([primary.calls, secondary.calls]).toEqual([0, 1]);
    expect(result.modelSelection).toEqual(runSelection);
  });

  it("forwards model through runAgent run options", async () => {
    const { spec, primary, secondary, providers } = fixture();
    const result = await runAgent(spec, "hi", {
      providers,
      run: { sessionId: "selection-one-shot", model: secondary.id }
    });

    expect(result.content).toBe("from:selection-secondary");
    expect([primary.calls, secondary.calls]).toEqual([0, 1]);
    expect(result.modelSelection).toEqual(runSelection);
  });

  it("forwards model through runJson and preserves its selection receipt", async () => {
    const { spec, primary, secondary, providers } = fixture(true);
    const app = createOmega({ providers, agents: [spec] });
    const result = await app.runJson("hi", {
      model: secondary.id,
      output: {
        type: "object",
        properties: { provider: { type: "string" } },
        required: ["provider"],
        additionalProperties: false
      }
    });

    expect(result.value).toEqual({ provider: "secondary" });
    expect([primary.calls, secondary.calls]).toEqual([0, 1]);
    expect(result.run.modelSelection).toEqual(runSelection);
  });
});

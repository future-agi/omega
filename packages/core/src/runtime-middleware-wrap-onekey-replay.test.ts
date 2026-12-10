import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { captureOneKeyGatewayEvidence, oneKeyGatewayEvidenceOf, withOneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./index.js";

// Public synthetic fixtures only. The provider is an in-process stub; no endpoint is contacted.
const agent: AgentSpec = { id: "replay", name: "Replay", instructions: "Help.", model: "wrap-replay-model", tools: [], sandbox: { mode: "none" } };

type Kind = "dispatched" | "final" | "undispatched";

function failureOf(kind: Kind): Error {
  const headers = { "x-agentcc-dispatched": kind === "undispatched" ? "false" : "true" };
  const evidence = captureOneKeyGatewayEvidence(new Response(null, { headers }), kind === "final");
  return withOneKeyGatewayEvidence(Object.assign(new Error("public fixture gateway failure"), { code: "fixture_failure" }), evidence);
}

function provider(first: Error | undefined, hold?: Promise<void>): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id: "wrap-replay-model",
    supports: ["text"],
    seen,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      seen.push(request);
      if (hold !== undefined) await hold;
      if (seen.length === 1 && first !== undefined) throw first;
      return { content: "done" };
    }
  };
}

function build(model: ModelProvider, middleware: RuntimeMiddleware[], maxModelCalls?: number) {
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model),
    tools: new ToolRegistry(),
    trace,
    middleware,
    ...(maxModelCalls === undefined ? {} : { maxModelCalls })
  });
  return { runtime, trace };
}

const retryOnce: RuntimeMiddleware = {
  name: "retry-once",
  wrapModelCall: async (_request, next) => { try { return await next(); } catch { return next(); } }
};
const replaceOnce: RuntimeMiddleware = {
  name: "replace-once",
  wrapModelCall: async (request, next) => {
    try { return await next(); } catch { return next({ ...request, messages: [...request.messages] }); }
  }
};
const concurrent: RuntimeMiddleware = {
  name: "concurrent",
  wrapModelCall: async (_request, next) => {
    const first = next();
    const second = next();
    const settled = await Promise.allSettled([first, second]);
    if (settled[0].status === "rejected") throw settled[0].reason;
    if (settled[1].status === "rejected") throw settled[1].reason;
    return settled[0].value;
  }
};

async function rejection(work: Promise<unknown>): Promise<unknown> {
  try { await work; } catch (error) { return error; }
  return undefined;
}

describe("wrapModelCall proceed after a replay-forbidden one-key failure", () => {
  it("R1 dispatched: a repeat is refused and the original failure surfaces; one request is sent", async () => {
    const failure = failureOf("dispatched");
    const model = provider(failure);
    const error = await rejection(build(model, [retryOnce]).runtime.run(agent, { input: "hi" }));
    expect(error).toBe(failure);
    expect(model.seen).toHaveLength(1);
  });

  it("R2 final: a repeat is refused and the original failure surfaces; one request is sent", async () => {
    const failure = failureOf("final");
    const model = provider(failure);
    const error = await rejection(build(model, [retryOnce]).runtime.run(agent, { input: "hi" }));
    expect(error).toBe(failure);
    expect(oneKeyGatewayEvidenceOf(error)).toHaveProperty("final", true);
    expect(model.seen).toHaveLength(1);
  });

  it("R3 undispatched generic: the repeat is sent, succeeds, records a second request and counts two calls", async () => {
    const model = provider(failureOf("undispatched"));
    const { runtime, trace } = build(model, [retryOnce], 2);
    expect((await runtime.run(agent, { input: "hi" })).content).toBe("done");
    expect(model.seen).toHaveLength(2);
    expect(trace.events.filter((event) => event.kind === "model.requested")).toHaveLength(2);
    const capped = build(provider(failureOf("undispatched")), [retryOnce], 1);
    await expect(capped.runtime.run(agent, { input: "hi" })).rejects.toMatchObject({ code: "OMEGA_MODEL_CALL_LIMIT" });
  });

  it("R4 replacement after a dispatched failure is refused; one request is sent", async () => {
    const failure = failureOf("dispatched");
    const model = provider(failure);
    const error = await rejection(build(model, [replaceOnce]).runtime.run(agent, { input: "hi" }));
    expect(error).toBe(failure);
    expect(model.seen).toHaveLength(1);
  });

  it("R5 a repeat while the first send is in flight is refused; one request is sent", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const model = provider(undefined, hold);
    const run = rejection(build(model, [concurrent], 5).runtime.run(agent, { input: "hi" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const error = await run;
    expect(error).toBeInstanceOf(Error);
    expect(model.seen).toHaveLength(1);
  });

  it("pin: a hook that proceeds once on success matches the no-hook path", async () => {
    const once: RuntimeMiddleware = { name: "once", wrapModelCall: async (_request, next) => next() };
    const hooked = provider(undefined);
    const plain = provider(undefined);
    expect((await build(hooked, [once]).runtime.run(agent, { input: "hi" })).content).toBe("done");
    expect((await build(plain, []).runtime.run(agent, { input: "hi" })).content).toBe("done");
    expect(hooked.seen).toHaveLength(1);
    expect(plain.seen).toHaveLength(1);
  });
});

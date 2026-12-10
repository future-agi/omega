import { describe, expect, it } from "vitest";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL } from "./adversarial-verify.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime, type OmegaRuntimeOptions, type OmegaRuntimeRunOptions } from "./runtime.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink, type TraceEvent, type TraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

// Characterization of the order of every effect around a model call, on four paths. Test only: it records through hooks,
// trace sinks and a scripted provider, and pins what the runtime does today so a later refactor keeps the order.

const agentSpec: AgentSpec = { id: "order", name: "Order", instructions: "Answer.", model: "order-model", tools: ["lookup"], sandbox: { mode: "none" } };
const lookup = defineTool({
  name: "lookup", description: "Look up.", inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async execute() { return "clause text ".repeat(1000); }
});
const TRACED = /^model\.(requested|responded|stream\.failed|context_overflow\.trimmed|dual_process\.routed|spend_budget\.)/;

/** One ordered list of everything recorded: hooks, provider calls, selected trace events and stream retractions. */
function recorder() {
  const log: string[] = [];
  const inner = new InMemoryTraceSink();
  const trace: TraceSink = {
    async record(event: TraceEvent) {
      if (TRACED.test(event.kind)) {
        const phase = event.data.phase;
        log.push(`trace:${event.kind}${typeof phase === "string" ? `:${phase}` : ""}${event.data.refit === true ? ":refit" : ""}`);
      }
      return inner.record(event);
    },
    list: (...args: Parameters<TraceSink["list"]>) => inner.list(...args)
  } as TraceSink;
  const middleware: RuntimeMiddleware = {
    name: "order-recorder",
    beforeModel: () => void log.push("beforeModel"),
    afterModel: () => void log.push("afterModel")
  };
  const run: OmegaRuntimeRunOptions = {
    onModelResponse: () => void log.push("onModelResponse"),
    onModelStreamEvent: (event: ModelStreamEvent) => {
      if (event.kind === "model.stream.retracted") log.push("stream:retracted");
    }
  };
  return { log, trace, middleware, run };
}

function runtimeFor(provider: ModelProvider, rec: ReturnType<typeof recorder>, extra: Partial<OmegaRuntimeOptions> = {}, hooks = true): OmegaRuntime {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry({ validateInput: true }).register(lookup),
    trace: rec.trace,
    ...(hooks ? { middleware: [rec.middleware] } : {}),
    ...extra
  });
}

const WINDOW = 20_000;
const overflow = (): Error => new ModelProviderHttpError(`Model provider order-model failed: 400 The input (999999 tokens) is longer than the model's context length (${WINDOW} tokens).`, 400);
const countChars = (request: ModelRequest): number =>
  request.messages.reduce((sum, message) => sum + (typeof message.content === "string" ? message.content.length : 0), 0);
const accepted = { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true } as const;
const refuted = { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "Needs revision." } as const;

describe("model call order", () => {
  it("A: a normal turn runs beforeModel, requested, preflight, generate, onModelResponse, settlement, afterModel, responded", async () => {
    const rec = recorder();
    const provider: ModelProvider = { id: "order-model", supports: ["text"], async generate() { rec.log.push("generate"); return { content: "done" }; } };
    await runtimeFor(provider, rec, { spendBudget: { mode: "warn", maxRunTokens: 1 } }).run(agentSpec, { input: "go" }, rec.run);
    expect(rec.log).toEqual([
      "beforeModel", "trace:model.requested", "trace:model.spend_budget.warned:preflight", "generate", "onModelResponse",
      "trace:model.spend_budget.warned:settlement", "afterModel", "trace:model.responded"
    ]);
  });

  it("A: a call refused at admission is seen by no hook, trace event or provider", async () => {
    const rec = recorder();
    const provider: ModelProvider = {
      id: "order-model", supports: ["text"],
      async generate() { rec.log.push("generate"); return { content: "", toolCalls: [{ id: "c1", name: "lookup", arguments: {} }] }; }
    };
    await expect(runtimeFor(provider, rec, { maxModelCalls: 1 }).run(agentSpec, { input: "go" }, rec.run)).rejects.toMatchObject({ code: "OMEGA_MODEL_CALL_LIMIT" });
    expect(rec.log.filter((entry) => entry === "generate")).toHaveLength(1);
    expect(rec.log.filter((entry) => entry === "beforeModel")).toHaveLength(1);
    expect(rec.log.filter((entry) => entry === "trace:model.requested")).toHaveLength(1);
  });

  it("B: a refit turn runs the refused generate and the trim, then beforeModel and requested again before the second generate, with no second preflight", async () => {
    const rec = recorder();
    let refused = false;
    let accepted3 = 0;
    const provider: ModelProvider = {
      id: "order-model", supports: ["text"],
      async generate(request: ModelRequest) {
        if (countChars(request) > WINDOW) { refused = true; rec.log.push("generate:refused"); throw overflow(); }
        rec.log.push("generate");
        const turns = accepted3++;
        return turns < 3 ? { content: "", toolCalls: [{ id: `c${turns}`, name: "lookup", arguments: {} }] } : { content: "done" };
      }
    };
    await runtimeFor(provider, rec, { spendBudget: { mode: "warn", maxRunTokens: 1 } }).run({ ...agentSpec, tools: ["lookup"] }, { input: "go" }, rec.run);
    expect(refused).toBe(true);
    const at = rec.log.indexOf("generate:refused");
    const start = rec.log.lastIndexOf("beforeModel", at);
    const end = rec.log.indexOf("trace:model.responded", at);
    expect(rec.log.slice(start, end + 1)).toEqual([
      "beforeModel", "trace:model.requested", "trace:model.spend_budget.warned:preflight", "generate:refused", "trace:model.stream.failed", "trace:model.context_overflow.trimmed", "beforeModel", "trace:model.requested", "generate", "onModelResponse", "trace:model.spend_budget.warned:settlement", "afterModel", "trace:model.responded"
    ]);
  });

  it("C: a dualProcess turn runs requested and preflight for a request nothing sends, then fast, slow, routed, settlement (no beforeModel or afterModel hooks: beforeModel cannot combine with dualProcess)", async () => {
    const rec = recorder();
    const provider: ModelProvider = { id: "order-model", supports: ["text"], async generate() { rec.log.push("generate"); return { content: "unused" }; } };
    const dualProcess = {
      fast: () => { rec.log.push("fast"); return { content: "fast draft" }; },
      slow: () => { rec.log.push("slow"); return { content: "slow answer" }; },
      verify: () => false,
      deriveSignal: () => ({ novelty: 0, confidence: 1, risk: "low" as const, metacognitiveCheckAvailable: true })
    };
    await runtimeFor(provider, rec, { dualProcess, maxModelCalls: 2, spendBudget: { mode: "warn", maxRunTokens: 1 } }, false).run(agentSpec, { input: "go" }, rec.run);
    expect(rec.log).toEqual([
      "trace:model.requested", "trace:model.spend_budget.warned:preflight", "fast", "onModelResponse", "slow", "onModelResponse", "trace:model.dual_process.routed", "trace:model.spend_budget.warned:settlement", "trace:model.responded"
    ]);
  });

  // Neither D case emits the retraction at the next turn's discard of the previous draft: the draft was already closed by then,
  // so where that discard sits relative to requested and preflight cannot be seen in the events.
  it("D: a streamed tool turn is retracted after afterModel, before responded and the tool", async () => {
    const rec = recorder();
    let calls = 0;
    const provider: ModelProvider = {
      id: "order-model", supports: ["text"],
      async generate() { throw new Error("The native stream must be used."); },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        calls += 1;
        rec.log.push(`stream:${calls}`);
        if (calls === 1) {
          yield { kind: "model.stream.delta", content: "let me look" };
          yield { kind: "model.stream.completed", response: { content: "let me look", toolCalls: [{ id: "c1", name: "lookup", arguments: {} }] } };
          return;
        }
        yield { kind: "model.stream.delta", content: "draft" };
        yield { kind: "model.stream.completed", response: { content: "draft" } };
      }
    };
    const ro = defineTool({ name: "lookup", description: "Look up.", inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { readOnly: true }, async execute() { rec.log.push("tool"); return "x"; } });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), tools: new ToolRegistry({ validateInput: true }).register(ro), trace: rec.trace, middleware: [rec.middleware],
      streaming: "required", maxTurns: 4, adversarialVerify: { maxRetries: 0, verifier: { async verify() { rec.log.push("verify"); return accepted; } } }
    });
    await runtime.run(agentSpec, { input: "go" }, { ...rec.run, streamReadOnlyVerificationTurns: true, strictToolAllowlist: true });
    expect(rec.log).toEqual([
      "beforeModel", "trace:model.requested", "stream:1", "onModelResponse", "afterModel", "stream:retracted", "trace:model.responded", "tool", "beforeModel", "trace:model.requested", "stream:2", "onModelResponse", "afterModel", "trace:model.responded", "verify"
    ]);
  });

  it("D: a refuted verifier draft is retracted after the verdict, before the next beforeModel, requested and preflight", async () => {
    const rec = recorder();
    let calls = 0;
    const provider: ModelProvider = {
      id: "order-model", supports: ["text"],
      async generate() { throw new Error("The native stream must be used."); },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        calls += 1;
        rec.log.push(`stream:${calls}`);
        yield { kind: "model.stream.delta", content: `draft ${calls}` };
        yield { kind: "model.stream.completed", response: { content: `draft ${calls}` } };
      }
    };
    let verdicts = 0;
    const runtime = runtimeFor(provider, rec, {
      streaming: "required", maxTurns: 4, spendBudget: { mode: "warn", maxRunTokens: 1 },
      adversarialVerify: { maxRetries: 1, verifier: { async verify() { rec.log.push("verify"); verdicts += 1; return verdicts === 1 ? refuted : accepted; } } }
    });
    await runtime.run(agentSpec, { input: "go" }, { ...rec.run, streamReadOnlyVerificationTurns: true, strictToolAllowlist: true });
    expect(rec.log).toEqual([
      "beforeModel", "trace:model.requested", "trace:model.spend_budget.warned:preflight", "stream:1", "onModelResponse", "trace:model.spend_budget.warned:settlement", "afterModel", "trace:model.responded", "verify", "stream:retracted", "beforeModel", "trace:model.requested", "trace:model.spend_budget.warned:preflight", "stream:2", "onModelResponse", "trace:model.spend_budget.warned:settlement", "afterModel", "trace:model.responded", "verify"
    ]);
  });
});

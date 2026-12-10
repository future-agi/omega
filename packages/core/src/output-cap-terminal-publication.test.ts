import { describe, expect, it } from "vitest";

import { patternCheck } from "./guardrails.js";
import { ProviderRegistry } from "./models.js";
import { DurableRunController } from "./runs.js";
import { OmegaFinalResponseRequiredError, OmegaRuntime, type OmegaRuntimeOptions, type OmegaRuntimeRunOptions } from "./runtime.js";
import { OmegaSpendBudgetExceededError } from "./spend-budget.js";
import { OmegaRunLimitExceededError } from "./runtime-middleware.js";
import { registerTraceEventDetailConsumer, traceEventDetail } from "./trace-detail.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, GuardrailOutcome, ModelProvider, ModelResponse, RunInput, RunOutput, TraceEvent } from "./types.js";

// Synthetic providers only. A capped reply carries the provider's max_tokens stop reason.
const capped = (content: string, usage?: ModelResponse["usage"]): ModelResponse =>
  ({ content, raw: { stopReason: "max_tokens" }, ...(usage !== undefined ? { usage } : {}) });

const plain: AgentSpec = { id: "answer", name: "Answer", instructions: "Answer the question.", model: "fixture" };
const guarded: AgentSpec = {
  ...plain,
  guardrails: [{ id: "withhold", description: "Withhold marked drafts", severity: "block" }]
};

/** The durable dispatcher passes no run options; this runtime turns output-cap recovery on for every run. */
class RecoveringRuntime extends OmegaRuntime {
  override run(agent: AgentSpec, input: RunInput, options: OmegaRuntimeRunOptions = {}): Promise<RunOutput> {
    return super.run(agent, input, { ...options, continueOnOutputTruncation: true });
  }
}

function fixture(
  replies: readonly ModelResponse[], options: Partial<OmegaRuntimeOptions> & { maxTurns: number }, Runtime = OmegaRuntime,
  providerExtras: Partial<ModelProvider> = {}
) {
  const trace = new InMemoryTraceSink();
  let calls = 0;
  const runtime = new Runtime({
    trace,
    providers: new ProviderRegistry().register({
      id: "fixture", supports: ["text"], ...providerExtras,
      async generate() {
        const reply = replies[calls];
        calls += 1;
        if (reply === undefined) throw new Error("Unexpected extra request");
        return reply;
      }
    }),
    guardrailChecks: [{ id: "withhold", check: patternCheck(/withhold/u) }],
    ...options
  });
  return { runtime, trace, calls: () => calls };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => { throw new Error("Expected the run to reject"); }, (error: unknown) => error);
}

function ownOutcomes(error: unknown): readonly GuardrailOutcome[] | undefined {
  return typeof error === "object" && error !== null && Object.hasOwn(error, "guardrailOutcomes")
    ? (error as { readonly guardrailOutcomes: readonly GuardrailOutcome[] }).guardrailOutcomes
    : undefined;
}

const discarded = { guardrailId: "withhold", stage: "output", draftDisposition: "discarded", action: "redacted", severity: "block" };
const concealedDiscarded = { ...discarded, guardrailId: "conceal" };
/** Two block guards, so a test can tell the drafts' outcomes apart and check their order. */
const twoGuards: AgentSpec = {
  ...plain,
  guardrails: [
    { id: "withhold", description: "Withhold marked drafts", severity: "block" },
    { id: "conceal", description: "Withhold concealed drafts", severity: "block" }
  ]
};
const twoChecks = [{ id: "withhold", check: patternCheck(/withhold/u) }, { id: "conceal", check: patternCheck(/conceal/u) }];

describe("failOnOutputTruncation ends the run before a capped draft is published as the answer", () => {
  it("throws output_truncated and records no run.finished or final-answer detail", async () => {
    const draft = "Partial draft of the answer";
    const unregister = registerTraceEventDetailConsumer();
    try {
      const { runtime, trace, calls } = fixture([capped(draft)], { maxTurns: 4 });
      const error = await rejection(runtime.run(plain, { input: "What is the result?" }, { failOnOutputTruncation: true } as OmegaRuntimeRunOptions));
      expect(error).toBeInstanceOf(OmegaFinalResponseRequiredError);
      expect(error).toMatchObject({ code: "OMEGA_FINAL_RESPONSE_REQUIRED", reason: "output_truncated", turn: 0 });
      expect(calls()).toBe(1);
      const events: readonly TraceEvent[] = await trace.list();
      expect(events.map((event) => event.kind)).not.toContain("run.finished");
      expect(events.map((event) => event.kind)).toContain("run.failed");
      // model.responded may carry the reply as a response detail; nothing may carry it as the run's output.
      expect(events.map((event) => traceEventDetail(event)?.output).filter((output) => output !== undefined)).toEqual([]);
    } finally {
      unregister();
    }
  });

  it("keeps an uncapped answer unchanged (control)", async () => {
    const { runtime } = fixture([{ content: "Done", raw: { stopReason: "end_turn" } }], { maxTurns: 4 });
    const output = await runtime.run(plain, { input: "What is the result?" }, { failOnOutputTruncation: true } as OmegaRuntimeRunOptions);
    expect(output.content).toBe("Done");
  });
});

describe("draft interventions survive a terminal throw", () => {
  it("attaches ordered, content-free draft outcomes to output_truncated and the durable failure record", async () => {
    // maxTurns 3: an uncapped empty reply schedules finalization, then two visible caps; the guard discards both drafts.
    // The first draft trips only "withhold", the second only "conceal", so the order is observable.
    const replies = [{ content: "" }, capped("withhold draft one"), capped("conceal draft two")];
    const { runtime } = fixture(replies, { maxTurns: 3, guardrailChecks: twoChecks });
    const error = await rejection(runtime.run(twoGuards, { input: "What is the result?" }, { continueOnOutputTruncation: true }));
    expect(error).toMatchObject({ reason: "output_truncated", turn: 2 });
    const outcomes = ownOutcomes(error);
    expect(outcomes?.map((outcome) => outcome.guardrailId)).toEqual(["withhold", "conceal"]);
    expect(outcomes).toMatchObject([discarded, concealedDiscarded]);
    expect(JSON.stringify(outcomes)).not.toMatch(/draft (one|two)/u);

    const durable = fixture(replies, { maxTurns: 3, guardrailChecks: twoChecks }, RecoveringRuntime);
    const controller = new DurableRunController({ runtime: durable.runtime });
    const submitted = await controller.submit(twoGuards, { input: "What is the result?" });
    const record = await controller.dispatch(submitted.id);
    expect(record).toMatchObject({ status: "failed", error: (error as Error).message });
    const stored = await controller.store.get(submitted.id);
    expect(stored?.status).toBe("failed");
    expect(stored?.metadata).toMatchObject({ guardrails: [discarded, concealedDiscarded] });
    expect(JSON.stringify(stored)).not.toMatch(/draft (one|two)/u);
  });

  it("attaches the discarded draft outcome to a turn-limit error when onTurnLimit is error", async () => {
    // maxTurns 1: the capped draft on the last ordinary turn is checked and discarded, then the turn limit throws.
    const { runtime, calls } = fixture([capped("withhold draft one")], { maxTurns: 1, onTurnLimit: "error" });
    const error = await rejection(runtime.run(guarded, { input: "What is the result?" }, { continueOnOutputTruncation: true }));
    expect(error).toBeInstanceOf(OmegaRunLimitExceededError);
    expect(error).toMatchObject({ code: "OMEGA_TURN_LIMIT" });
    expect(calls()).toBe(1);
    expect(ownOutcomes(error)).toMatchObject([discarded]);
    expect(JSON.stringify(ownOutcomes(error))).not.toContain("draft one");
  });

  it("attaches the discarded draft outcome to a spend-budget refusal of the recovery call", async () => {
    // Block mode shrinks a call's output allowance to fit and refuses only when no output token fits. The first
    // call (1 input + at most 64 output) settles at 65 of 66, so the re-ask (66 - 65 - 1 input = 0) is refused
    // after the draft was checked.
    const { runtime, calls } = fixture([capped("withhold draft one", { inputTokens: 1, outputTokens: 64 })], {
      maxTurns: 3, spendBudget: { mode: "block", maxRunTokens: 66, reserveOutputTokens: 64 }
    }, OmegaRuntime, { honorsMaxOutputTokens: true, billing: "free", hardBudget: { estimateInputTokens: () => 1 } });
    const error = await rejection(runtime.run(guarded, { input: "What is the result?" }, { continueOnOutputTruncation: true }));
    expect(error).toBeInstanceOf(OmegaSpendBudgetExceededError);
    expect(calls()).toBe(1);
    const outcomes = ownOutcomes(error);
    expect(outcomes).toMatchObject([discarded]);
    expect(JSON.stringify(outcomes)).not.toContain("draft one");
  });
});

describe("a discarded draft is traced like a blocked final answer", () => {
  it("emits guardrail.blocked with draftDisposition discarded", async () => {
    const { runtime, trace } = fixture([capped("withhold draft one"), { content: "Done" }], { maxTurns: 3 });
    const output = await runtime.run(guarded, { input: "What is the result?" }, { continueOnOutputTruncation: true });
    expect(output.content).toBe("Done");
    const blocked = (await trace.list()).filter((event) => event.kind === "guardrail.blocked");
    expect(blocked).toMatchObject([{ data: { guardrailId: "withhold", stage: "output", draftDisposition: "discarded", severity: "block" } }]);
    expect(JSON.stringify(blocked)).not.toContain("draft one");
  });
});

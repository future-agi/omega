import { describe, expect, it, vi } from "vitest";
import {
  RuntimeContextManager,
  type ContextReviewInput,
  type ContextReviewResult,
  type RuntimeContextManagerOptions
} from "./runtime-context-manager.js";
import type { SynthesizedBrief } from "./brief-synthesizer-port.js";
import type { ConsolidateIfDueReceipt } from "./embodied-memory-loop.js";

const SUMMARY = "Inspected the fixture; next verify the result.";
const ANCHOR = { systemPrompt: "Review the fixture.", goal: "Verify the fixture", constraints: [] };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function options(overrides: Partial<RuntimeContextManagerOptions> = {}): RuntimeContextManagerOptions {
  return {
    windowMax: 1_000,
    compactionKeepRecent: 2,
    thresholds: {
      compactAtTokenFraction: 0.7,
      consolidateAtEpisodicPressure: 10,
      stuckRepeatCount: 3,
      stallTurns: 5,
      maxFreshStarts: 3
    },
    ...overrides
  };
}

function review(overrides: Partial<ContextReviewInput> = {}): ContextReviewInput {
  return {
    turn: 1,
    anchor: ANCHOR,
    messages: [
      { role: "system", content: ANCHOR.systemPrompt },
      ...Array.from({ length: 8 }, (_, i) => ({
        role: i % 2 === 0 ? "user" as const : "assistant" as const,
        content: `fixture turn ${i}: ${"observed fixture detail. ".repeat(20)}`
      }))
    ],
    estTokens: 800,
    recallCoverage: 1,
    rotSignals: [],
    repeatCount: 0,
    turnsSinceCoreProgress: 0,
    sandboxId: "review-cancel-fixture",
    ...overrides
  };
}

function abortReason() {
  const reason = new Error("Review canceled by fixture");
  reason.name = "AbortError";
  return reason;
}

// Observe rejections immediately, including when the deferred hook resolves after cancellation.
function observe(pending: Promise<ContextReviewResult>) {
  return pending.then(
    (value) => ({ kind: "resolved" as const, value }),
    (reason: unknown) => ({ kind: "rejected" as const, reason })
  );
}

// A cancellation must drain through promise jobs without waiting for the hook to settle.
// The timer is only a bounded observation point, not a delay needed by the implementation.
async function settlesBeforeNextTask(pending: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending.then(() => true, () => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 0); })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function brain() {
  return {
    reinforce: vi.fn(async () => true),
    associate: vi.fn(() => true),
    decay: vi.fn(async (): Promise<string[]> => [])
  };
}

const CONSOLIDATED: ConsolidateIfDueReceipt = {
  protocol: "omega-embodied-memory-loop/v0",
  phase: "consolidateIfDue",
  reason: "pressure",
  promotedSemanticCount: 1,
  demotedEpisodicCount: 0
};

const BRIEF: SynthesizedBrief = {
  keyFacts: ["Fixture inspected"],
  lessonsLearned: [],
  frameShift: "Try another fixture path"
};

describe("reviewTurn cancellation across compaction and effects", () => {
  it.each(["resolve", "reject"] as const)("rejects before a pending summarizer's late %s", async (completion) => {
    const controller = new AbortController();
    const reason = abortReason();
    const started = deferred<void>();
    const summary = deferred<string>();
    const memory = brain();
    const manager = new RuntimeContextManager(options({
      transcriptSummarizer: () => { started.resolve(); return summary.promise; },
      executorHandles: { brain: memory }
    }));
    const outcome = observe(manager.reviewTurn(review({ signal: controller.signal })));
    await started.promise;
    controller.abort(reason);
    try {
      expect(await settlesBeforeNextTask(outcome)).toBe(true);
      const result = await outcome;
      expect(result.kind).toBe("rejected");
      if (result.kind === "rejected") expect(result.reason).toBe(reason);
      expect(memory.decay).not.toHaveBeenCalled();
    } finally {
      if (completion === "resolve") summary.resolve(SUMMARY);
      else summary.reject(new Error("Late fixture summarizer failure"));
      await outcome;
    }
    // Drain any late continuation without letting it start forgetting or return a compact result.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(await outcome).toEqual({ kind: "rejected", reason });
    expect(memory.decay).not.toHaveBeenCalled();
  });

  it("rejects instead of applying compaction when abort and summary resolution happen together", async () => {
    const controller = new AbortController();
    const reason = abortReason();
    const started = deferred<void>();
    const summary = deferred<string>();
    const memory = brain();
    const manager = new RuntimeContextManager(options({
      transcriptSummarizer: () => { started.resolve(); return summary.promise; },
      executorHandles: { brain: memory }
    }));
    const outcome = observe(manager.reviewTurn(review({ signal: controller.signal, usedMemoryIds: ["fixture-memory"] })));
    await started.promise;
    controller.abort(reason);
    summary.resolve(SUMMARY);
    expect(await outcome).toEqual({ kind: "rejected", reason });
    expect(memory.reinforce).not.toHaveBeenCalled();
    expect(memory.decay).not.toHaveBeenCalled();
  });

  it("cancels pending forgetting before starting the chosen effect, even after late completion", async () => {
    const controller = new AbortController();
    const reason = abortReason();
    const started = deferred<void>();
    const decay = deferred<string[]>();
    const consolidateIfDue = vi.fn(async () => CONSOLIDATED);
    const memory = brain();
    memory.decay.mockImplementation(() => { started.resolve(); return decay.promise; });
    const manager = new RuntimeContextManager(options({
      executorHandles: { brain: memory, embodiment: { consolidateIfDue } }
    }));
    const outcome = observe(manager.reviewTurn(review({ signal: controller.signal, estTokens: 100, episodicPressure: 10 })));
    await started.promise;
    controller.abort(reason);
    try {
      expect(await settlesBeforeNextTask(outcome)).toBe(true);
      expect(await outcome).toEqual({ kind: "rejected", reason });
    } finally {
      decay.resolve([]);
      await outcome;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(consolidateIfDue).not.toHaveBeenCalled();
  });

  it("cancels a pending consolidation effect with the original non-Error reason", async () => {
    const controller = new AbortController();
    const reason = { kind: "fixture-cancellation" };
    const started = deferred<void>();
    const consolidation = deferred<ConsolidateIfDueReceipt>();
    const manager = new RuntimeContextManager(options({
      executorHandles: { embodiment: {
        consolidateIfDue: () => { started.resolve(); return consolidation.promise; }
      } }
    }));
    const outcome = observe(manager.reviewTurn(review({ signal: controller.signal, estTokens: 100, episodicPressure: 10 })));
    await started.promise;
    controller.abort(reason);
    try {
      expect(await settlesBeforeNextTask(outcome)).toBe(true);
      const result = await outcome;
      expect(result.kind).toBe("rejected");
      if (result.kind === "rejected") expect(result.reason).toBe(reason);
    } finally {
      consolidation.resolve(CONSOLIDATED);
      await outcome;
    }
  });

  it("cancels a pending fresh-start brief without consuming a fresh start on late completion", async () => {
    const controller = new AbortController();
    const reason = abortReason();
    const started = deferred<void>();
    const brief = deferred<SynthesizedBrief>();
    const manager = new RuntimeContextManager(options({
      briefSynthesizer: { id: "fixture-brief", synthesize: () => { started.resolve(); return brief.promise; } }
    }));
    const outcome = observe(manager.reviewTurn(review({
      signal: controller.signal, estTokens: 100, repeatedToolKey: "fixture-read", repeatCount: 3
    })));
    await started.promise;
    controller.abort(reason);
    try {
      expect(await settlesBeforeNextTask(outcome)).toBe(true);
      expect(await outcome).toEqual({ kind: "rejected", reason });
    } finally {
      brief.resolve(BRIEF);
      await outcome;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const next = await manager.reviewTurn(review({ estTokens: 100 }));
    expect(next.decision.action).toBe("continue");
    expect(next.freshStartsUsed).toBe(0);
  });

  it("refuses an already-aborted signal before invoking any hook", async () => {
    const controller = new AbortController();
    const reason = abortReason();
    controller.abort(reason);
    const summarize = vi.fn(async () => SUMMARY);
    const memory = brain();
    const manager = new RuntimeContextManager(options({ transcriptSummarizer: summarize, executorHandles: { brain: memory } }));
    await expect(manager.reviewTurn(review({ signal: controller.signal }))).rejects.toBe(reason);
    expect(summarize).not.toHaveBeenCalled();
    expect(memory.decay).not.toHaveBeenCalled();
  });

  it.each([false, true])("compacts and applies forgetting normally with signal present = %s", async (withSignal) => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, "addEventListener");
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const summarize = vi.fn(async () => SUMMARY);
    const memory = brain();
    const manager = new RuntimeContextManager(options({ transcriptSummarizer: summarize, executorHandles: { brain: memory } }));
    const input = review({ ...(withSignal ? { signal: controller.signal } : {}), usedMemoryIds: ["fixture-memory"] });
    const result = await manager.reviewTurn(input);
    expect(result.decision.action).toBe("compact");
    expect(result.receipt.action).toBe("compact");
    expect(result.compactedMessages?.[1]?.content).toContain(SUMMARY);
    expect(result.compactedMessages?.slice(-2)).toEqual(input.messages.slice(-2));
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(memory.reinforce).toHaveBeenCalledWith("fixture-memory");
    expect(memory.decay).toHaveBeenCalledTimes(1);
    for (const [event, listener] of add.mock.calls) {
      if (event === "abort") expect(remove).toHaveBeenCalledWith("abort", listener);
    }
  });

  it.each(["throw", "empty"] as const)("keeps ordinary summarizer %s failures fail-soft", async (failure) => {
    const controller = new AbortController();
    const memory = brain();
    const manager = new RuntimeContextManager(options({
      transcriptSummarizer: async () => {
        if (failure === "throw") throw new Error("Ordinary fixture failure");
        return "   ";
      },
      executorHandles: { brain: memory }
    }));
    const result = await manager.reviewTurn(review({ signal: controller.signal }));
    expect(result.decision.action).toBe("compact");
    expect(result.compactedMessages).toBeUndefined();
    expect(memory.decay).toHaveBeenCalledTimes(1);
  });

  it("keeps ordinary executor failures fail-soft with a live signal", async () => {
    const controller = new AbortController();
    const memory = brain();
    memory.decay.mockRejectedValue(new Error("Ordinary fixture decay failure"));
    const manager = new RuntimeContextManager(options({
      executorHandles: { brain: memory, embodiment: {
        consolidateIfDue: async () => { throw new Error("Ordinary fixture consolidation failure"); }
      } }
    }));
    const result = await manager.reviewTurn(review({ signal: controller.signal, estTokens: 100, episodicPressure: 10 }));
    expect(result.decision.action).toBe("consolidate");
    expect(result.receipt).toMatchObject({ action: "consolidate", consolidated: false, error: "Ordinary fixture consolidation failure" });
    expect(result.forgettingReceipt.error).toBe("Ordinary fixture decay failure");
  });
});

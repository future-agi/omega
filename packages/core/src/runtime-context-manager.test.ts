import { describe, it, expect, vi } from "vitest";

import {
  RuntimeContextManager,
  OMEGA_RUNTIME_CONTEXT_MANAGER_PROTOCOL,
  repairToolPairing,
  type RuntimeContextManagerOptions,
  type ContextReviewInput
} from "./runtime-context-manager.js";
import { createRelevanceJudgeMock } from "./relevance-judge-port.js";
import type { SemanticDistillerPort, DistilledLesson } from "./semantic-distiller-port.js";
import { createMetacognitionMock } from "./metacognition-port.js";
import type { MonitorThresholds } from "./context-manager-monitor.js";
import type {
  BrainMemoryHandle,
  ContextEffectExecutorHandles,
  EmbodiedMemoryLoopHandle
} from "./context-effect-executor.js";
import type { Message } from "./types.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const THRESHOLDS: MonitorThresholds = {
  compactAtTokenFraction: 0.7,
  consolidateAtEpisodicPressure: 10,
  stuckRepeatCount: 3,
  stallTurns: 5,
  maxFreshStarts: 3
};

const ANCHOR = {
  systemPrompt: "You are a careful terminal agent.",
  goal: "extract the ELF symbol table",
  constraints: ["never rm -rf", "verify before reporting"]
} as const;

function baseOptions(
  overrides: Partial<RuntimeContextManagerOptions> = {}
): RuntimeContextManagerOptions {
  return {
    thresholds: THRESHOLDS,
    windowMax: 200_000,
    ...overrides
  };
}

/** Healthy review input: low tokens, no repeat, no stall, no rot. */
function healthyReview(
  overrides: Partial<ContextReviewInput> = {}
): ContextReviewInput {
  return {
    turn: 1,
    anchor: ANCHOR,
    messages: [{ role: "user", content: "hello" }],
    estTokens: 100,
    recallCoverage: 0,
    rotSignals: [],
    repeatCount: 0,
    turnsSinceCoreProgress: 0,
    sandboxId: "sbx-1",
    ...overrides
  };
}

const STUCK_TURN_MARKER = "UNIQUE_STUCK_BODY_7f3a";

/** A stuck review input that trips Rule 3 (repeated tool >= stuckRepeatCount). */
function stuckReview(
  overrides: Partial<ContextReviewInput> = {}
): ContextReviewInput {
  return healthyReview({
    messages: [
      { role: "user", content: `please ${STUCK_TURN_MARKER} keep trying readelf` },
      { role: "assistant", content: `running readelf again (${STUCK_TURN_MARKER})` }
    ],
    repeatedToolKey: "readelf",
    repeatCount: 4,
    ...overrides
  });
}

// ---------------------------------------------------------------------------
// assemble
// ---------------------------------------------------------------------------

describe("RuntimeContextManager.assemble", () => {
  it("with no ports returns turnMessages with the anchor system prompt first and bounds a long list", async () => {
    const mgr = new RuntimeContextManager(baseOptions({ windowMax: 2_000, keepRecent: 2 }));

    // 40 long messages — far over the floor(2000*0.6)=1200 token budget.
    const longBody = "x".repeat(2_000);
    const input = {
      turn: 1,
      anchor: ANCHOR,
      messages: Array.from({ length: 40 }, (_, i) => ({
        role: "user" as const,
        content: `msg ${i} ${longBody}`
      }))
    };

    const result = await mgr.assemble(input);

    // First message is the pinned anchor system prompt (structural fallback re-renders the anchor).
    expect(result.turnMessages[0]).toEqual({
      role: "system",
      content: ANCHOR.systemPrompt
    });
    // evictedCount is a real number and the long list was bounded to fewer messages than input.
    expect(typeof result.evictedCount).toBe("number");
    expect(result.turnMessages.length).toBeLessThan(input.messages.length);
  });

  it("engaged path rebuilds one canonical anchor and pins opaque workflow controls exactly once", async () => {
    const routeControl =
      'OMEGA_WORKFLOW_ROUTE_CONTROL {"protocol":"omega-chat-workflow-turn-route/v0","route":"organism"}';
    const statusControl =
      'OMEGA_WORKFLOW_STATUS_INSPECTION {"protocol":"omega-chat-workflow-status-inspection/v0","startNewWork":false}';
    const systemControl = "OMEGA_RUNTIME_READ_ONLY_CONTROL inspect receipts before acting";
    const rejectAll = createRelevanceJudgeMock({});
    const judge = vi.spyOn(rejectAll, "judge");
    const mgr = new RuntimeContextManager(
      baseOptions({ ports: { relevanceJudge: rejectAll }, keepRecent: 1 })
    );

    const result = await mgr.assemble({
      turn: 1,
      anchor: ANCHOR,
      messages: [
        {
          role: "system",
          content: `${ANCHOR.systemPrompt}\n\n[SKILLS]\nUse the repository tools.`,
        },
        { role: "developer", content: routeControl },
        { role: "developer", content: statusControl },
        { role: "system", content: systemControl },
        { role: "user", content: "report current task progress" },
      ],
    });

    expect(result.engaged).toBe(true);
    expect(result.turnMessages[0]).toEqual({ role: "system", content: ANCHOR.systemPrompt });
    expect(result.turnMessages.filter((message) => message.content === ANCHOR.systemPrompt)).toHaveLength(1);
    expect(
      result.turnMessages.filter(
        (message) =>
          message.role === "developer" &&
          typeof message.content === "string" &&
          message.content.startsWith("[ANCHOR:GOAL]")
      )
    ).toHaveLength(1);
    for (const control of [routeControl, statusControl, systemControl]) {
      expect(result.turnMessages.filter((message) => message.content === control)).toHaveLength(1);
    }
    expect(result.turnMessages.some((message) => String(message.content).includes("[SKILLS]"))).toBe(false);
    expect(
      judge.mock.calls.some(([, candidate]) =>
        String(candidate.text).includes("OMEGA_WORKFLOW")
      )
    ).toBe(false);
  });

  it("reassembling an engaged context does not accumulate controls or stale rebuilt blocks", async () => {
    const { GoalStack } = await import("./goal-stack.js");
    const goalStack = new GoalStack();
    goalStack.push({ goal: "inspect the active task tree", turn: 0 });
    const routeControl =
      'OMEGA_WORKFLOW_ROUTE_CONTROL {"protocol":"omega-chat-workflow-turn-route/v0","route":"organism"}';
    const mgr = new RuntimeContextManager(baseOptions({ goalStack, keepRecent: 2 }));

    const first = await mgr.assemble({
      turn: 1,
      anchor: ANCHOR,
      messages: [
        { role: "system", content: ANCHOR.systemPrompt },
        { role: "developer", content: routeControl },
        { role: "user", content: "continue" },
      ],
    });
    const repeated = [...first.turnMessages];
    const controlAt = repeated.findIndex((message) => message.content === routeControl);
    repeated.splice(controlAt, 0, { role: "developer", content: routeControl });

    const second = await mgr.assemble({ turn: 2, anchor: ANCHOR, messages: repeated });
    expect(second.engaged).toBe(true);
    expect(second.turnMessages.filter((message) => message.content === ANCHOR.systemPrompt)).toHaveLength(1);
    expect(second.turnMessages.filter((message) => message.content === routeControl)).toHaveLength(1);
    expect(
      second.turnMessages.filter(
        (message) =>
          typeof message.content === "string" && message.content.startsWith("[GOAL STACK")
      )
    ).toHaveLength(1);
    expect(
      second.turnMessages.filter(
        (message) =>
          message.role === "developer" &&
          typeof message.content === "string" &&
          message.content.startsWith("[ANCHOR:GOAL]")
      )
    ).toHaveLength(1);
  });

  it("with an injected RelevanceJudgePort admits a high-relevance message", async () => {
    // msg-0 = the candidate gated by the judge (keepRecent pins the tail verbatim).
    const judge = createRelevanceJudgeMock({
      "msg-0": {
        similarity: 0.95,
        informationValue: 0.9,
        reliability: 0.95,
        recommendation: "admit-full"
      }
    });
    const mgr = new RuntimeContextManager(
      baseOptions({ ports: { relevanceJudge: judge }, keepRecent: 1 })
    );

    const highRelevance = "ELF symbol table lives in the .symtab section";
    const input = {
      turn: 1,
      anchor: ANCHOR,
      messages: [
        { role: "user" as const, content: highRelevance },
        { role: "assistant" as const, content: "acknowledged, working on it" }
      ]
    };

    const result = await mgr.assemble(input);

    // The high-relevance gated candidate survives verbatim in the assembled context.
    const joined = result.turnMessages.map((m) => m.content).join("\n");
    expect(joined).toContain(highRelevance);
  });

  it("DEEP ingest gate: the judge's disposition actuates — admit survives, reject is evicted", async () => {
    // Two GATED candidates (keepRecent:1 pins only the tail). The judge admits one and
    // rejects the other; proving the async deep path runs the REAL ingest gate, not the
    // structural fallback (which is judge-blind and would keep both by recency/age).
    const ADMIT_BODY = "RELEVANT: the .symtab section holds the ELF symbol table";
    const REJECT_BODY = "IRRELEVANT: yesterday's weather was mild and sunny";
    const judge = createRelevanceJudgeMock({
      "msg-0": {
        similarity: 0.95,
        informationValue: 0.9,
        reliability: 0.95,
        recommendation: "admit-full"
      },
      "msg-1": {
        similarity: 0.01,
        informationValue: 0.01,
        reliability: 0.01,
        recommendation: "reject"
      }
    });
    const mgr = new RuntimeContextManager(
      baseOptions({ ports: { relevanceJudge: judge }, keepRecent: 1 })
    );

    const input = {
      turn: 1,
      anchor: ANCHOR,
      messages: [
        { role: "user" as const, content: ADMIT_BODY },
        { role: "assistant" as const, content: REJECT_BODY },
        { role: "user" as const, content: "tail message pinned verbatim by keepRecent" }
      ]
    };

    const result = await mgr.assemble(input);
    const joined = result.turnMessages.map((m) => m.content).join("\n");

    // Disposition reflects the judge: admit-full survives, reject is gone from context...
    expect(joined).toContain(ADMIT_BODY);
    expect(joined).not.toContain(REJECT_BODY);
    // ...and the rejected candidate shows up in the evicted accounting (the gate ran).
    expect(result.evictedCount).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Provider-validity invariant — regression for the empty-messages 400 crash
// (adaptive-rejection-sampler crashed: "messages: at least one message is required"
//  because a fresh-start reseed left only system/developer messages).
// ---------------------------------------------------------------------------

describe("RuntimeContextManager — provider-validity invariant (no empty-messages 400)", () => {
  it("assemble never returns an anchor-only (no user/assistant) message set", async () => {
    const mgr = new RuntimeContextManager(baseOptions());
    // The exact crashing shape: a post-reseed transcript of only system/developer messages.
    const input = {
      turn: 2,
      anchor: ANCHOR,
      messages: [
        { role: "system" as const, content: ANCHOR.systemPrompt },
        { role: "developer" as const, content: "[FRESH-START] continue toward the goal" }
      ]
    };
    const result = await mgr.assemble(input);
    expect(result.turnMessages.some((m) => m.role === "user" || m.role === "assistant")).toBe(true);
  });

  it("fresh-start reseed carries a user message AND survives the next assemble (the full crash chain)", async () => {
    const mgr = new RuntimeContextManager(baseOptions());
    const review = await mgr.reviewTurn(stuckReview());
    expect(review.decision.action).toBe("freshStart");

    const reseed = review.freshStartMessages ?? [];
    // (1) The reseed itself is a valid provider request — has a user/assistant message.
    expect(reseed.some((m) => m.role === "user" || m.role === "assistant")).toBe(true);

    // (2) Feeding the reseed back through assemble (what the NEXT turn does) still yields a
    //     sendable request — this is the compounding path that produced the 400.
    const next = await mgr.assemble({ turn: 1, anchor: ANCHOR, messages: reseed });
    expect(next.turnMessages.some((m) => m.role === "user" || m.role === "assistant")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// reviewTurn — decision ladder
// ---------------------------------------------------------------------------

describe("RuntimeContextManager.reviewTurn", () => {
  it("returns 'continue' on a healthy state", async () => {
    const mgr = new RuntimeContextManager(baseOptions());
    const result = await mgr.reviewTurn(healthyReview());
    expect(result.decision.action).toBe("continue");
  });

  it("returns 'freshStart' when stuck and below the cap, dropping raw transcript bodies", async () => {
    const mgr = new RuntimeContextManager(baseOptions());
    const result = await mgr.reviewTurn(stuckReview());

    expect(result.decision.action).toBe("freshStart");
    // Reseed messages are set.
    expect(result.freshStartMessages).toBeTruthy();
    // The raw stuck transcript body is NOT present in the reseed (the whole point).
    const reseedJson = JSON.stringify(result.freshStartMessages);
    expect(reseedJson).not.toContain(STUCK_TURN_MARKER);
    // Brief carries the original goal verbatim.
    expect(result.freshStartBrief?.goal).toBe(ANCHOR.goal);
    // Counter incremented to 1.
    expect(result.freshStartsUsed).toBe(1);
    expect(mgr.freshStartsUsed).toBe(1);
  });

  it("forwards the TOP-LEVEL briefSynthesizer option into the fresh-start brief (regression: it was accepted but never read)", async () => {
    const synthesize = vi.fn().mockResolvedValue({
      keyFacts: ["SYNTH_FACT_9c2e"],
      lessonsLearned: ["SYNTH_LESSON_9c2e"],
      frameShift: "SYNTH_FRAME_9c2e"
    });
    const mgr = new RuntimeContextManager(
      baseOptions({ briefSynthesizer: { id: "test-synth", synthesize } })
    );
    const result = await mgr.reviewTurn(stuckReview());

    expect(result.decision.action).toBe("freshStart");
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(result.freshStartBrief?.frameShift).toBe("SYNTH_FRAME_9c2e");
    expect(JSON.stringify(result.freshStartMessages)).toContain("SYNTH_FACT_9c2e");
  });

  it("an explicit executorHandles.briefSynthesizer wins over the top-level option", async () => {
    const topLevel = vi.fn().mockResolvedValue({
      keyFacts: ["TOP_FACT"],
      lessonsLearned: [],
      frameShift: "TOP_FRAME"
    });
    const inHandles = vi.fn().mockResolvedValue({
      keyFacts: ["HANDLE_FACT"],
      lessonsLearned: [],
      frameShift: "HANDLE_FRAME"
    });
    const mgr = new RuntimeContextManager(
      baseOptions({
        briefSynthesizer: { id: "top", synthesize: topLevel },
        executorHandles: { briefSynthesizer: { id: "handle", synthesize: inHandles } }
      })
    );
    const result = await mgr.reviewTurn(stuckReview());

    expect(result.decision.action).toBe("freshStart");
    expect(inHandles).toHaveBeenCalledTimes(1);
    expect(topLevel).not.toHaveBeenCalled();
    expect(result.freshStartBrief?.frameShift).toBe("HANDLE_FRAME");
  });

  it("escapes budget→compact masking: a DEAD summarizer over-budget AND stuck eventually fresh-starts", async () => {
    // Summarizer always returns "" (disabled/empty) ⇒ compaction is a permanent no-op ⇒ the
    // transcript never shrinks ⇒ Rule-1 (compact) would win every turn and mask Rule-3 forever.
    const mgr = new RuntimeContextManager(
      baseOptions({ transcriptSummarizer: async () => "", noopCompactEscapeThreshold: 3 })
    );
    // Over budget (trips compact) AND stuck (would trip freshStart if compact didn't outrank it).
    const overBudgetStuck = stuckReview({
      estTokens: THRESHOLDS.compactAtTokenFraction * 200_000 + 10_000,
      messages: [
        { role: "user", content: `q ${"x".repeat(200)}` },
        { role: "assistant", content: `a ${"y".repeat(200)}` },
        { role: "user", content: `q2 ${"x".repeat(200)}` }
      ]
    });
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) seen.push((await mgr.reviewTurn(overBudgetStuck)).decision.action);
    // The first no-op compacts happen, then the ladder escapes to freshStart (not stuck on compact).
    expect(seen).toContain("compact");
    expect(seen).toContain("freshStart");
    expect(mgr.freshStartsUsed).toBeGreaterThan(0);
  });

  it("escalates (no freshStartMessages) once the fresh-start cap is reached", async () => {
    const mgr = new RuntimeContextManager(baseOptions());

    let last = await mgr.reviewTurn(stuckReview());
    // First maxFreshStarts calls fresh-start; the (maxFreshStarts+1)th escalates.
    for (let i = 0; i < THRESHOLDS.maxFreshStarts; i++) {
      last = await mgr.reviewTurn(stuckReview());
    }

    expect(last.decision.action).toBe("escalate");
    expect(last.freshStartMessages).toBeUndefined();
  });

  it("gives every run its own fresh starts, although one manager serves them all", async () => {
    const mgr = new RuntimeContextManager(baseOptions());
    const first = stuckReview({ sandboxId: "run-1" });
    for (let i = 0; i < THRESHOLDS.maxFreshStarts; i++) await mgr.reviewTurn(first);
    expect((await mgr.reviewTurn(first)).decision.action).toBe("escalate");

    const second = await mgr.reviewTurn(stuckReview({ sandboxId: "run-2" }));

    expect(second.decision.action).toBe("freshStart");
    expect(second.freshStartBrief?.attemptNumber).toBe(1);
    expect([second.freshStartsUsed, mgr.freshStartsUsed]).toEqual([1, 1]);
    expect((await mgr.reviewTurn(first)).decision.action).toBe("escalate");
  });

  it("fires Rule-5 freshStart on low modelConfidence + recallCoverage>0", async () => {
    // Metacognition mock keyed by `${goal}::${lastAction}` → low confidence.
    const meta = createMetacognitionMock({
      [`${ANCHOR.goal}::inspect`]: {
        confidence: 0.1,
        rationale: "test: very unsure"
      }
    });
    const mgr = new RuntimeContextManager(
      baseOptions({
        thresholds: { ...THRESHOLDS, lowConfidence: 0.3 },
        metacognition: meta
      })
    );

    // recallCoverage > 0 (info exists → reframe, not escalate) but low enough that
    // mean(modelConfidence 0.1, recallCoverage 0.3) = 0.2 stays below lowConfidence 0.3.
    // The model is consulted only on a trouble signal: a second identical turn (repeatCount 2,
    // still under stuckRepeatCount 3, so Rule 3 does not pre-empt Rule 5).
    const result = await mgr.reviewTurn(
      healthyReview({ recallCoverage: 0.3, lastAction: "inspect", repeatedToolKey: "inspect", repeatCount: 2 })
    );

    // FOK is genuinely below the 0.3 threshold, and recallCoverage>0 → reframe via fresh-start.
    expect(result.fok).toBeLessThan(0.3);
    expect(result.fokSource).toBe("model");
    expect(result.metacognitionTrigger).toContain("repeat");
    expect(result.decision.action).toBe("freshStart");
  });

  it("a healthy turn never spends a model FOK call; the proxy FOK decides", async () => {
    const meta = createMetacognitionMock({
      [`${ANCHOR.goal}::inspect`]: { confidence: 0.1, rationale: "test: very unsure" }
    });
    const assess = vi.spyOn(meta, "assessConfidence");
    const mgr = new RuntimeContextManager(
      baseOptions({ thresholds: { ...THRESHOLDS, lowConfidence: 0.3 }, metacognition: meta })
    );

    // A proxy FOK comfortably above the armed Rule-5 threshold: nothing the model says is needed.
    const result = await mgr.reviewTurn(healthyReview({ recallCoverage: 0.75, lastAction: "inspect", repeatCount: 1 }));

    expect(assess).not.toHaveBeenCalled();
    expect(result.fokSource).toBe("proxy");
    expect(result.metacognitionTrigger).toBeUndefined();
    expect(result.fok).toBeCloseTo(0.75);
    expect(result.decision.action).toBe("continue");

    // Rule 5 unarmed and nothing recalled: the model FOK can change no decision, so no call either.
    const unarmed = new RuntimeContextManager(baseOptions({ metacognition: meta }));
    const quiet = await unarmed.reviewTurn(healthyReview({ recallCoverage: 0, lastAction: "inspect", repeatCount: 1 }));
    expect(assess).not.toHaveBeenCalled();
    expect(quiet.fokSource).toBe("proxy");
    expect(quiet.decision.action).toBe("continue");
  });

  it("an armed Rule 5 never escalates a healthy turn on the proxy alone: the model is consulted", async () => {
    // Nothing recalled ⇒ recallCoverage 0 ⇒ proxy FOK 0 < lowConfidence. Without the model the
    // monitor would take Rule 5a and escalate (halt) a healthy turn.
    const confident = { id: "confident", assessConfidence: vi.fn(async () => ({ confidence: 0.9, rationale: "on track" })) };
    const mgr = new RuntimeContextManager(
      baseOptions({ thresholds: { ...THRESHOLDS, lowConfidence: 0.3 }, metacognition: confident })
    );

    const result = await mgr.reviewTurn(healthyReview({ recallCoverage: 0, lastAction: "inspect", repeatCount: 1 }));

    expect(confident.assessConfidence).toHaveBeenCalledTimes(1);
    expect(result.fokSource).toBe("model");
    expect(result.metacognitionTrigger).toContain("low proxy FOK");
    expect(result.fok).toBeCloseTo(0.45);
    expect(result.decision.action).toBe("continue");

    // When the model agrees the agent does not know, Rule 5a still escalates.
    const unsure = { id: "unsure", assessConfidence: vi.fn(async () => ({ confidence: 0.1, rationale: "lost" })) };
    const strict = new RuntimeContextManager(
      baseOptions({ thresholds: { ...THRESHOLDS, lowConfidence: 0.3 }, metacognition: unsure })
    );
    const escalated = await strict.reviewTurn(healthyReview({ recallCoverage: 0, lastAction: "inspect", repeatCount: 1 }));
    expect(unsure.assessConfidence).toHaveBeenCalledTimes(1);
    expect(escalated.fokSource).toBe("model");
    expect(escalated.decision.action).toBe("escalate");
  });

  it("each cheap trouble signal consults the monitor once, with a bounded payload and no system prompt", async () => {
    const seen: { goal: string; admitted: readonly string[]; anchor?: string }[] = [];
    const meta = {
      id: "recording",
      async assessConfidence(goal: string, context: { admitted: readonly string[]; anchor?: string }) {
        seen.push({ goal, admitted: context.admitted, ...(context.anchor !== undefined ? { anchor: context.anchor } : {}) });
        return { confidence: 0.8, rationale: "fixture" };
      }
    };
    const mgr = new RuntimeContextManager(baseOptions({ metacognition: meta }));
    const bulky: Message[] = [
      { role: "system", content: `${ANCHOR.systemPrompt} ${"policy text ".repeat(8_000)}` },
      { role: "user", content: "fix the parser" },
      { role: "tool", name: "organism_status", toolCallId: "t1", content: `{"status":"${"x".repeat(40_000)}"}` }
    ];
    const cases: Partial<ContextReviewInput>[] = [
      { repeatedToolKey: "grep", repeatCount: 2 },
      { turnsSinceCoreProgress: 3 },
      { estTokens: 130_000 },
      { rotSignals: [{ protocol: "omega-context-rot-signal/v0", kind: "shape_mismatch", toolCallId: "t1", toolName: "grep", turn: 2, disposition: "pause", detail: "schema drift" }] }
    ];
    for (const trouble of cases) {
      const result = await mgr.reviewTurn(healthyReview({ messages: bulky, ...trouble }));
      expect(result.fokSource).toBe("model");
    }
    expect(seen).toHaveLength(cases.length);
    for (const call of seen) {
      const text = [call.goal, ...call.admitted].join("\n");
      expect(text.length).toBeLessThanOrEqual(6_000);
      expect(text).not.toContain(ANCHOR.systemPrompt);
      expect(text).not.toContain("policy text");
      // Structured constraints (not the system prompt) are the pinned task-policy slot.
      expect(call.anchor).toBe(ANCHOR.constraints.join("; "));
    }
  });

  it("falls back to the proxy FOK when the monitor overruns metacognitionTimeoutMs", async () => {
    const meta = { id: "hanging", assessConfidence: () => new Promise<never>(() => undefined) };
    const mgr = new RuntimeContextManager(baseOptions({ metacognition: meta, metacognitionTimeoutMs: 20 }));
    const result = await mgr.reviewTurn(healthyReview({ repeatedToolKey: "grep", repeatCount: 2, recallCoverage: 0.4 }));
    expect(result.fokSource).toBe("timeout");
    expect(result.fok).toBeCloseTo(0.4);
    expect(result.decision.action).toBe("continue");
  });

  it("consolidate path calls embodiment.consolidateIfDue exactly once", async () => {
    const consolidateIfDue = vi.fn().mockResolvedValue({
      snapshotId: "snap-1",
      promotedSemanticCount: 2,
      demotedEpisodicCount: 1
    });
    const embodiment: EmbodiedMemoryLoopHandle = { consolidateIfDue };
    const handles: ContextEffectExecutorHandles = { embodiment };

    const mgr = new RuntimeContextManager(baseOptions({ executorHandles: handles }));

    // episodicPressure >= consolidateAtEpisodicPressure (10) forces Rule 2.
    const result = await mgr.reviewTurn(healthyReview({ episodicPressure: 12 }));

    expect(result.decision.action).toBe("consolidate");
    expect(consolidateIfDue).toHaveBeenCalledTimes(1);
    expect(result.receipt.action).toBe("consolidate");
  });

  it("DEEP consolidate: feeds episodesForConsolidation to the distiller and surfaces its lessons", async () => {
    const consolidateIfDue = vi.fn().mockResolvedValue({
      snapshotId: "snap-deep",
      promotedSemanticCount: 3,
      demotedEpisodicCount: 0
    });
    const embodiment: EmbodiedMemoryLoopHandle = { consolidateIfDue };

    // Spy distiller: captures the episodes it was actually called with + returns a lesson.
    const distilledLesson: DistilledLesson = {
      lesson: "readelf -s fails on stripped binaries; use objdump -T instead",
      sourceIds: ["ep-1", "ep-2"],
      importance: 0.9
    };
    const distill = vi.fn(
      async (
        episodes: { id: string; content: string }[],
        _goal: string
      ): Promise<DistilledLesson[]> => {
        void episodes;
        return [distilledLesson];
      }
    );
    const distiller: SemanticDistillerPort = { id: "distiller.spy", distill };

    const handles: ContextEffectExecutorHandles = { embodiment, distiller };
    const mgr = new RuntimeContextManager(baseOptions({ executorHandles: handles }));

    const episodes = [
      { id: "ep-1", content: "ran `readelf -s a.out` → empty symbol table" },
      { id: "ep-2", content: "binary was stripped; symbols not present" }
    ];

    const result = await mgr.reviewTurn(
      healthyReview({ episodicPressure: 12, episodesForConsolidation: episodes })
    );

    // (a) The distiller received the NON-EMPTY real episodes — not the old hardcoded [].
    expect(distill).toHaveBeenCalledTimes(1);
    expect(distill).toHaveBeenCalledWith(episodes, ANCHOR.goal);

    // (b) The distilled lesson is surfaced on the consolidate receipt.
    expect(result.decision.action).toBe("consolidate");
    expect(result.receipt.action).toBe("consolidate");
    if (result.receipt.action === "consolidate") {
      expect(result.receipt.lessons).toEqual([distilledLesson]);
    }
  });

  it("DEFAULT-OFF: consolidate WITHOUT episodesForConsolidation never invokes the distiller (byte-identical)", async () => {
    const consolidateIfDue = vi.fn().mockResolvedValue({
      snapshotId: "snap-off",
      promotedSemanticCount: 1,
      demotedEpisodicCount: 0
    });
    const embodiment: EmbodiedMemoryLoopHandle = { consolidateIfDue };
    const distill = vi.fn();
    const distiller: SemanticDistillerPort = { id: "distiller.spy", distill };

    const handles: ContextEffectExecutorHandles = { embodiment, distiller };
    const mgr = new RuntimeContextManager(baseOptions({ executorHandles: handles }));

    // No episodesForConsolidation key at all → the old hardcoded-[] behaviour.
    const result = await mgr.reviewTurn(healthyReview({ episodicPressure: 12 }));

    expect(result.decision.action).toBe("consolidate");
    // Consolidation still ran, but the distiller was NEVER touched (zero episodes).
    expect(consolidateIfDue).toHaveBeenCalledTimes(1);
    expect(distill).not.toHaveBeenCalled();
    if (result.receipt.action === "consolidate") {
      expect(result.receipt.lessons).toEqual([]);
    }
  });

  it("DEFAULT-OFF: an EMPTY episodesForConsolidation array also skips the distiller", async () => {
    const consolidateIfDue = vi.fn().mockResolvedValue({
      snapshotId: "snap-empty",
      promotedSemanticCount: 0,
      demotedEpisodicCount: 0
    });
    const embodiment: EmbodiedMemoryLoopHandle = { consolidateIfDue };
    const distill = vi.fn();
    const distiller: SemanticDistillerPort = { id: "distiller.spy", distill };

    const handles: ContextEffectExecutorHandles = { embodiment, distiller };
    const mgr = new RuntimeContextManager(baseOptions({ executorHandles: handles }));

    const result = await mgr.reviewTurn(
      healthyReview({ episodicPressure: 12, episodesForConsolidation: [] })
    );

    expect(result.decision.action).toBe("consolidate");
    expect(distill).not.toHaveBeenCalled();
    if (result.receipt.action === "consolidate") {
      expect(result.receipt.lessons).toEqual([]);
    }
  });

  it("always applies forgetting with the supplied usedMemoryIds", async () => {
    const reinforce = vi.fn().mockResolvedValue(true);
    const decay = vi.fn().mockResolvedValue(["pruned-1"]);
    const associate = vi.fn().mockReturnValue(true);
    const brain: BrainMemoryHandle = { reinforce, decay, associate };

    const mgr = new RuntimeContextManager(
      baseOptions({ executorHandles: { brain } })
    );

    await mgr.reviewTurn(healthyReview({ usedMemoryIds: ["mem-a", "mem-b"] }));

    expect(reinforce).toHaveBeenCalledTimes(2);
    expect(reinforce).toHaveBeenCalledWith("mem-a");
    expect(reinforce).toHaveBeenCalledWith("mem-b");
    expect(decay).toHaveBeenCalledTimes(1);
  });

  it("is deterministic: identical inputs on fresh instances produce equal decision + fok", async () => {
    const make = () => new RuntimeContextManager(baseOptions());
    const r1 = await make().reviewTurn(stuckReview());
    const r2 = await make().reviewTurn(stuckReview());

    expect(r1.decision).toEqual(r2.decision);
    expect(r1.fok).toEqual(r2.fok);
  });

  it("is fail-soft: an executor handle that throws does not throw out of reviewTurn", async () => {
    const brain: BrainMemoryHandle = {
      reinforce: vi.fn().mockRejectedValue(new Error("brain exploded")),
      decay: vi.fn().mockRejectedValue(new Error("decay exploded")),
      associate: vi.fn().mockReturnValue(true)
    };
    const mgr = new RuntimeContextManager(
      baseOptions({ executorHandles: { brain } })
    );

    const result = await mgr.reviewTurn(
      healthyReview({ usedMemoryIds: ["mem-x"] })
    );

    // No throw; a decision is still returned and forgetting failed soft (empty prune).
    expect(result.decision.action).toBe("continue");
    expect(result.forgettingReceipt.prunedIds).toEqual([]);
  });

  it("exposes the stable protocol constant", () => {
    expect(OMEGA_RUNTIME_CONTEXT_MANAGER_PROTOCOL).toBe(
      "omega-runtime-context-manager/v0"
    );
  });
});

describe("repairToolPairing — tool_use ↔ tool_result invariant (regression: deep ingest gate 400)", () => {
  it("drops an orphaned tool_result whose tool_use was evicted by the ingest gate", () => {
    const out = repairToolPairing([
      { role: "system", content: "sys" },
      { role: "tool", toolCallId: "t1", name: "bash", content: "result with no preceding tool_use" },
      { role: "user", content: "next" }
    ]);
    expect(out.some((m) => m.role === "tool")).toBe(false);
    expect(out.map((m) => m.role)).toEqual(["system", "user"]);
  });

  it("keeps an intact tool_use + tool_result pair untouched", () => {
    const out = repairToolPairing([
      { role: "assistant", content: "running", toolCalls: [{ id: "t1", name: "bash", arguments: {} }] },
      { role: "tool", toolCallId: "t1", name: "bash", content: "ok" }
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]?.toolCalls?.[0]?.id).toBe("t1");
    expect(out[1]?.role).toBe("tool");
  });

  it("demotes a tool_use assistant whose tool_result was evicted (strips toolCalls, keeps content)", () => {
    const out = repairToolPairing([
      { role: "assistant", content: "running", toolCalls: [{ id: "t1", name: "bash", arguments: {} }] },
      { role: "user", content: "no tool result followed" }
    ]);
    expect(out[0]?.toolCalls).toBeUndefined();
    expect(out[0]?.content).toBe("running");
    expect(out[0]?.role).toBe("assistant");
  });
});

// ---------------------------------------------------------------------------
// Overflow gate (engageMinTokens) — the wall-clock lever
// ---------------------------------------------------------------------------

describe("RuntimeContextManager overflow gate (engageMinTokens)", () => {
  /** A relevance judge whose `judge` we can assert was/ wasn't consulted. */
  function spyJudge() {
    const port = createRelevanceJudgeMock({
      "msg-0": { similarity: 0.95, informationValue: 0.9, reliability: 0.95, recommendation: "admit-full" }
    });
    const judge = vi.spyOn(port, "judge");
    return { port, judge };
  }

  it("BELOW threshold: passes through repair-only — ingest gate NEVER consults the judge", async () => {
    const { port, judge } = spyJudge();
    const mgr = new RuntimeContextManager(
      baseOptions({ ports: { relevanceJudge: port }, engageMinTokens: 100_000 })
    );
    // ~16 tokens of transcript — far below the 100k engagement threshold.
    const result = await mgr.assemble({
      turn: 1,
      anchor: ANCHOR,
      messages: [{ role: "user", content: "short task: print hello" }]
    });
    expect(result.engaged).toBe(false);
    expect(result.recalled).toEqual([]);
    expect(result.evictedCount).toBe(0);
    expect(judge).not.toHaveBeenCalled(); // the EXPENSIVE deep path did not run
    // Pass-through still carries a conversational message (crash-safe).
    expect(result.turnMessages.some((m) => m.role === "user" || m.role === "assistant")).toBe(true);
  });

  it("ABOVE threshold: engages the deep ingest gate (judge IS consulted)", async () => {
    const { port, judge } = spyJudge();
    const mgr = new RuntimeContextManager(
      baseOptions({ ports: { relevanceJudge: port }, engageMinTokens: 50, keepRecent: 1 })
    );
    const big = "ELF symbol table lives in the .symtab section ".repeat(40); // > 50 tokens
    const result = await mgr.assemble({
      turn: 1,
      anchor: ANCHOR,
      messages: [
        { role: "user", content: big },
        { role: "assistant", content: "ack" },
        { role: "user", content: "continue" }
      ]
    });
    expect(result.engaged).toBe(true);
    expect(judge).toHaveBeenCalled();
  });

  it("DEFAULT (no engageMinTokens): always engages — byte-identical (judge consulted, engaged true)", async () => {
    const { port, judge } = spyJudge();
    const mgr = new RuntimeContextManager(
      baseOptions({ ports: { relevanceJudge: port }, keepRecent: 1 })
    );
    const result = await mgr.assemble({
      turn: 1,
      anchor: ANCHOR,
      messages: [
        { role: "user", content: "tiny" },
        { role: "assistant", content: "ack" },
        { role: "user", content: "go" }
      ]
    });
    expect(result.engaged).toBe(true);
    expect(judge).toHaveBeenCalled();
  });

  it("reviewTurn BELOW threshold: skips the metacognition MODEL call; ABOVE: invokes it", async () => {
    const metaPort = createMetacognitionMock({});
    const assess = vi.spyOn(metaPort, "assessConfidence");
    // "always" isolates the engage gate from the trouble gate: engageMinTokens applies on top of
    // either policy.
    const mgr = new RuntimeContextManager(
      baseOptions({ metacognition: metaPort, engageMinTokens: 5_000, metacognitionTrigger: "always" })
    );
    // Below: estTokens 100 < 5000 → no model call.
    await mgr.reviewTurn(healthyReview({ estTokens: 100 }));
    expect(assess).not.toHaveBeenCalled();
    // Above: estTokens 9000 >= 5000 → model call fires.
    await mgr.reviewTurn(healthyReview({ estTokens: 9_000 }));
    expect(assess).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Full-prompt budget (promptOverheadTokens) — the model reads instructions +
// tool schemas + transcript; the budget must too (live 2026-07-04 finding:
// real prompts p90 ≈ 36k tokens while the transcript estimate peaked at ~21k).
// ---------------------------------------------------------------------------

describe("RuntimeContextManager — promptOverheadTokens (full-prompt budget)", () => {
  it("assemble engage gate counts overhead: a small transcript + big overhead ENGAGES", async () => {
    const port = createRelevanceJudgeMock({});
    const judge = vi.spyOn(port, "judge");
    const mgr = new RuntimeContextManager(
      baseOptions({ ports: { relevanceJudge: port }, engageMinTokens: 5_000, keepRecent: 1 })
    );
    const smallTranscript: Message[] = [
      { role: "user", content: "short task" },
      { role: "assistant", content: "ack" },
      { role: "user", content: "go" }
    ];
    // Transcript alone (~10 tokens) stays below the 5k gate → repair-only pass-through.
    const without = await mgr.assemble({ turn: 1, anchor: ANCHOR, messages: smallTranscript });
    expect(without.engaged).toBe(false);
    expect(judge).not.toHaveBeenCalled();
    // Same transcript + 6k tokens of instructions/tool-schema overhead → the REAL prompt
    // is over the gate, so the deep path engages.
    const withOverhead = await mgr.assemble({
      turn: 1,
      anchor: ANCHOR,
      messages: smallTranscript,
      promptOverheadTokens: 6_000
    });
    expect(withOverhead.engaged).toBe(true);
    expect(judge).toHaveBeenCalled();
  });

  it("gated pass-through reports estTokens TRANSCRIPT-ONLY (overhead traced separately)", async () => {
    const mgr = new RuntimeContextManager(baseOptions({ engageMinTokens: 100_000 }));
    const result = await mgr.assemble({
      turn: 1,
      anchor: ANCHOR,
      messages: [{ role: "user", content: "tiny" }],
      promptOverheadTokens: 9_000
    });
    expect(result.engaged).toBe(false);
    expect(result.estTokens).toBeLessThan(100); // not inflated by the 9k overhead
  });

  it("reviewTurn budget rule trips on transcript + overhead (compact fires only with overhead)", async () => {
    // windowMax 200k * 0.7 = 140k trip. Transcript 120k alone stays under; +30k overhead trips it.
    const mgr = new RuntimeContextManager(baseOptions());
    const under = await mgr.reviewTurn(healthyReview({ estTokens: 120_000 }));
    expect(under.decision.action).toBe("continue");
    const over = await mgr.reviewTurn(healthyReview({ estTokens: 120_000, promptOverheadTokens: 30_000 }));
    expect(over.decision.action).toBe("compact");
  });

  it("reviewTurn metacognition engage check counts overhead", async () => {
    const metaPort = createMetacognitionMock({});
    const assess = vi.spyOn(metaPort, "assessConfidence");
    const mgr = new RuntimeContextManager(
      baseOptions({ metacognition: metaPort, engageMinTokens: 5_000, metacognitionTrigger: "always" })
    );
    await mgr.reviewTurn(healthyReview({ estTokens: 100 }));
    expect(assess).not.toHaveBeenCalled();
    await mgr.reviewTurn(healthyReview({ estTokens: 100, promptOverheadTokens: 6_000 }));
    expect(assess).toHaveBeenCalledTimes(1);
  });

  it("DEFAULT-OFF: absent promptOverheadTokens is byte-identical to the prior math", async () => {
    const a = new RuntimeContextManager(baseOptions());
    const b = new RuntimeContextManager(baseOptions());
    const withZero = await a.reviewTurn(healthyReview({ estTokens: 120_000, promptOverheadTokens: 0 }));
    const withAbsent = await b.reviewTurn(healthyReview({ estTokens: 120_000 }));
    expect(withZero.decision).toEqual(withAbsent.decision);
    expect(withZero.fok).toBe(withAbsent.fok);
  });
});

// ---------------------------------------------------------------------------
// assemble fail-soft — the catch path must STILL enforce provider validity
// (a context-organ failure used to forward raw messages, skipping tool-pair
// repair / the conversational invariant / the goal-stack block)
// ---------------------------------------------------------------------------

describe("RuntimeContextManager.assemble — fail-soft catch path invariants", () => {
  // `recall` is invoked unguarded inside the working-memory organ, so a throwing
  // recall deterministically lands assemble() in its catch path.
  const throwingRecall = (): readonly string[] => {
    throw new Error("recall store unavailable");
  };

  /** A transcript whose tail is an ORPHANED tool result (its tool_use is absent). */
  const brokenToolPairMessages: Message[] = [
    { role: "user", content: "fix the bug" },
    { role: "tool", content: "orphaned result", toolCallId: "missing-tool-use" } as Message
  ];

  it("repairs orphaned tool pairs even when the context organ throws", async () => {
    const mgr = new RuntimeContextManager(baseOptions());
    const result = await mgr.assemble({
      turn: 1,
      anchor: ANCHOR,
      messages: brokenToolPairMessages,
      recall: throwingRecall
    });
    // The orphaned tool result was dropped (provider-validity), not forwarded raw.
    expect(result.turnMessages.some((m) => m.role === "tool")).toBe(false);
    // The conversational invariant still holds.
    expect(result.turnMessages.some((m) => m.role === "user" || m.role === "assistant")).toBe(true);
  });

  it("still renders the goal-stack block on the catch path", async () => {
    const { GoalStack } = await import("./goal-stack.js");
    const gs = new GoalStack();
    gs.push({ goal: "trace the segfault", turn: 0 });
    const mgr = new RuntimeContextManager(baseOptions({ goalStack: gs }));
    const result = await mgr.assemble({
      turn: 1,
      anchor: ANCHOR,
      messages: [{ role: "user", content: "go" }],
      recall: throwingRecall
    });
    const text = result.turnMessages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    expect(text).toContain("[GOAL STACK — 1 open]");
    expect(text).toContain("trace the segfault");
  });

  it("a throwing goalStack.render never escapes assemble (block skipped, assemble proceeds)", async () => {
    const explosive = {
      render: () => {
        throw new Error("broken stack");
      }
    } as unknown as import("./goal-stack.js").GoalStack;
    const mgr = new RuntimeContextManager(baseOptions({ goalStack: explosive }));
    const result = await mgr.assemble({
      turn: 1,
      anchor: ANCHOR,
      messages: [{ role: "user", content: "go" }]
    });
    expect(result.turnMessages.some((m) => m.role === "user" || m.role === "assistant")).toBe(true);
    const text = result.turnMessages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    expect(text).not.toContain("[GOAL STACK");
  });

  it("catch path reports engaged:false (an organ failure must not read as a healthy deep turn)", async () => {
    const mgr = new RuntimeContextManager(baseOptions());
    const result = await mgr.assemble({
      turn: 1,
      anchor: ANCHOR,
      messages: [{ role: "user", content: "go" }],
      recall: throwingRecall
    });
    expect(result.engaged).toBe(false);
  });

  it("a circular event payload in the transcript never escapes assemble (engage gate configured)", async () => {
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    const withEvent: Message = {
      role: "user",
      content: [{ type: "event", payload: circular }] as unknown as Message["content"]
    } as Message;
    // engageMinTokens forces estimateTranscriptTokens (messageText → JSON.stringify(payload))
    // to run on the circular payload — the guarded stringify must degrade, not throw.
    const mgr = new RuntimeContextManager(baseOptions({ engageMinTokens: 100_000 }));
    const result = await mgr.assemble({ turn: 1, anchor: ANCHOR, messages: [withEvent] });
    expect(result.turnMessages.length).toBeGreaterThan(0);
  });

  it("ensureConversational never restores an assistant with dangling toolCalls (the live-repro class)", async () => {
    // ENGAGED path repro (reviewer-confirmed): a reject-all judge with keepRecent 0 evicts
    // every candidate, so the assembled context has NO conversational message and the
    // restore branch fires. The most recent user/assistant in the ORIGINAL input is an
    // assistant tool_use — restoring it verbatim would append a tool_use with no following
    // tool_result (provider 400). The fix demotes it to plain assistant content.
    const rejectAll = createRelevanceJudgeMock({});
    const mgr = new RuntimeContextManager(
      baseOptions({ ports: { relevanceJudge: rejectAll }, keepRecent: 0 })
    );
    const messages: Message[] = [
      { role: "user", content: "old instruction" },
      { role: "assistant", content: "running the tool", toolCalls: [{ id: "t9", name: "run", arguments: {} }] },
      { role: "tool", content: "result", toolCallId: "t9" } as Message
    ];
    const result = await mgr.assemble({ turn: 1, anchor: ANCHOR, messages });
    // Invariant: no assistant in the output carries toolCalls without its tool_result
    // immediately following (the dangling-tool_use 400 class).
    for (let i = 0; i < result.turnMessages.length; i += 1) {
      const m = result.turnMessages[i]!;
      if (m.role === "assistant" && (m.toolCalls?.length ?? 0) > 0) {
        expect(result.turnMessages[i + 1]?.role).toBe("tool");
      }
    }
    // And the conversational invariant still holds.
    expect(result.turnMessages.some((m) => m.role === "user" || m.role === "assistant")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Goal-stack block in the budget — the block is real prompt content the model
// reads; it must be counted by the engage gate and the review-side budget rule.
// ---------------------------------------------------------------------------

describe("RuntimeContextManager — goal-stack block counted in budgets", () => {
  async function stackWithBigGoal(): Promise<import("./goal-stack.js").GoalStack> {
    const { GoalStack } = await import("./goal-stack.js");
    const gs = new GoalStack();
    gs.push({ goal: "x".repeat(480), turn: 0 }); // block ≈ 480+ chars ≈ 120+ tokens
    return gs;
  }

  it("assemble engage gate counts the goal block", async () => {
    const gs = await stackWithBigGoal();
    const smallTranscript: Message[] = [{ role: "user", content: "go" }];
    // Gate at 100 tokens: transcript alone (~5 tokens) stays below; with the ~130-token
    // goal block counted the real request is over the gate and the deep path engages.
    const without = new RuntimeContextManager(baseOptions({ engageMinTokens: 100 }));
    const gated = await without.assemble({ turn: 1, anchor: ANCHOR, messages: smallTranscript });
    expect(gated.engaged).toBe(false);
    const withStack = new RuntimeContextManager(baseOptions({ engageMinTokens: 100, goalStack: gs }));
    const engaged = await withStack.assemble({ turn: 1, anchor: ANCHOR, messages: smallTranscript });
    expect(engaged.engaged).toBe(true);
  });

  it("reviewTurn budget rule counts the goal block", async () => {
    const gs = await stackWithBigGoal();
    // windowMax 1000 * 0.7 = 700-token trip. estTokens 650 alone stays under; the
    // ~130-token goal block pushes the total over ⇒ compact fires only with the stack.
    const bare = new RuntimeContextManager(baseOptions({ windowMax: 1_000 }));
    const under = await bare.reviewTurn(healthyReview({ estTokens: 650 }));
    expect(under.decision.action).toBe("continue");
    const withStack = new RuntimeContextManager(baseOptions({ windowMax: 1_000, goalStack: gs }));
    const over = await withStack.reviewTurn(healthyReview({ estTokens: 650 }));
    expect(over.decision.action).toBe("compact");
  });
});

// ---------------------------------------------------------------------------
// reviewTurn — organized compaction (DEFAULT-OFF transcriptSummarizer lever)
// ---------------------------------------------------------------------------

describe("RuntimeContextManager.reviewTurn — organized compaction", () => {
  // A review that trips Rule 1 (budget) → decision.action === "compact".
  // estTokens/windowMax = 150k/200k = 0.75 >= compactAtTokenFraction (0.7).
  function compactReview(overrides: Partial<ContextReviewInput> = {}): ContextReviewInput {
    const body: Message[] = Array.from({ length: 20 }, (_, i) =>
      i % 2 === 0
        ? { role: "user", content: `turn ${i} request OLDBODY_${i}` }
        : { role: "assistant", content: `turn ${i} reply OLDBODY_${i}` }
    );
    return healthyReview({
      messages: [{ role: "system", content: "SYS PROMPT" }, ...body],
      estTokens: 150_000,
      ...overrides
    });
  }

  it("DEFAULT-OFF: no transcriptSummarizer → 'compact' decided but messages NOT rewritten", async () => {
    const mgr = new RuntimeContextManager(baseOptions());
    const result = await mgr.reviewTurn(compactReview());
    expect(result.decision.action).toBe("compact");
    expect(result.compactedMessages).toBeUndefined(); // byte-identical no-op when off
  });

  it("with a summarizer: rewrites into [anchor] + [PROGRESS SUMMARY] + [recent], shrinking the transcript", async () => {
    const summarize = vi.fn(async () => "did A; verified B; next C");
    const mgr = new RuntimeContextManager(
      baseOptions({ transcriptSummarizer: summarize, compactionKeepRecent: 4 })
    );
    const review = compactReview();
    const result = await mgr.reviewTurn(review);

    expect(result.decision.action).toBe("compact");
    expect(summarize).toHaveBeenCalledTimes(1);
    const out = result.compactedMessages!;
    expect(out).toBeTruthy();
    // anchor preserved at the front
    expect(out[0]).toEqual({ role: "system", content: "SYS PROMPT" });
    // a PROGRESS SUMMARY user message carrying the model summary follows the anchor
    expect(out[1]!.role).toBe("user");
    expect(String(out[1]!.content)).toContain("did A; verified B; next C");
    // the last raw turns are retained verbatim (recency preserved)
    expect(out[out.length - 1]).toEqual(review.messages[review.messages.length - 1]);
    // the rewrite actually shrank the transcript
    expect(out.length).toBeLessThan(review.messages.length);
    // older bodies were folded away (not kept verbatim)
    expect(JSON.stringify(out)).not.toContain("OLDBODY_0");
  });

  it("fail-soft: a throwing summarizer leaves messages untouched (no compactedMessages)", async () => {
    const summarize = vi.fn(async () => {
      throw new Error("summarizer boom");
    });
    const mgr = new RuntimeContextManager(baseOptions({ transcriptSummarizer: summarize }));
    const result = await mgr.reviewTurn(compactReview());
    expect(result.decision.action).toBe("compact"); // decision intact (not flipped to continue)
    expect(result.compactedMessages).toBeUndefined(); // degrade to no compaction
  });

  it("fail-soft: an empty summary leaves messages untouched", async () => {
    const summarize = vi.fn(async () => "   ");
    const mgr = new RuntimeContextManager(baseOptions({ transcriptSummarizer: summarize }));
    const result = await mgr.reviewTurn(compactReview());
    expect(result.compactedMessages).toBeUndefined();
  });

  it("no-op when there is nothing older to summarize (body fits in keepRecent)", async () => {
    const summarize = vi.fn(async () => "summary");
    const mgr = new RuntimeContextManager(
      baseOptions({ transcriptSummarizer: summarize, compactionKeepRecent: 8 })
    );
    // Only 2 body messages → all within keepRecent → toSummarize empty.
    const result = await mgr.reviewTurn(
      compactReview({
        messages: [
          { role: "system", content: "SYS" },
          { role: "user", content: "only request" },
          { role: "assistant", content: "only reply" }
        ]
      })
    );
    expect(summarize).not.toHaveBeenCalled();
    expect(result.compactedMessages).toBeUndefined();
  });

  it("threads recalledMemoryPointers into the PROGRESS SUMMARY's durable-memory block", async () => {
    const mgr = new RuntimeContextManager(
      baseOptions({ transcriptSummarizer: async () => "did A", compactionKeepRecent: 2 })
    );
    const result = await mgr.reviewTurn(
      compactReview({ recalledMemoryPointers: ["mem:abc — the .symtab fact", "block:xyz"] })
    );
    const summaryMsg = result.compactedMessages![1]!;
    expect(String(summaryMsg.content)).toContain("DURABLE MEMORY");
    expect(String(summaryMsg.content)).toContain("mem:abc — the .symtab fact");
    expect(String(summaryMsg.content)).toContain("block:xyz");
  });

  // CAVEAT (b): the injected PROGRESS SUMMARY must survive the NEXT turn's relevance-ingest gate.
  // Proven end-to-end across the two files: reviewTurn (context-budget stamps the pin flag) →
  // the following assemble pins it out of the gate's candidate stream. A reject-all judge means
  // the ONLY way the summary survives is the pin; a flag-stripped control proves the pin saved it.
  it("retains the pinned PROGRESS SUMMARY after a following turn under a reject-all ingest gate", async () => {
    const SUMMARY_TEXT = "did A; verified B; next C";
    const mgr = new RuntimeContextManager(
      baseOptions({
        transcriptSummarizer: async () => SUMMARY_TEXT,
        compactionKeepRecent: 2,
        // A reject-all judge (mock fail-closed-rejects unknown ids): the only way the summary
        // survives the deep ingest gate is the pin pulling it out before the gate runs.
        ports: { relevanceJudge: createRelevanceJudgeMock({}) },
        keepRecent: 1
      })
    );

    // 1. Produce the REAL compacted transcript (the pin flag is stamped by assembleOrganizedContext).
    const review = await mgr.reviewTurn(compactReview());
    const compacted = review.compactedMessages!;
    expect(compacted).toBeTruthy();
    expect(String(compacted[1]!.content)).toContain(SUMMARY_TEXT); // summary pinned right after the anchor

    // 2. The FOLLOWING turn's assemble runs the deep gate; the pinned summary still survives verbatim.
    const next = await mgr.assemble({ turn: 2, anchor: ANCHOR, messages: compacted });
    const joined = next.turnMessages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    expect(joined).toContain(SUMMARY_TEXT);

    // 3. CONTROL: strip the pin flag → the summary is candidate-0 → rejected by the gate → gone.
    //    This is what proves the PIN (not recency) carried it through.
    const unpinned: Message[] = compacted.map((m, i) => (i === 1 ? { role: m.role, content: m.content } : m));
    const ctrl = await mgr.assemble({ turn: 2, anchor: ANCHOR, messages: unpinned });
    const ctrlJoined = ctrl.turnMessages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    expect(ctrlJoined).not.toContain(SUMMARY_TEXT);
  });
});

import { describe, expect, it } from "vitest";
import {
  DEFAULT_METACOGNITION_TIMEOUT_MS,
  consultMetacognition,
  metacognitionTrouble,
  type MetacognitionTroubleSignals
} from "./metacognition-gate.js";
import type { MetacognitionPort } from "./metacognition-port.js";
import type { OmegaContextRotSignal } from "./types.js";

const HEALTHY: MetacognitionTroubleSignals = {
  repeatCount: 1,
  repeatedToolKey: "read_file:{\"path\":\"a.ts\"}",
  turnsSinceCoreProgress: 0,
  totalEstTokens: 20_000,
  windowMax: 180_000,
  rotSignals: []
};

function rot(disposition: OmegaContextRotSignal["disposition"]): OmegaContextRotSignal {
  return {
    protocol: "omega-context-rot-signal/v0",
    kind: "empty_result_consumed",
    toolCallId: "call_1",
    toolName: "grep",
    turn: 3,
    disposition,
    detail: "empty result consumed as evidence"
  };
}

describe("metacognitionTrouble — cheap signals that justify a model FOK call", () => {
  it("a healthy turn is not trouble (no model call)", () => {
    expect(metacognitionTrouble(HEALTHY, undefined)).toBeUndefined();
  });

  it("two consecutive identical tool-call turns are trouble", () => {
    expect(metacognitionTrouble({ ...HEALTHY, repeatCount: 2 }, undefined)).toContain("repeat");
  });

  it("a repeat count without a repeated key is not fixation", () => {
    const { repeatedToolKey: _dropped, ...rest } = HEALTHY;
    expect(metacognitionTrouble({ ...rest, repeatCount: 5 }, undefined)).toBeUndefined();
  });

  it("three turns without new progress are trouble; two are not", () => {
    expect(metacognitionTrouble({ ...HEALTHY, turnsSinceCoreProgress: 2 }, undefined)).toBeUndefined();
    expect(metacognitionTrouble({ ...HEALTHY, turnsSinceCoreProgress: 3 }, undefined)).toContain("stall");
  });

  it("token pressure at 60% of the window is trouble", () => {
    expect(metacognitionTrouble({ ...HEALTHY, totalEstTokens: 107_000 }, undefined)).toBeUndefined();
    expect(metacognitionTrouble({ ...HEALTHY, totalEstTokens: 108_000 }, undefined)).toContain("token pressure");
  });

  it("a logged-only rot signal is not trouble; a pause or halt is", () => {
    expect(metacognitionTrouble({ ...HEALTHY, rotSignals: [rot("continue_logged")] }, undefined)).toBeUndefined();
    expect(metacognitionTrouble({ ...HEALTHY, rotSignals: [rot("pause")] }, undefined)).toContain("rot");
  });

  it("an armed Rule 5 with the proxy FOK under its threshold is trouble; unarmed or above it is not", () => {
    // Nothing recalled: the proxy FOK is 0, and Rule 5a would escalate on it without the model.
    expect(metacognitionTrouble({ ...HEALTHY, lowConfidence: 0.3, recallCoverage: 0 }, undefined)).toContain(
      "low proxy FOK"
    );
    // Same proxy, Rule 5 unarmed: the model FOK cannot change any decision, so no call.
    expect(metacognitionTrouble({ ...HEALTHY, recallCoverage: 0 }, undefined)).toBeUndefined();
    expect(metacognitionTrouble({ ...HEALTHY, lowConfidence: 0.3 }, undefined)).toBeUndefined();
    // Armed, but the proxy (mean of recall and dual-process agreement) clears the threshold.
    expect(metacognitionTrouble({ ...HEALTHY, lowConfidence: 0.3, recallCoverage: 0.3 }, undefined)).toBeUndefined();
    expect(
      metacognitionTrouble({ ...HEALTHY, lowConfidence: 0.3, recallCoverage: 0, dualProcessAgreement: 0.8 }, undefined)
    ).toBeUndefined();
  });

  it("honours a custom policy and the explicit always opt-out", () => {
    expect(metacognitionTrouble({ ...HEALTHY, repeatCount: 2 }, { repeatCount: 3 })).toBeUndefined();
    expect(metacognitionTrouble({ ...HEALTHY, turnsSinceCoreProgress: 1 }, { turnsSinceProgress: 1 })).toContain("stall");
    expect(metacognitionTrouble(HEALTHY, "always")).toBe("policy: always");
  });
});

describe("consultMetacognition — bounded wait, fail-soft, cancellation-honest", () => {
  const context = { admitted: ["tool read_file: ok"], lastAction: "read_file" };

  it("returns the model assessment and hands the port its own linked signal", async () => {
    let seen: AbortSignal | undefined;
    const port: MetacognitionPort = {
      id: "ok",
      async assessConfidence(_goal, ctx) {
        seen = ctx.signal;
        return { confidence: 0.7, rationale: "fine" };
      }
    };
    const run = new AbortController();
    await expect(consultMetacognition(port, "goal", context, { signal: run.signal })).resolves.toEqual({
      kind: "model",
      assessment: { confidence: 0.7, rationale: "fine" }
    });
    expect(seen).toBeDefined();
    expect(seen?.aborted).toBe(false);
  });

  it("times out a hanging port, aborts its call, and reports timeout (proxy fallback)", async () => {
    let seen: AbortSignal | undefined;
    const port: MetacognitionPort = {
      id: "hang",
      assessConfidence(_goal, ctx) {
        seen = ctx.signal;
        return new Promise(() => undefined);
      }
    };
    await expect(consultMetacognition(port, "goal", context, { timeoutMs: 20 })).resolves.toEqual({ kind: "timeout" });
    expect(seen?.aborted).toBe(true);
    expect((seen?.reason as Error).name).toBe("TimeoutError");
  });

  it("an ordinary port failure is error, not a thrown turn", async () => {
    const port: MetacognitionPort = {
      id: "boom",
      async assessConfidence() {
        throw new Error("provider 500");
      }
    };
    await expect(consultMetacognition(port, "goal", context, {})).resolves.toEqual({ kind: "error" });
  });

  it("run cancellation aborts the monitor call and rethrows the run's original reason", async () => {
    let seen: AbortSignal | undefined;
    let started!: () => void;
    const onStart = new Promise<void>((resolve) => { started = resolve; });
    const port: MetacognitionPort = {
      id: "slow",
      assessConfidence(_goal, ctx) {
        seen = ctx.signal;
        started();
        return new Promise(() => undefined);
      }
    };
    const run = new AbortController();
    const failure = new Error("user pressed Esc");
    const pending = consultMetacognition(port, "goal", context, { signal: run.signal, timeoutMs: 60_000 });
    await onStart;
    run.abort(failure);
    await expect(pending).rejects.toBe(failure);
    expect(seen?.aborted).toBe(true);
    expect(seen?.reason).toBe(failure);
  });

  it("refuses an already-cancelled run without calling the port", async () => {
    let calls = 0;
    const port: MetacognitionPort = {
      id: "never",
      async assessConfidence() {
        calls += 1;
        return { confidence: 1, rationale: "unused" };
      }
    };
    const run = new AbortController();
    const failure = new Error("gone");
    run.abort(failure);
    await expect(consultMetacognition(port, "goal", context, { signal: run.signal })).rejects.toBe(failure);
    expect(calls).toBe(0);
  });

  it("a non-positive or non-finite timeout uses the default rather than disabling the bound", async () => {
    expect(DEFAULT_METACOGNITION_TIMEOUT_MS).toBeGreaterThan(0);
    const port: MetacognitionPort = { id: "fast", async assessConfidence() { return { confidence: 0.5, rationale: "ok" }; } };
    await expect(consultMetacognition(port, "goal", context, { timeoutMs: 0 })).resolves.toMatchObject({ kind: "model" });
    await expect(consultMetacognition(port, "goal", context, { timeoutMs: Number.POSITIVE_INFINITY })).resolves.toMatchObject({ kind: "model" });
  });
});

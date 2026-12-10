import { describe, expect, it } from "vitest";
import {
  OMEGA_TB_AGENT_TELEMETRY_PROTOCOL,
  analyzeTbTrajectory,
  type TbComponentEvent,
  type TbDiagnosis
} from "./tb-agent-telemetry.js";
import {
  OMEGA_TB_FAILURE_CLASSIFIER_PROTOCOL,
  TB_FAILURE_MODES,
  classifyTbRun,
  classifyTbRunFromDiagnosisOnly,
  summarizeTbFailureModes,
  type TbFailureMode,
  type TbRunSignals
} from "./tb-failure-classifier.js";

// A minimal failed diagnosis (the classifier embeds it verbatim; content is incidental here).
function diag(taskId = "t", resolved = false): TbDiagnosis {
  return {
    taskId,
    resolved,
    trajectory: [],
    summary: resolved ? "resolved" : "failed",
    protocol: OMEGA_TB_AGENT_TELEMETRY_PROTOCOL
  };
}

// Signals builder with sane defaults; override per case.
function sig(over: Partial<TbRunSignals>): TbRunSignals {
  return {
    taskId: "t",
    rewardPresent: true,
    reward: 0,
    turnCap: 40,
    hasAttempt0Trace: true,
    hasCodeWorkerContent: true,
    ...over
  };
}

describe("classifyTbRun — failure-mode ladder", () => {
  it("turn_cap_exhausted: real make-mips signals → budget lever, adaptive-eligible", () => {
    const c = classifyTbRun(
      sig({ taskId: "make-mips-interpreter", reward: 0, attempt0Turns: 40, turnCap: 40, proofGateStatus: "missing", finalContentDoneClaim: false }),
      diag("make-mips-interpreter")
    );
    expect(c.mode).toBe("turn_cap_exhausted");
    expect(c.prescription.lever).toBe("budget");
    expect(c.prescription.adaptiveContinuationEligible).toBe(true);
    expect(c.confidence).toBe("high");
  });

  it("wrong_solution_early_stop: below cap with a done-claim → model-side, NOT adaptive-eligible", () => {
    const c = classifyTbRun(
      sig({ reward: 0, attempt0Turns: 11, turnCap: 40, proofGateStatus: "failed", proofGatePassed: false, finalContentDoneClaim: true }),
      diag()
    );
    expect(c.mode).toBe("wrong_solution_early_stop");
    expect(c.prescription.lever).toBe("model_side");
    expect(c.prescription.adaptiveContinuationEligible).toBe(false);
  });

  it("gate_passed_grader_failed: proof verified+passed but reward 0 → verification_gate (checked before early-stop)", () => {
    const c = classifyTbRun(
      sig({ reward: 0, attempt0Turns: 11, turnCap: 40, proofGateStatus: "verified", proofGatePassed: true, finalContentDoneClaim: true }),
      diag()
    );
    expect(c.mode).toBe("gate_passed_grader_failed");
    expect(c.mode).not.toBe("wrong_solution_early_stop");
    expect(c.prescription.lever).toBe("verification_gate");
    expect(c.prescription.adaptiveContinuationEligible).toBe(false);
  });

  it("genuine_pass: reward 1.0 at the cap still passes (a cap-hit does not disqualify)", () => {
    const c = classifyTbRun(sig({ rewardPresent: true, reward: 1.0, attempt0Turns: 40, turnCap: 40 }), diag("p", true));
    expect(c.mode).toBe("genuine_pass");
    expect(c.resolved).toBe(true);
    expect(c.prescription.lever).toBe("none");
  });

  it("crash_or_timeout: bridgeTimedOut beats everything (even with turns==cap present)", () => {
    const c = classifyTbRun(sig({ reward: 0, attempt0Turns: 40, turnCap: 40, bridgeTimedOut: true }), diag());
    expect(c.mode).toBe("crash_or_timeout");
    expect(c.prescription.lever).toBe("infra");
  });

  it("crash_or_timeout: no trace AND no content → low confidence (hung worker)", () => {
    const c = classifyTbRun(
      sig({ rewardPresent: false, reward: undefined, hasAttempt0Trace: false, hasCodeWorkerContent: false }),
      diag()
    );
    expect(c.mode).toBe("crash_or_timeout");
    expect(c.confidence).toBe("low");
  });

  it("looping_no_progress: only with explicit sha evidence; otherwise turn_cap_exhausted", () => {
    const base = sig({ reward: 0, attempt0Turns: 40, turnCap: 40, proofGateStatus: "missing", finalContentDoneClaim: false });
    const looping = classifyTbRun(
      { ...base, tailCommandShaRun: ["aaa", "aaa", "aaa"], perAttemptMissingFieldCounts: [4, 4, 4], perAttemptCommandDeltas: [2, 0, 0] },
      diag()
    );
    expect(looping.mode).toBe("looping_no_progress");
    expect(looping.prescription.adaptiveContinuationEligible).toBe(false);
    // Identical case WITHOUT the sha ledger must fold into turn_cap_exhausted (honest residual).
    const noSha = classifyTbRun(base, diag());
    expect(noSha.mode).toBe("turn_cap_exhausted");
  });

  it("unclassified: fail grade but no attempt-0 turn count while a trace was expected", () => {
    const c = classifyTbRun(sig({ reward: 0, attempt0Turns: undefined, hasAttempt0Trace: true }), diag());
    expect(c.mode).toBe("unclassified");
    expect(c.confidence).toBe("low");
  });

  it("determinism: structurally-equal inputs yield toEqual-equal outputs", () => {
    const s = sig({ reward: 0, attempt0Turns: 40, turnCap: 40, proofGateStatus: "missing" });
    expect(classifyTbRun(s, diag())).toEqual(classifyTbRun(sig({ reward: 0, attempt0Turns: 40, turnCap: 40, proofGateStatus: "missing" }), diag()));
  });

  it("composes TbDiagnosis: the embedded diagnosis is the EXACT one passed in (rootCause preserved)", () => {
    const events: TbComponentEvent[] = [
      { component: "agent_loop", phase: "done", outcome: "ok", taskId: "x", atMs: 0 },
      { component: "verification", phase: "done", outcome: "fail", taskId: "x", atMs: 1 }
    ];
    const d = analyzeTbTrajectory(events, false);
    expect(d.rootCauseComponent).toBe("agent_loop"); // sanity: gate symptom re-attributed
    const c = classifyTbRun(sig({ taskId: "x", reward: 0, attempt0Turns: 40, turnCap: 40, proofGateStatus: "missing" }), d);
    expect(c.diagnosis).toBe(d); // same reference — wrapped, not re-derived
    expect(c.diagnosis.rootCauseComponent).toBe("agent_loop");
  });

  it("classifyTbRunFromDiagnosisOnly: synthesizes a diagnosis whose resolved tracks reward>=1", () => {
    const passOnly = classifyTbRunFromDiagnosisOnly(sig({ rewardPresent: true, reward: 1.0, attempt0Turns: 7 }));
    expect(passOnly.resolved).toBe(true);
    expect(passOnly.mode).toBe("genuine_pass");
    const failOnly = classifyTbRunFromDiagnosisOnly(sig({ rewardPresent: true, reward: 0, attempt0Turns: 40, turnCap: 40, proofGateStatus: "missing" }));
    expect(failOnly.resolved).toBe(false);
    expect(failOnly.mode).toBe("turn_cap_exhausted");
  });
});

describe("summarizeTbFailureModes", () => {
  it("zero-filled histogram whose counts sum to input length", () => {
    const cs = [
      classifyTbRun(sig({ reward: 1.0, rewardPresent: true }), diag("a", true)),
      classifyTbRun(sig({ reward: 0, attempt0Turns: 40, turnCap: 40, proofGateStatus: "missing" }), diag("b"))
    ];
    const h = summarizeTbFailureModes(cs);
    for (const mode of TB_FAILURE_MODES) expect(typeof h[mode]).toBe("number"); // every key present
    const sum = (Object.values(h) as number[]).reduce((a, b) => a + b, 0);
    expect(sum).toBe(cs.length);
  });

  it("corpus distribution: reproduces the real 29/10/11/1/3 taxonomy counts", () => {
    const cs: ReturnType<typeof classifyTbRun>[] = [];
    const push = (n: number, s: Partial<TbRunSignals>, resolved = false) => {
      for (let i = 0; i < n; i += 1) cs.push(classifyTbRun(sig(s), diag(`x${i}`, resolved)));
    };
    push(29, { rewardPresent: true, reward: 1.0 }, true); // genuine_pass
    push(10, { reward: 0, attempt0Turns: 40, turnCap: 40, proofGateStatus: "missing", finalContentDoneClaim: false }); // turn_cap
    push(11, { reward: 0, attempt0Turns: 11, turnCap: 40, proofGateStatus: "failed", proofGatePassed: false, finalContentDoneClaim: true }); // early-stop
    push(1, { reward: 0, attempt0Turns: 11, turnCap: 40, proofGateStatus: "verified", proofGatePassed: true }); // gate-passed
    push(3, { rewardPresent: false, reward: undefined, hasAttempt0Trace: false, hasCodeWorkerContent: false }); // crash
    const h = summarizeTbFailureModes(cs);
    expect(h.genuine_pass).toBe(29);
    expect(h.turn_cap_exhausted).toBe(10);
    expect(h.wrong_solution_early_stop).toBe(11);
    expect(h.gate_passed_grader_failed).toBe(1);
    expect(h.crash_or_timeout).toBe(3);
    expect(h.looping_no_progress).toBe(0);
  });
});

describe("protocol", () => {
  it("stamps the classifier protocol constant", () => {
    const c = classifyTbRun(sig({ reward: 0, attempt0Turns: 40, turnCap: 40, proofGateStatus: "missing" }), diag());
    expect(c.protocol).toBe(OMEGA_TB_FAILURE_CLASSIFIER_PROTOCOL);
  });
});

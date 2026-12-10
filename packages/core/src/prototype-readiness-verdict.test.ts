import { describe, expect, it } from "vitest";
import { omegaNoUiPrototypeHandoffVerdict } from "./prototype-readiness-verdict.js";

const noOpenCommands = {
  requiredExecutableOpenCommandCount: 0,
  requiredPlaceholderOpenCommandCount: 0
} as const;

describe("no-UI prototype handoff verdict", () => {
  it("stays blocked when readiness is blocked even though the producer plan is ready", () => {
    const verdict = omegaNoUiPrototypeHandoffVerdict({
      readinessStatus: "blocked",
      readinessReady: false,
      planStatus: "ready",
      planReady: true,
      integrityBlockers: [],
      readinessBlockers: ["proof_release_evidence: Missing release-importable delegated_work_artifact evidence."],
      ...noOpenCommands
    });

    expect(verdict.status).toBe("blocked");
    expect(verdict.ready).toBe(false);
    expect(verdict.handoffAction).toBe("inspect_readiness_blockers");
    expect(verdict.blockerCount).toBe(1);
    expect(verdict.readinessValid).toBe(true);
  });

  it("reports release_ready only when readiness and the plan both agree", () => {
    const verdict = omegaNoUiPrototypeHandoffVerdict({
      readinessStatus: "ready",
      readinessReady: true,
      planStatus: "ready",
      planReady: true,
      integrityBlockers: [],
      readinessBlockers: [],
      ...noOpenCommands
    });

    expect(verdict.status).toBe("ready");
    expect(verdict.ready).toBe(true);
    expect(verdict.handoffAction).toBe("release_ready");
    expect(verdict.blockers).toEqual([]);
  });

  it("inspects integrity blockers before anything is executed", () => {
    const verdict = omegaNoUiPrototypeHandoffVerdict({
      readinessStatus: "ready",
      readinessReady: true,
      planStatus: "ready",
      planReady: true,
      integrityBlockers: ["artifact_producer_plan: next.artifactProducerPlan does not match declared gate state."],
      readinessBlockers: [],
      requiredExecutableOpenCommandCount: 3,
      requiredPlaceholderOpenCommandCount: 0
    });

    expect(verdict.readinessValid).toBe(false);
    expect(verdict.status).toBe("blocked");
    expect(verdict.handoffAction).toBe("inspect_integrity_blockers");
  });

  it("runs the next producer command before reporting readiness blockers", () => {
    const verdict = omegaNoUiPrototypeHandoffVerdict({
      readinessStatus: "blocked",
      readinessReady: false,
      planStatus: "blocked",
      planReady: false,
      integrityBlockers: [],
      readinessBlockers: ["code_worker_proof: Missing proof."],
      requiredExecutableOpenCommandCount: 2,
      requiredPlaceholderOpenCommandCount: 1
    });

    expect(verdict.handoffAction).toBe("run_next_executable_command");
    expect(verdict.ready).toBe(false);
    expect(verdict.status).toBe("blocked");
  });

  it("resolves placeholders when no executable command is open", () => {
    const verdict = omegaNoUiPrototypeHandoffVerdict({
      readinessStatus: "attention_required",
      readinessReady: false,
      planStatus: "attention_required",
      planReady: false,
      integrityBlockers: [],
      readinessBlockers: [],
      requiredExecutableOpenCommandCount: 0,
      requiredPlaceholderOpenCommandCount: 2
    });

    expect(verdict.handoffAction).toBe("resolve_command_placeholders");
    expect(verdict.status).toBe("attention_required");
    expect(verdict.ready).toBe(false);
  });

  it("never reports ready while any blocker stands", () => {
    const verdict = omegaNoUiPrototypeHandoffVerdict({
      readinessStatus: "ready",
      readinessReady: true,
      planStatus: "ready",
      planReady: true,
      integrityBlockers: [],
      readinessBlockers: ["late_gate: something regressed"],
      ...noOpenCommands
    });

    expect(verdict.ready).toBe(false);
    expect(verdict.status).toBe("blocked");
    expect(verdict.handoffAction).toBe("inspect_readiness_blockers");
  });

  it("deduplicates blockers and reports them integrity-first", () => {
    const verdict = omegaNoUiPrototypeHandoffVerdict({
      readinessStatus: "blocked",
      readinessReady: false,
      planStatus: "ready",
      planReady: true,
      integrityBlockers: ["a"],
      readinessBlockers: ["a", "b"],
      ...noOpenCommands
    });

    expect(verdict.blockers).toEqual(["a", "b"]);
    expect(verdict.blockerCount).toBe(2);
  });
});

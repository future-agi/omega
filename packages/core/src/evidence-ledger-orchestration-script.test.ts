import { describe, expect, it } from "vitest";
import { createEvidenceLedger, sourceDiversityGate } from "./evidence-ledger.js";

const SCRIPT = "return { count: 20, sum: 639, last: 71 };";
const RUN = {
  protocol: "omega-orchestration-script-run/v0",
  communicationBoundary: "untrusted-inter-agent-artifact",
  runId: "osr-aaaaaaaaaaaaaaaa",
  attempt: 1,
  counts: { requested: 0, replayed: 0, launched: 0, succeeded: 0, failed: 0, running: 0, queued: 0 },
  logs: [],
};
const DONE = {
  ...RUN,
  ok: true,
  status: "done",
  result: { count: 20, sum: 639, last: 71 },
};
const PAUSED = { ...RUN, ok: false, status: "paused" };

function notedLedger(): ReturnType<typeof createEvidenceLedger> {
  const ledger = createEvidenceLedger();
  ledger.noteToolCall({ id: "script-1", name: "run_orchestration_script", args: { script: SCRIPT } });
  return ledger;
}

function result(content: unknown, ok = true, id = "script-1") {
  return { id, name: "run_orchestration_script", ok, content };
}

describe("evidence ledger orchestration-script compute observation", () => {
  it("observes a matched successful zero-lane script without certifying it", () => {
    const ledger = notedLedger();
    ledger.noteToolResult(result(DONE));
    expect(ledger.snapshot()).toMatchObject({
      computeObserved: true,
      certifiedRecomputeEvidence: false,
      recomputeEvidence: false,
      distinctOrigins: 0,
    });
  });

  const rejectedResults: Array<[label: string, content: unknown, runtimeOk?: boolean]> = [
    ["failed envelope", { ...DONE, ok: false, status: "failed", error: "script failed" }],
    ["paused envelope", PAUSED],
    ["cancelled pause", { ...PAUSED, reason: "cancelled" }],
    ["orchestration_scripts_off", { ok: false, status: "refused", reason: "orchestration_scripts_off" }],
    ["script_not_approved", { ok: false, status: "refused", reason: "script_not_approved" }],
    ["script_refused", { ok: false, protocol: "omega-orchestration-script-run/v0", status: "refused", reason: "script_refused" }],
    ["args_too_large", { ok: false, status: "refused", reason: "args_too_large" }],
    ["agent_roster_unavailable", { ok: false, status: "refused", reason: "agent_roster_unavailable" }],
    ["script_too_large", { ok: false, status: "refused", reason: "script_too_large" }],
    ["script_not_well_formed", { ok: false, status: "refused", reason: "script_not_well_formed" }],
    ...["approval_revoked", "fresh_approval_required", "run_locked", "parser_unavailable", "run_not_found", "journal_binding_mismatch", "agent_definition_changed"].map(
      (reason): [string, unknown] => [reason, { ...DONE, ok: false, status: "refused", reason }],
    ),
    ["invalid_lane_tool_calls", { ok: false, status: "refused", reason: "invalid_lane_tool_calls" }],
    ["invalid_carry_history", { ok: false, status: "refused", reason: "invalid_carry_history" }],
    ["invalid_run_id", { ok: false, reason: "invalid_run_id" }],
    ["run_in_progress", { ok: false, reason: "run_in_progress" }],
    ["missing_script", { ok: false, reason: "missing_script" }],
    ["background_runtime_not_ready", { ok: false, reason: "background_runtime_not_ready" }],
    ["invalid_operator_limits", { ok: false, reason: "invalid_operator_limits" }],
    ["host sandbox refusal", { ok: false, status: "failed", reason: "sandbox_unavailable" }],
    ["gate refusal", { approval: "rejected", reason: "script_too_large: over cap" }],
    ["gate read-only refusal", { approval: "rejected", reason: "agent_not_read_only: write-capable agent" }],
    ["gate missing-run refusal", { approval: "rejected", reason: "run_not_found: no journal" }],
    ["gate display refusal", { approval: "rejected", reason: "script_display_redaction: secret-like text" }],
    ["runtime approval rejection", {
      approval: "rejected",
      refusedBy: "operator",
      promptShown: true,
      reason: "Declined: the operator chose deny on the approval prompt for the orchestration script (sha256 aaaaaaaaaaaa).",
    }, false],
    ["lane-derived result", { ...DONE, counts: { ...DONE.counts, requested: 2, launched: 2, succeeded: 2 }, result: ["lane answer"] }],
    ["resumed result from an adopted lane", {
      ...DONE, attempt: 2, counts: { ...DONE.counts, requested: 1, succeeded: 1 }, result: "fixture answer",
    }],
    ["requested lane without a launch", { ...DONE, counts: { ...DONE.counts, requested: 1 } }],
    ["launched lane result", { ...DONE, counts: { ...DONE.counts, launched: 1 }, result: "lane answer" }],
    ["replayed lane result", { ...DONE, counts: { ...DONE.counts, replayed: 1 }, result: "replayed lane answer" }],
    ["wrong protocol", { ...DONE, protocol: "some-other-protocol" }],
    ["done result missing run metadata", { ok: true, protocol: DONE.protocol, status: "done", counts: DONE.counts }],
    ["missing communication boundary", { ...DONE, communicationBoundary: undefined }],
    ["wrong communication boundary", { ...DONE, communicationBoundary: "trusted" }],
    ["missing run ID", { ...DONE, runId: undefined }],
    ["invalid run ID", { ...DONE, runId: "osr-invalid" }],
    ["missing attempt", { ...DONE, attempt: undefined }],
    ["zero attempt", { ...DONE, attempt: 0 }],
    ["fractional attempt", { ...DONE, attempt: 1.5 }],
    ["unsafe integer attempt", { ...DONE, attempt: Number.MAX_SAFE_INTEGER + 1 }],
    ["negative-zero lane count", { ...DONE, counts: { ...DONE.counts, requested: -0 } }],
    ["non-object content", JSON.stringify(DONE)],
    ["done envelope with ok false", { ...DONE, ok: false }],
    ["non-done envelope with ok true", { ...DONE, status: "paused" }],
    ["failed status with ok true", { ...DONE, status: "failed", reason: "script_error" }],
    ["refused status with ok true", { ...DONE, status: "refused", reason: "script_refused" }],
    ["script syntax failure", { ...DONE, ok: false, status: "failed", reason: "script_syntax_error" }],
    ["non-JSON result failure", { ...DONE, ok: false, status: "failed", reason: "result_not_json" }],
    ["oversized result failure", { ...DONE, ok: false, status: "failed", reason: "result_too_large" }],
    ["step timeout failure", { ...DONE, ok: false, status: "failed", reason: "step_timeout" }],
    ["engine failure", { ...DONE, ok: false, status: "failed", reason: "engine_error" }],
    ["agent cap failure", { ...DONE, ok: false, status: "failed", reason: "cap_exceeded:maxAgents" }],
    ["lane cap failure", { ...DONE, ok: false, status: "failed", reason: "cap_exceeded:lanes" }],
    ["lane refusal failure", { ...DONE, ok: false, status: "failed", reason: "lane_refused" }],
    ["stalled script failure", { ...DONE, ok: false, status: "failed", reason: "script_stalled" }],
    ["sandbox unattested failure", { ...DONE, ok: false, status: "failed", reason: "sandbox_unattested" }],
    ["sandbox protocol failure", { ...DONE, ok: false, status: "failed", reason: "sandbox_protocol_violation" }],
    ["sandbox crash failure", { ...DONE, ok: false, status: "failed", reason: "sandbox_crashed" }],
    ["sandbox timeout failure", { ...DONE, ok: false, status: "failed", reason: "sandbox_timeout" }],
    ["CPU budget failure", { ...DONE, ok: false, status: "failed", reason: "cpu_budget_exceeded" }],
    ["journal identity failure", {
      ...RUN,
      attempt: 0,
      ok: false,
      status: "failed",
      reason: "journal_identity_conflict",
      error: "journal header run/attempt/0 has no valid attempt number",
    }],
    ["wait elapsed pause", { ...PAUSED, reason: "wait_elapsed" }],
    ["lane adoption pause", {
      ...PAUSED, attempt: 2, counts: { ...RUN.counts, requested: 1 }, reason: "lane_adoption_failed",
    }],
    ...["tool_budget_unavailable", "tool_budget_exhausted"].map(
      (reason): [string, unknown] => [reason, {
        ...PAUSED,
        counts: { ...RUN.counts, requested: 1, launched: 1 },
        reason,
        error: "a lane could not start in this call; call again with runId to resume",
      }],
    ),
    ["aborted pause", { ...DONE, ok: false, status: "paused", reason: "aborted" }],
    ["deferred pause", { ...DONE, ok: false, status: "paused", reason: "stopped_before_dispatch" }],
    ["detached pause", { ...DONE, ok: false, status: "paused", reason: "detached" }],
    ["journal read pause", { ...DONE, ok: false, status: "paused", reason: "journal_read_failed" }],
    ["run lock pause", { ...DONE, ok: false, status: "paused", reason: "run_lock_failed" }],
    ["journal write pause", { ...DONE, ok: false, status: "paused", reason: "journal_write_failed" }],
    ["succeeded lane count without dispatch", { ...DONE, counts: { ...DONE.counts, succeeded: 1 } }],
    ["failed lane count without dispatch", { ...DONE, counts: { ...DONE.counts, failed: 1 } }],
    ["running lane without dispatch", { ...DONE, counts: { ...DONE.counts, running: 1 } }],
    ["queued lane without dispatch", { ...DONE, counts: { ...DONE.counts, queued: 1 } }],
  ];

  it.each(rejectedResults)("does not observe %s as compute", (_label, content, runtimeOk) => {
    const ledger = notedLedger();
    ledger.noteToolResult(result(content, runtimeOk));
    expect(ledger.snapshot().computeObserved).toBe(false);
  });

  it("does not observe a done envelope when runtime ok is false", () => {
    const ledger = notedLedger();
    ledger.noteToolResult(result(DONE, false));
    expect(ledger.snapshot().computeObserved).toBe(false);
  });

  it("does not count a late success after a failed result for the same call", () => {
    const ledger = notedLedger();
    ledger.noteToolResult(result({ ...DONE, ok: false, status: "failed", reason: "script_error" }));
    ledger.noteToolResult(result(DONE));
    expect(ledger.snapshot().computeObserved).toBe(false);
  });

  it("does not observe a successful script result without a prior call", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolResult(result(DONE));
    expect(ledger.snapshot().computeObserved).toBe(false);
  });

  it("does not observe a successful script result with a different id", () => {
    const ledger = notedLedger();
    ledger.noteToolResult(result(DONE, true, "another-script"));
    expect(ledger.snapshot().computeObserved).toBe(false);
  });

  it("does not observe a no-ID result that collides with a call whose id is the tool name", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "run_orchestration_script", name: "run_orchestration_script", args: { script: SCRIPT } });
    ledger.noteToolResult({ name: "run_orchestration_script", ok: true, content: DONE });
    expect(ledger.snapshot().computeObserved).toBe(false);
  });

  it("does not observe a result whose id matched a different tool", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "script-1", name: "terminal_exec", args: { cmd: "echo answer" } });
    ledger.noteToolResult(result(DONE));
    expect(ledger.snapshot().computeObserved).toBe(false);
  });

  it("does not observe a stale script result after an untracked call reuses its id", () => {
    const ledger = notedLedger();
    ledger.noteToolCall({ id: "script-1", name: "unrelated_tool", args: {} });
    ledger.noteToolResult(result(DONE));
    expect(ledger.snapshot().computeObserved).toBe(false);
  });

  it("does not waive source diversity after a successful script", () => {
    const ledger = createEvidenceLedger();
    ledger.noteToolCall({ id: "web-1", name: "web_fetch", args: { url: "https://one.example/facts" } });
    ledger.noteToolResult({
      id: "web-1",
      name: "web_fetch",
      ok: true,
      content: { url: "https://one.example/facts", text: "A fact from one source." },
    });
    ledger.noteToolCall({ id: "script-1", name: "run_orchestration_script", args: { script: SCRIPT } });
    ledger.noteToolResult(result(DONE));
    expect(ledger.snapshot().distinctOrigins).toBe(1);
    expect(sourceDiversityGate(ledger, "The answer is 639.").singleSource).toBe(true);
  });
});

// The gate's side of the behaviour sandbox (known issue #84; fi-security B1, B6, B7). A canary candidate whose sandboxed
// run was denied, hit a limit, or could not start is HELD with a fixed, value-free reason: never promoted, and never run
// unsandboxed. Only the run's verdict word and a bounded label reach the reason, never output, paths or file contents.
import { sandboxSelfCheck } from "./behaviour-sandbox.mjs";

// A verdict that does not hold: the run was sandboxed and finished (ok), or the candidate's own code failed (the lane's
// ordinary failure handling applies). Anything else, including a missing or unknown verdict, holds (fail closed).
const PASSING = new Set(["ok", "candidate_failed"]);
const KNOWN = /^(sandbox_unavailable: [a-z_-]{1,40}|sandbox_denied: (read|write) (benchmark-data|reference|grader|gate-record|other)|sandbox_denied: network|sandbox_limit: (wall|cpu|memory|processes|file|output))$/;

function plainLabel(label) {
  const token = String(label ?? "").replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 60);
  return token === "" ? "candidate" : token;
}

/** { hold, reasons } for the sandboxed runs of one canary: [{ label, verdict }]. */
export function sandboxHold(runs = []) {
  const reasons = [];
  for (const run of runs) {
    const verdict = typeof run?.verdict === "string" ? run.verdict : "";
    if (PASSING.has(verdict)) continue;
    reasons.push(plainLabel(run?.label) + ": " + (KNOWN.test(verdict) ? verdict : "sandbox_unavailable: unknown-verdict"));
  }
  return { hold: reasons.length > 0, reasons };
}

/** A canary verdict with the sandbox hold applied, the same shape as applyGateGradingHold. */
export function applySandboxHold(verdict, runs = []) {
  const { hold, reasons } = sandboxHold(runs);
  if (!hold) return { ...verdict, sandboxHold: false };
  return { ...verdict, promote: false, verdict: "hold", sandboxHold: true,
    reason: "behaviour sandbox hold (the candidate's code was denied, limited or could not be sandboxed): " + reasons.slice(0, 4).join(" | ") + (reasons.length > 4 ? " | +" + (reasons.length - 4) + " more" : "") };
}

/** The value-free startup line: which mechanism is active, or why none is (so sandbox_unavailable is never silently permanent). */
export function sandboxStartupLine(check = sandboxSelfCheck()) {
  return check.available
    ? "behaviour-sandbox: active mechanism=" + check.mechanism + " abi=" + String(check.abi)
    : "behaviour-sandbox: unavailable reason=" + String(check.reason).replace(/[^a-z_-]/g, "") + "; candidates are held with sandbox_unavailable";
}

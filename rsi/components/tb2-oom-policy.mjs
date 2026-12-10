// tb2-oom-policy — decide what an OOM flag means for tb2 grading and container reuse.
//
// Docker's State.OOMKilled is STICKY: a single cgroup OOM event (e.g. one transient
// Chromium renderer killed inside the grader) sets it for the container's lifetime,
// even when the container keeps running and the official tests complete with a reward.
// Discovered 2026-07-03: filter-js-from-html produced reward=1 three times and every
// pass was discarded as "infra unavailable" because the flag was checked before r.ok.
//
// Invariants:
// - A parsed official reward is the ground truth. reward>=1 is a PASS regardless of flags.
// - A failing grade is untrustworthy (infra-skip) only when the GRADING PROCESS ITSELF was
//   killed (OOM exit 137, timeout/signal exit 124, or no exit code) during a false->true OOM
//   transition. A grader that ran to completion (exit 0/1) reported a real result — a child
//   process OOM during a completed run does not void the verdict (the
//   grade-time memory boost in tb2-adapter is the mitigation for marginal graders).
// - A running work container is never destroyed for a stale sticky flag; hours of
//   member work live in it. Only dead OOM containers are discarded on reuse.

/**
 * Post-grade decision. Called after runOfficialTests returned a parsed reward.
 * @param {object} p
 * @param {boolean} p.rewardOk       official reward >= 1
 * @param {boolean} p.oomNow         container OOMKilled flag after grading
 * @param {boolean} p.oomBefore      container OOMKilled flag before grading (sticky history)
 * @param {number}  p.gradeExitCode  grader exit code (caller's docker() maps signal-kills to 124, never null)
 * @param {boolean} p.gradeTimedOut  grader hit the outer exec timeout
 * @returns {{action: "accept"|"fail"|"infra-skip", note: string}}
 */
export function postGradeOomDecision({ rewardOk, oomNow, oomBefore, gradeExitCode = 137, gradeTimedOut = false }) {
  if (rewardOk) {
    return { action: "accept", note: oomNow ? "oom flag present but official tests PASSED — accepting executed-reality reward" : "" };
  }
  if (oomNow && !oomBefore) {
    // Skip only when the grading command itself did not run to completion: OOM-killed bash
    // exits 137, the docker() wrapper and the in-container `timeout -k` both surface kills as
    // 124, and a missing code means the process died. A grader that exited normally (0/1)
    // completed its run — its failing verdict is trusted even if a child had an OOM event.
    const gradingKilled = gradeTimedOut === true || gradeExitCode === 137 || gradeExitCode === 124 || gradeExitCode === null || gradeExitCode === undefined;
    if (gradingKilled) {
      return { action: "infra-skip", note: "OOM event during grading (grading process killed) — failing grade untrustworthy, skip (not a fail)" };
    }
    return { action: "fail", note: `OOM event occurred during grading but grading process completed with exit code ${gradeExitCode} — failing grade trusted` };
  }
  return { action: "fail", note: oomBefore ? "stale sticky OOM flag predates grading — failing grade trusted" : "" };
}

/**
 * Reuse decision for a member's persistent work container.
 * @param {object} p
 * @param {boolean} p.running    container is running
 * @param {boolean} p.oomKilled  sticky OOM flag
 * @returns {{action: "keep"|"discard", note: string}}
 */
export function reuseOomDecision({ running, oomKilled }) {
  if (!oomKilled) return { action: "keep", note: "" };
  if (running) return { action: "keep", note: "sticky OOM flag on a RUNNING work container — keeping (member state is in it)" };
  return { action: "discard", note: "OOM-killed and not running — discard" };
}

export function createMemberReliabilityRuntime(dependencies, state) {
  const {
    SMOKE,
    core,
    forgeStore,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("member reliability runtime state is required");

function recordToolOutcome(toolId, ok) {
  if (SMOKE || !toolId) return;          // SMOKE never touches the durable brain
  try {
    // READ the freshest on-disk record, increment FROM IT (not a stale in-memory copy), then persist via the
    // merge-on-write save wrapper (which re-reads + unions by name → other teams' records preserved). Read-modify
    // -write from disk makes concurrent same-tool increments compound rather than clobber. Eventually-consistent.
    const recs = forgeStore.load();
    const rec = recs.find((r) => r && r.name === toolId);
    if (!rec) return;                    // only attribute to a REAL persisted forged tool (not bench/m1 tools)
    if (ok) rec.successes = (Number(rec.successes) || 0) + 1;
    else rec.failures = (Number(rec.failures) || 0) + 1;
    forgeStore.save(recs);
  } catch {}
}
// ── METACOGNITION CALIBRATION (#12) — per-member reliability diagram (core.buildCalibrationState +
//    core.calibrationAdjust). Each oracle verdict in verifyNode is fed in as a per-member outcome (the
//    member whose candidate the oracle PASSED accrues a success; the members whose candidates it graded-and
//    -REJECTED accrue a failure). At grade time we ADVISORILY rank candidates so the empirically-most-reliable
//    member's candidate is tried first. ADVISORY + FAIL-CLOSED: no data → calibrationAdjust returns the neutral
//    prior unchanged → the stable sort preserves the original order (existing behavior). Never drops a candidate.
const MEMBER_CAL = new Map();   // member name → { pass, total }
function recordMemberOutcome(by, ok) {
  try {
    const key = String(by || "").trim();
    if (!key) return;
    const c = MEMBER_CAL.get(key) || { pass: 0, total: 0 };
    c.total += 1; if (ok) c.pass += 1;
    MEMBER_CAL.set(key, c);
  } catch {}
}
// Calibrated reliability of a member: a single-bin reliability diagram (empiricalAccuracy = pass/total,
// sampleCount = total) mapped through calibrationAdjust from the neutral 0.5 prior. Low samples stay near 0.5
// (PRIOR_STRENGTH guards thrashing); no record → exactly 0.5 (identity → stable order preserved). Fail-safe.
function memberReliability(by) {
  try {
    const key = String(by || "").trim();
    const c = key && MEMBER_CAL.get(key);
    if (!c || !c.total) return 0.5;
    const state = core.buildCalibrationState([{ lowerBound: 0, upperBound: 1, empiricalAccuracy: c.pass / c.total, sampleCount: c.total }]);
    return core.calibrationAdjust(0.5, state);
  } catch { return 0.5; }
}
// ── P2 MENTORSHIP (#mentorship organ, de-orphaned) — DIRECTED peer coaching driven by the SAME per-member
//    reliability the metacognition-calibration (#12) tracks above. When a role is STRUGGLING (its calibrated
//    memberReliability sits below a margin under the roster's best peer), core.selectTeacher picks the
//    highest-COMPETENCE peer (competenceScore = that peer's measured memberReliability) specialized in the
//    struggling role's ability, and we PREPEND that mentor's identity + a coaching directive to the struggling
//    role's prompt. ADVISORY ONLY: it injects guidance text — it never replaces the struggling member, never
//    drops a candidate, never touches the oracle. DEFAULT-OFF behind OMEGA_ORG_MENTORSHIP=1 (off ⇒ returns ""
//    so the prompt is byte-identical to today). FAIL-CLOSED: any error ⇒ "" (no guidance, no crash). Needs at
//    least MENTOR_MIN_SAMPLES verdicts on BOTH the mentor and the struggler before it fires (low data ⇒ all
//    reliabilities sit at the neutral 0.5 ⇒ no margin ⇒ no spurious coaching). ──
const MENTOR_MIN_SAMPLES = Math.max(3, Number(process.env.OMEGA_ORG_MENTOR_MIN_SAMPLES || 0));
const MENTOR_MARGIN = 0.1;   // the mentor must outperform the struggler by at least this calibrated margin
function mentorGuidanceFor(strugglingRole) {
  try {
    if (process.env.OMEGA_ORG_MENTORSHIP !== "1") return "";
    const role = String(strugglingRole || "").trim();
    if (!role) return "";
    // Only coach a role that has actually been graded enough to know it is struggling (fail-closed on low data).
    const sc = MEMBER_CAL.get(role);
    if (!sc || sc.total < MENTOR_MIN_SAMPLES) return "";
    const strugglerRel = memberReliability(role);
    // Build the teacher pool: each OTHER roster member with enough samples is a candidate mentor specialized
    // (specialization = the struggling role's ability) with competenceScore = its measured reliability.
    const pool = state.roster
      .filter((id) => id !== role)
      .map((id) => ({ id, c: MEMBER_CAL.get(id) }))
      .filter((m) => m.c && m.c.total >= MENTOR_MIN_SAMPLES)
      .map((m) => ({ teacherId: m.id, teacherLabel: (state.ROLE_DEFS[m.id] && state.ROLE_DEFS[m.id].name) || m.id, specialization: role, competenceScore: memberReliability(m.id) }));
    if (pool.length === 0) return "";
    const mentor = core.selectTeacher(role, pool);
    if (!mentor) return "";
    // Only coach when the chosen mentor is meaningfully MORE reliable than the struggler (else no lift to give).
    if (mentor.competenceScore - strugglerRel < MENTOR_MARGIN) return "";
    return "[MENTORSHIP] You have been struggling on this role (calibrated reliability " + strugglerRel.toFixed(2) +
      "). Your mentor for this step is the " + mentor.teacherLabel + " (\"" + mentor.teacherId + "\", reliability " +
      mentor.competenceScore.toFixed(2) + "), the most-reliable peer at this ability. Borrow their approach: " +
      "be MORE rigorous and verification-driven — derive from the task itself, test every claim against the train " +
      "pairs / ground-truth before you propose, and do not finalize an unverified answer.\n\n";
  } catch { return ""; }
}
  return { memberReliability, mentorGuidanceFor, recordMemberOutcome, recordToolOutcome };
}

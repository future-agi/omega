export function createSweCandidateRuntime(dependencies, state) {
  const {
    ADAPTERS,
    candidatePatchNonvacuity,
    candidates,
    classifySwePatchTouchedPaths,
    memberReliability,
    rankCandidatesForSubmission,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("SWE candidate runtime state is required");

function currentSwePatchPathStatus(candidate) {
  try {
    if (!(state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "swe")) return null;
    const adapter = ADAPTERS && ADAPTERS.swe;
    if (!adapter || typeof adapter.patchPathStatus !== "function") return null;
    const patch = candidate && candidate.patch;
    if (patch == null || !String(patch).trim()) return null;
    return adapter.patchPathStatus(state.CURRENT_TASK, String(patch));
  } catch (e) {
    return { ok: null, reason: "patch-path-status-error: " + String(e && e.message ? e.message : e).slice(0, 160) };
  }
}
function currentSwePatchApplyStatus(candidate) {
  try {
    if (!(state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "swe")) return null;
    const adapter = ADAPTERS && ADAPTERS.swe;
    if (!adapter || typeof adapter.patchApplyStatus !== "function") return null;
    const patch = candidate && candidate.patch;
    if (patch == null || !String(patch).trim()) return null;
    return adapter.patchApplyStatus(state.CURRENT_TASK, String(patch));
  } catch (e) {
    return { ok: null, reason: "patch-apply-status-error: " + String(e && e.message ? e.message : e).slice(0, 160) };
  }
}
function currentSwePatchQualityStatus(candidate) {
  try {
    if (!(state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "swe")) return null;
    const patch = candidate && candidate.patch;
    if (patch == null || !String(patch).trim()) return null;
    const shape = classifySwePatchTouchedPaths(String(patch));
    if (shape.testOnly) {
      return {
        ok: false,
        reason: "patch edits only tests; source/config change required for SWE candidate proof",
        ...shape,
      };
    }
    const nonvacuity = candidatePatchNonvacuity(candidate);
    if (nonvacuity && nonvacuity.ok === false) {
      return {
        ok: false,
        reason: "swe patch nonvacuity failed: " + String(nonvacuity.reason || "comment-only/dummy/no-op patch").slice(0, 160),
        ...shape,
        nonvacuity,
      };
    }
    return {
      ok: true,
      reason: shape.hasSource ? "patch touches source/config path and changes material behavior" : "patch is not test-only and changes material behavior",
      ...shape,
      nonvacuity,
    };
  } catch (e) {
    return { ok: null, reason: "patch-quality-status-error: " + String(e && e.message ? e.message : e).slice(0, 160) };
  }
}
function currentBestSweCommitteePatch() {
  try {
    if (!(state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "swe")) return "";
    const ranked = rankCandidatesForSubmission(state.CANDIDATES, {
      benchmark: "swe",
      reliability: (by) => memberReliability(by),
      patchPathStatus: (candidate) => currentSwePatchPathStatus(candidate),
    });
    for (const item of ranked) {
      const patch = item && item.candidate && item.candidate.patch;
      if (patch != null && String(patch).trim()) return String(patch);
    }
  } catch {}
  return "";
}
// PASS@1 COMMIT (OMEGA_ORG_PASS_AT_1, DEFAULT-ON; set =0 to disable) — the leaderboard scores ONE submission (pass@1), but the oracle
// historically grades ALL deposited candidates (any one passing = a win = pass@k), which makes the RSI fitness reward
// "spray many candidates." Under PASS@1 the society COMMITS to exactly ONE answer by its OWN judgment (oracle-free
// selection via the metacognition-calibration memberReliability — NOT the oracle trying each), then the oracle grades
// only that one. No calibration data → neutral 0.5 → the later-index tiebreak picks the society's FINAL candidate (its
// real submission). OFF → returns the input array UNCHANGED (byte-identical). Applied at every multi-candidate grade
// site so the verdict threads through LAST_VERIFY → runOrgOnTask.oracle → the gate's eval-child fitness.
function commitForGrading(candidates) {
  if (process.env.OMEGA_ORG_PASS_AT_1 === "0") return candidates;        // OFF → no-op (identity)
  if (!Array.isArray(candidates) || candidates.length <= 1) return candidates;
  let ranked = candidates;
  try {
    // Oracle-free artifact-quality ranking: prefer producer-side verified artifacts first, then
    // gradeable source patches/scripts/live work-containers over timeout/tool chatter. Reliability
    // and later-index still break ties, preserving the "final submission" behavior when quality is equal.
    const r = rankCandidatesForSubmission(candidates, {
      benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
      reliability: (by) => memberReliability(by),
      patchPathStatus: (candidate) => currentSwePatchPathStatus(candidate),
    });
    ranked = r.map((x) => x.candidate);
  } catch { ranked = candidates; }
  return [ranked[0]];                                    // commit to exactly ONE — oracle-free selection
}
  return { commitForGrading, currentBestSweCommitteePatch, currentSwePatchApplyStatus, currentSwePatchPathStatus, currentSwePatchQualityStatus };
}

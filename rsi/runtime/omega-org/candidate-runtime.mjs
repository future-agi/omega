export function createCandidateRuntime(dependencies, state) {
  const {
    TEAM_ID,
    appendOrgAudit,
    candidatePatchNonvacuity,
    checkpointCandidatesBestEffort,
    execFileSync,
    safeTb2ArtifactPath,
    scheduleAfterCandidateQueued,
    sweProducerProofDemotionDecision,
    tb2WorkContainerSemanticQuality,
    tb2WorkContainerSemanticWeak,
    workContainerArtifactProof,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("candidate runtime state is required");

function _candidateMemberKeys(by) {
  const raw = String(by || "").trim();
  const norm = raw.toLowerCase().replace(/[^a-z0-9_ -]/g, "").replace(/\s+/g, "_");
  return [...new Set([raw, norm].filter(Boolean))];
}
function _tb2CurrentWorkContainer(by) {
  try {
    if (!state.CURRENT_TASK || state.CURRENT_TASK.benchmark !== "tb2") return "";
    const taskId = state.CURRENT_TASK.id;
    const byTask = (globalThis.__OMEGA_TB2_WORK_BY_MEMBER && globalThis.__OMEGA_TB2_WORK_BY_MEMBER[taskId]) || {};
    for (const k of _candidateMemberKeys(by)) if (byTask[k]) return byTask[k];
    return (globalThis.__OMEGA_TB2_WORK && globalThis.__OMEGA_TB2_WORK[taskId]) || "";
  } catch { return ""; }
}

function shellQuoteLocal(value) {
  return "'" + String(value == null ? "" : value).replace(/'/g, "'\"'\"'") + "'";
}

function safeTb2FactPath(path) {
  return safeTb2ArtifactPath(path);
}

function tb2WorkContainerFileFacts(container, paths = []) {
  try {
    const selected = [];
    for (const raw of Array.isArray(paths) ? paths : []) {
      const p = safeTb2FactPath(raw);
      if (p && !selected.includes(p)) selected.push(p);
      if (selected.length >= 12) break;
    }
    if (!selected.length) return [];
    const script = [
      "set +e",
      "for p in " + selected.map(shellQuoteLocal).join(" ") + "; do",
      "  if [ -f \"$p\" ]; then",
      "    bytes=$(wc -c < \"$p\" 2>/dev/null | tr -d ' ')",
      "    lines=$(wc -l < \"$p\" 2>/dev/null | tr -d ' ')",
      "    sample=\"\"",
      "    if command -v base64 >/dev/null 2>&1; then",
      "      sample=$(sed -n '1,80p' \"$p\" 2>/dev/null | head -c 4000 | base64 | tr -d '\\n')",
      "    fi",
      "    printf '%s\\t%s\\t%s\\t%s\\n' \"$p\" \"${bytes:-0}\" \"${lines:-0}\" \"$sample\"",
      "  fi",
      "done",
    ].join("\n");
    const out = String(execFileSync("docker", ["exec", String(container), "sh", "-lc", script], {
      encoding: "utf8",
      timeout: 30000,
      maxBuffer: 256000,
    }) || "");
    return out.split("\n").map((line) => {
      const parts = line.split("\t");
      if (parts.length < 4) return null;
      let sample = "";
      try { sample = Buffer.from(parts.slice(3).join("\t"), "base64").toString("utf8"); } catch {}
      return {
        path: parts[0],
        bytes: Number(parts[1]) || 0,
        lines: Number(parts[2]) || 0,
        sample,
        exists: true,
      };
    }).filter(Boolean);
  } catch {
    return [];
  }
}

function tb2WorkContainerExists(container) {
  try {
    if (!container) return false;
    execFileSync("docker", ["inspect", "-f", "{{.Id}}", String(container)], {
      encoding: "utf8",
      timeout: 15000,
      maxBuffer: 64000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

function tb2WorkContainerArtifactProof(container) {
  try {
    if (!container || !state.CURRENT_TASK || state.CURRENT_TASK.benchmark !== "tb2") {
      return { ok: false, reason: "not tb2 work container" };
    }
    if (!tb2WorkContainerExists(container)) {
      return { ok: false, reason: "work container missing", container: String(container || "") };
    }
    const diffText = String(execFileSync("docker", ["diff", String(container)], {
      encoding: "utf8",
      timeout: 30000,
      maxBuffer: 1000000,
    }) || "");
    const proof = workContainerArtifactProof({
      benchmark: "tb2",
      container,
      diffText,
      workdir: state.CURRENT_TASK.workdir || "/app",
    });
    if (proof && proof.ok === true) {
      const fileFacts = tb2WorkContainerFileFacts(container, proof.meaningfulPaths);
      proof.fileFacts = fileFacts;
      proof.semanticQuality = tb2WorkContainerSemanticQuality({ proof, fileFacts, env: process.env });
      try {
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind: "tb2-work-container-quality",
          protocol: proof.semanticQuality && proof.semanticQuality.protocol,
          benchmark: "tb2",
          task: state.CURRENT_TASK && state.CURRENT_TASK.id,
          team: TEAM_ID,
          container: String(container || ""),
          ok: proof.semanticQuality && proof.semanticQuality.ok === true,
          weak: proof.semanticQuality && proof.semanticQuality.weak === true,
          reason: proof.semanticQuality && proof.semanticQuality.reason,
          pathCount: proof.semanticQuality && proof.semanticQuality.pathCount,
          outputCount: proof.semanticQuality && proof.semanticQuality.outputCount,
          analysisCount: proof.semanticQuality && proof.semanticQuality.analysisCount,
          durableSourceCount: proof.semanticQuality && proof.semanticQuality.durableSourceCount,
          materialSourceCount: proof.semanticQuality && proof.semanticQuality.materialSourceCount,
          shallowSourceCount: proof.semanticQuality && proof.semanticQuality.shallowSourceCount,
          factCount: proof.semanticQuality && proof.semanticQuality.factCount,
        });
      } catch {}
    }
    return proof;
  } catch (e) {
    return { ok: false, reason: "container-diff-error:" + String(e && e.message ? e.message : e).slice(0, 180), container: String(container || "") };
  }
}
function attachTb2CandidateArtifactProof(candidate) {
  const c = candidate && typeof candidate === "object" ? candidate : {};
  if (!state.CURRENT_TASK || state.CURRENT_TASK.benchmark !== "tb2") return c;
  if (c.workContainerArtifactProof && typeof c.workContainerArtifactProof === "object") return c;
  const wc = String(c.workContainer || c.tb2WorkContainer || "").trim();
  if (!wc) return c;
  const proof = tb2WorkContainerArtifactProof(wc);
  if (proof && proof.ok === true) c.workContainerArtifactProof = proof;
  return c;
}
function tb2CandidateSemanticWeak(candidate) {
  const c = candidate && typeof candidate === "object" ? candidate : {};
  return tb2WorkContainerSemanticWeak(c.workContainerArtifactProof || c.tb2WorkContainerArtifactProof);
}
function pushCandidate(cand) {
  const c = { ...(cand || {}) };
  if (state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "tb2" && !c.workContainer) {
    const wc = _tb2CurrentWorkContainer(c.by);
    if (wc) c.workContainer = wc;
  }
  attachTb2CandidateArtifactProof(c);
  state.CANDIDATES.push(c);
  // Continuous durability: SIGKILL (blocked SIGTERM handler, reaper race) loses at most the
  // delta since the last push. Cheap: ≤24 candidates serialized per call.
  checkpointCandidatesBestEffort("candidate-push");
  return state.CANDIDATES.length;
}
function duplicateCandidateMatchIndex({ patch = "", code = "", answer = "" } = {}) {
  return state.CANDIDATES.findIndex((x) =>
    (patch && String(x.patch || "") === patch) ||
    (code && String(x.code || "") === code) ||
    (answer && String(x.answer || "") === answer));
}
function promoteDuplicateCandidateEvidence(existing, incoming) {
  if (!(existing && incoming)) return false;
  let changed = false;
  const setIfTruthy = (key) => {
    if (incoming[key] === true && existing[key] !== true) {
      existing[key] = true;
      changed = true;
    }
  };
  setIfTruthy("sweVerified");
  setIfTruthy("tb2Verified");
  setIfTruthy("arcTrainPass");
  for (const key of ["workContainer", "tb2WorkContainer", "workContainerArtifactProof", "tb2WorkContainerArtifactProof", "lineageAgentId"]) {
    if (incoming[key] && !existing[key]) {
      existing[key] = incoming[key];
      changed = true;
    }
  }
  if (incoming.note && !String(existing.note || "").includes(String(incoming.note))) {
    existing.note = [existing.note, incoming.note].filter(Boolean).join(" | ").slice(0, 400);
    changed = true;
  }
  return changed;
}
function hasProducerVerifiedCandidateFor(benchmark, taskId, candidates = state.CANDIDATES) {
  const b = String(benchmark || "").toLowerCase();
  const list = Array.isArray(candidates) ? candidates : [];
  if (b === "swe") {
    return state.SWE_CLEAN_PATCH_QUEUED_TASK === taskId && list.some((c) => c && c.sweVerified === true && String(c.patch || "").trim() && candidatePatchNonvacuity(c).ok === true);
  }
  if (b === "tb2") {
    return state.TB2_PASSING_CONTAINER_QUEUED_TASK === taskId && list.some((c) => c && c.tb2Verified === true && String(c.workContainer || c.tb2WorkContainer || "").trim() && !tb2CandidateSemanticWeak(c));
  }
  return list.some((c) => c && ((c.sweVerified === true && (!String(c.patch || "").trim() || candidatePatchNonvacuity(c).ok === true)) || (c.tb2Verified === true && !tb2CandidateSemanticWeak(c)) || c.arcTrainPass === true));
}
function compactSwePatchAdmissionStatus(status) {
  const s = status && typeof status === "object" ? status : {};
  return {
    ok: s.ok === true ? true : (s.ok === false ? false : null),
    reason: String(s.reason || "").slice(0, 180),
    detail: String(s.detail || "").slice(0, 600),
    pathCount: Number(s.pathCount ?? (Array.isArray(s.paths) ? s.paths.length : 0)) || 0,
    existingCount: Number(s.existingCount ?? (Array.isArray(s.existing) ? s.existing.length : 0)) || 0,
    createCount: Number(s.createCount ?? (Array.isArray(s.creates) ? s.creates.length : 0)) || 0,
    missingCount: Number(s.missingCount ?? (Array.isArray(s.missing) ? s.missing.length : 0)) || 0,
    missing: Array.isArray(s.missing) ? s.missing.slice(0, 6).map((p) => String(p || "").slice(0, 180)) : [],
    sourceCount: Number(s.sourceCount ?? (Array.isArray(s.sourcePaths) ? s.sourcePaths.length : 0)) || 0,
    testCount: Number(s.testCount ?? (Array.isArray(s.testPaths) ? s.testPaths.length : 0)) || 0,
    otherCount: Number(s.otherCount ?? (Array.isArray(s.otherPaths) ? s.otherPaths.length : 0)) || 0,
    testOnly: s.testOnly === true,
    sourcePaths: Array.isArray(s.sourcePaths) ? s.sourcePaths.slice(0, 6).map((p) => String(p || "").slice(0, 180)) : [],
    testPaths: Array.isArray(s.testPaths) ? s.testPaths.slice(0, 6).map((p) => String(p || "").slice(0, 180)) : [],
    nonvacuity: s.nonvacuity ? {
      ok: s.nonvacuity.ok === true ? true : (s.nonvacuity.ok === false ? false : null),
      reason: String(s.nonvacuity.reason || "").slice(0, 180),
      materialChangedLines: Number(s.nonvacuity.materialChangedLines || 0),
      changedLines: Number(s.nonvacuity.changedLines || 0),
      dummySignals: Array.isArray(s.nonvacuity.dummySignals) ? s.nonvacuity.dummySignals.slice(0, 4).map((x) => String(x || "").slice(0, 80)) : [],
    } : null,
  };
}
function candidateAdmissionStatus(cand) {
  const c = cand && typeof cand === "object" ? cand : {};
  if (state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "tb2" && c.tb2Verified === true && tb2CandidateSemanticWeak(c)) {
    const proof = c.workContainerArtifactProof || c.tb2WorkContainerArtifactProof || null;
    return {
      accepted: false,
      reason: "tb2 work-container semantic proof weak: " + String(proof && proof.semanticQuality && proof.semanticQuality.reason || "no material deliverable").slice(0, 160),
      semanticQuality: proof && proof.semanticQuality || null,
    };
  }
  if (state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "swe" && c.patch != null && String(c.patch).trim()) {
    const pathStatus = state.currentSwePatchPathStatus(c);
    if (pathStatus && pathStatus.ok === false) {
      return {
        accepted: false,
        reason: "swe patch path grounding failed: " + String(pathStatus.reason || "missing repo paths").slice(0, 160),
        pathStatus: compactSwePatchAdmissionStatus(pathStatus),
      };
    }
    const qualityStatus = state.currentSwePatchQualityStatus(c);
    if (qualityStatus && qualityStatus.ok === false) {
      return {
        accepted: false,
        reason: "swe patch quality failed: " + String(qualityStatus.reason || "unusable patch shape").slice(0, 160),
        pathStatus: compactSwePatchAdmissionStatus(pathStatus),
        qualityStatus: compactSwePatchAdmissionStatus(qualityStatus),
      };
    }
    const applyStatus = state.currentSwePatchApplyStatus(c);
    if (applyStatus && applyStatus.ok === false) {
      return {
        accepted: false,
        reason: "swe patch apply failed: " + String(applyStatus.reason || "patch does not apply").slice(0, 160),
        pathStatus: compactSwePatchAdmissionStatus(pathStatus),
        qualityStatus: compactSwePatchAdmissionStatus(qualityStatus),
        applyStatus: compactSwePatchAdmissionStatus(applyStatus),
      };
    }
  }
  return { accepted: true };
}
function auditCandidateAdmissionRejected(cand, admission, source = "adapter-candidate") {
  try {
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "candidate-admission-rejected",
      benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
      task: state.CURRENT_TASK && state.CURRENT_TASK.id,
      team: TEAM_ID,
      source,
      by: cand && cand.by,
      note: String(cand && cand.note || "").slice(0, 180),
      reason: admission && admission.reason,
      pathStatus: admission && admission.pathStatus,
      qualityStatus: admission && admission.qualityStatus,
      applyStatus: admission && admission.applyStatus,
      semanticQuality: admission && admission.semanticQuality,
    });
  } catch {}
}
function rememberRejectedCandidateArtifact(cand, admission, source = "adapter-candidate") {
  try {
    const c = cand && typeof cand === "object" ? cand : {};
    const entry = {
      by: String(c.by || "adapter").slice(0, 120),
      note: String(c.note || "").slice(0, 240),
      source: String(source || "adapter-candidate").slice(0, 120),
      admissionReason: String(admission && admission.reason || "candidate admission rejected").slice(0, 300),
      pathStatus: admission && admission.pathStatus,
      qualityStatus: admission && admission.qualityStatus,
      applyStatus: admission && admission.applyStatus,
      semanticQuality: admission && admission.semanticQuality,
    };
    if (c.patch != null && String(c.patch).trim()) entry.patch = String(c.patch).slice(0, Number(process.env.OMEGA_ORG_REJECTED_ARTIFACT_MAX_CHARS || 12000));
    if (c.code != null && String(c.code).trim()) entry.code = String(c.code).slice(0, Number(process.env.OMEGA_ORG_REJECTED_ARTIFACT_MAX_CHARS || 12000));
    if (c.answer != null && String(c.answer).trim()) entry.answer = String(c.answer).slice(0, Number(process.env.OMEGA_ORG_REJECTED_ARTIFACT_MAX_CHARS || 12000));
    if (c.workContainer || c.tb2WorkContainer) entry.workContainer = String(c.workContainer || c.tb2WorkContainer).slice(0, 240);
    if (!entry.patch && !entry.code && !entry.answer && !entry.workContainer) return false;
    const key = [entry.patch || "", entry.code || "", entry.answer || "", entry.workContainer || ""].join("\n---artifact---\n").trim();
    const duplicate = state.REJECTED_CANDIDATE_ARTIFACTS.some((x) => [x.patch || "", x.code || "", x.answer || "", x.workContainer || ""].join("\n---artifact---\n").trim() === key);
    if (duplicate) return false;
    state.REJECTED_CANDIDATE_ARTIFACTS.push(entry);
    const cap = Math.max(1, Number(process.env.OMEGA_ORG_REJECTED_ARTIFACT_BUFFER || 12));
    if (state.REJECTED_CANDIDATE_ARTIFACTS.length > cap) state.REJECTED_CANDIDATE_ARTIFACTS = state.REJECTED_CANDIDATE_ARTIFACTS.slice(-cap);
    return true;
  } catch {
    return false;
  }
}
function demoteSweCandidateAfterProducerProofFailure({ autoPlan = null, result = null, source = "producer-proof" } = {}) {
  try {
    if (!(state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "swe")) return false;
    const plan = autoPlan && typeof autoPlan === "object" ? autoPlan : {};
    let index = Number(plan.candidateIndex);
    let candidate = Number.isInteger(index) && index >= 0 && index < state.CANDIDATES.length ? state.CANDIDATES[index] : null;
    const planPatch = String(plan.patch || "");
    if (!(candidate && String(candidate.patch || "").trim()) && planPatch.trim()) {
      index = state.CANDIDATES.findIndex((c) => c && samePatchBytes(c.patch, planPatch));
      candidate = index >= 0 ? state.CANDIDATES[index] : null;
    }
    const decision = sweProducerProofDemotionDecision({
      benchmark: state.CURRENT_TASK.benchmark,
      candidate,
      candidateIndex: index,
      result,
      source,
    });
    if (!(decision && decision.shouldDemote && candidate && index >= 0)) return false;
    const admission = decision.admission || { accepted: false, reason: decision.reason };
    auditCandidateAdmissionRejected(candidate, admission, source);
    rememberRejectedCandidateArtifact(candidate, admission, source);
    state.CANDIDATES.splice(index, 1);
    checkpointCandidatesBestEffort("swe-producer-proof-demotion");
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "swe-producer-proof-demotion",
      protocol: decision.protocol,
      benchmark: state.CURRENT_TASK.benchmark,
      task: state.CURRENT_TASK.id,
      team: TEAM_ID,
      source,
      candidateIndex: index,
      by: candidate && candidate.by,
      reason: decision.reason,
      detail: decision.detail,
      candidatesAfter: state.CANDIDATES.length,
    });
    return true;
  } catch (e) {
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "swe-producer-proof-demotion-error",
        benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
        task: state.CURRENT_TASK && state.CURRENT_TASK.id,
        team: TEAM_ID,
        source,
        reason: String(e && e.message ? e.message : e).slice(0, 240),
      });
    } catch {}
    return false;
  }
}
function queueAdapterCandidate(cand, options = {}) {
  if (!state.CURRENT_TASK) return { accepted: false, reason: "no current task" };
  const c = { ...(cand || {}) };
  const patch = c.patch != null ? String(c.patch) : "";
  const code = c.code != null ? String(c.code) : "";
  const answer = c.answer != null ? String(c.answer) : "";
  if (state.CURRENT_TASK.benchmark === "tb2") attachTb2CandidateArtifactProof(c);
  const admission = candidateAdmissionStatus(c);
  if (admission && admission.accepted === false) {
    auditCandidateAdmissionRejected(c, admission, options.source || "adapter-candidate");
    rememberRejectedCandidateArtifact(c, admission, options.source || "adapter-candidate");
    return { accepted: false, duplicate: false, candidateCount: state.CANDIDATES.length, reason: admission.reason, pathStatus: admission.pathStatus, qualityStatus: admission.qualityStatus };
  }
  if (state.CURRENT_TASK.benchmark === "swe" && patch && c.sweVerified === true) state.SWE_CLEAN_PATCH_QUEUED_TASK = state.CURRENT_TASK.id;
  if (state.CURRENT_TASK.benchmark === "tb2" && c.tb2Verified === true && (c.workContainer || c.tb2WorkContainer) && !tb2CandidateSemanticWeak(c)) state.TB2_PASSING_CONTAINER_QUEUED_TASK = state.CURRENT_TASK.id;
  const duplicate = state.CANDIDATES.some((x) =>
    (patch && String(x.patch || "") === patch) ||
    (code && String(x.code || "") === code) ||
    (answer && String(x.answer || "") === answer));
  if (duplicate) {
    const duplicateIndex = duplicateCandidateMatchIndex({ patch, code, answer });
    const existing = duplicateIndex >= 0 ? state.CANDIDATES[duplicateIndex] : null;
    const upgraded = promoteDuplicateCandidateEvidence(existing, c);
    if (upgraded) {
      if (state.CURRENT_TASK.benchmark === "swe" && patch && existing && existing.sweVerified === true) state.SWE_CLEAN_PATCH_QUEUED_TASK = state.CURRENT_TASK.id;
      if (state.CURRENT_TASK.benchmark === "tb2" && existing && existing.tb2Verified === true && (existing.workContainer || existing.tb2WorkContainer) && !tb2CandidateSemanticWeak(existing)) state.TB2_PASSING_CONTAINER_QUEUED_TASK = state.CURRENT_TASK.id;
      checkpointCandidatesBestEffort("candidate-duplicate-upgrade");
      try {
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind: "candidate-duplicate-upgraded",
          benchmark: state.CURRENT_TASK && state.CURRENT_TASK.benchmark,
          task: state.CURRENT_TASK && state.CURRENT_TASK.id,
          team: TEAM_ID,
          source: options.source || "adapter-candidate",
          index: duplicateIndex,
          by: c.by || "adapter",
          sweVerified: existing && existing.sweVerified === true,
          tb2Verified: existing && existing.tb2Verified === true,
          arcTrainPass: existing && existing.arcTrainPass === true,
        });
      } catch {}
    }
    return { accepted: true, duplicate: true, upgraded, candidateCount: state.CANDIDATES.length, candidateIndex: duplicateIndex };
  }
  const n = pushCandidate({ by: c.by || "adapter", ...c });
  if (options.postprocess !== false) scheduleAfterCandidateQueued(options.source || "adapter-candidate");
  return { accepted: true, duplicate: false, candidateCount: n };
}

function samePatchBytes(a, b) {
  const pa = String(a == null ? "" : a);
  const pb = String(b == null ? "" : b);
  return !!(pa.trim() && pb.trim() && (pa === pb || pa.trim() === pb.trim()));
}

function appendCandidateNote(candidate, note) {
  if (!candidate || !note) return false;
  const existing = String(candidate.note || "");
  if (existing.includes(note)) return false;
  candidate.note = [existing, note].filter(Boolean).join(" | ").slice(0, 400);
  return true;
}

function promoteSweProducerProofEvidence({ taskId = "", autoPlan = null, result = null, phase = "" } = {}) {
  if (!(state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "swe")) return false;
  if (taskId && String(state.CURRENT_TASK.id || "") !== String(taskId)) return false;
  const r = result && typeof result === "object" ? result : {};
  if (!(r.verified === true || r.sweVerified === true)) return false;
  if (r.patchApplied !== true) return false;
  const plan = autoPlan && typeof autoPlan === "object" ? autoPlan : {};
  const patch = String(plan.patch || "");
  const rawIndex = Number(plan.candidateIndex);
  let index = Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < state.CANDIDATES.length ? rawIndex : -1;
  let candidate = index >= 0 ? state.CANDIDATES[index] : null;
  if (!(candidate && samePatchBytes(candidate.patch, patch))) {
    index = state.CANDIDATES.findIndex((c) => c && samePatchBytes(c.patch, patch));
    candidate = index >= 0 ? state.CANDIDATES[index] : null;
  }
  if (!candidate && patch.trim()) {
    const q = queueAdapterCandidate({
      by: String(plan.by || "producer-proof"),
      patch,
      note: "run_command-verified:" + String(phase || "producer-proof").slice(0, 80),
      sweVerified: true,
    }, { postprocess: false, source: "producer-proof-evidence" });
    const accepted = !!(q && q.accepted);
    if (accepted) {
      state.SWE_CLEAN_PATCH_QUEUED_TASK = state.CURRENT_TASK.id;
      checkpointCandidatesBestEffort("producer-proof-evidence-push");
    }
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "producer-proof-evidence-promoted",
        benchmark: "swe",
        task: state.CURRENT_TASK.id,
        team: TEAM_ID,
        phase,
        source: "auto-smoke-result",
        pushed: accepted && !(q && q.duplicate),
        duplicate: !!(q && q.duplicate),
        accepted,
        candidateIndex: q && q.candidateIndex,
        reason: q && q.reason,
        patchChars: patch.length,
      });
    } catch {}
    return accepted;
  }
  if (!candidate) return false;
  const admission = candidateAdmissionStatus({ ...candidate, sweVerified: true });
  if (admission && admission.accepted === false) {
    auditCandidateAdmissionRejected(candidate, admission, "producer-proof-evidence");
    rememberRejectedCandidateArtifact(candidate, admission, "producer-proof-evidence");
    if (index >= 0) {
      state.CANDIDATES.splice(index, 1);
      checkpointCandidatesBestEffort("producer-proof-evidence-rejected");
    }
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "producer-proof-evidence-rejected",
        benchmark: "swe",
        task: state.CURRENT_TASK.id,
        team: TEAM_ID,
        phase,
        source: "auto-smoke-result",
        candidateIndex: index,
        reason: admission.reason,
        qualityStatus: admission.qualityStatus,
        patchChars: String(candidate.patch || "").length,
      });
    } catch {}
    return false;
  }
  const changed = candidate.sweVerified !== true;
  candidate.sweVerified = true;
  appendCandidateNote(candidate, "run_command-verified:" + String(phase || "producer-proof").slice(0, 80));
  state.SWE_CLEAN_PATCH_QUEUED_TASK = state.CURRENT_TASK.id;
  checkpointCandidatesBestEffort("producer-proof-evidence-upgrade");
  try {
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "producer-proof-evidence-promoted",
      benchmark: "swe",
      task: state.CURRENT_TASK.id,
      team: TEAM_ID,
      phase,
      source: "auto-smoke-result",
      candidateIndex: index,
      changed,
      accepted: true,
      pushed: false,
      duplicate: false,
      patchChars: String(candidate.patch || "").length,
    });
  } catch {}
  return true;
}
  return { _tb2CurrentWorkContainer, auditCandidateAdmissionRejected, candidateAdmissionStatus, demoteSweCandidateAfterProducerProofFailure, hasProducerVerifiedCandidateFor, promoteSweProducerProofEvidence, pushCandidate, queueAdapterCandidate, rememberRejectedCandidateArtifact, tb2CandidateSemanticWeak, tb2WorkContainerArtifactProof, tb2WorkContainerExists };
}

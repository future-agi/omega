export function createLineageWorkerRuntime(dependencies, state) {
  const {
    BRAIN,
    CANDIDATE = false,
    CORE_ROOT,
    CTX,
    DEFAULT_SOCIETY_MEMBER_ORDER,
    MATRIX_LINEAGE_ROSTER,
    THIS_FILE,
    afterCandidateQueued,
    appendOrgAudit,
    buildLineageWorkerPayload,
    execFileP,
    lineageExecutionPolicy,
    lineageForMember,
    lineageWorkerCwd,
    lineageWorkerEnv,
    mkdtempSync,
    parseLineageWorkerStdout,
    queueAdapterCandidate,
    resolve,
    rmSync,
    shouldDispatchLineageMember,
    tmpdir,
    writeFileSync,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("lineage worker runtime state is required");

function currentLineageMemberOrder(extra = []) {
  const active = state.CURRENT_ACTIVE_ROLE_SPEC && Array.isArray(state.CURRENT_ACTIVE_ROLE_SPEC.roleIds) ? state.CURRENT_ACTIVE_ROLE_SPEC.roleIds : [];
  return [...new Set([
    ...DEFAULT_SOCIETY_MEMBER_ORDER,
    ...state.roster,
    ...active,
    ...[...state.WORKED_ASSIGNEES],
    ...(Array.isArray(extra) ? extra : [extra]),
  ].map((x) => String(x || "").trim()).filter(Boolean))];
}
function lineageForAssignee(assignee) {
  return lineageForMember(MATRIX_LINEAGE_ROSTER, assignee, { memberOrder: currentLineageMemberOrder([assignee]) });
}
async function acceptLineageWorkerResult(result, { lineage, assignee, subtaskId, task } = {}) {
  const candidates = Array.isArray(result && result.candidates) ? result.candidates : [];
  const mesh = Array.isArray(result && result.mesh) ? result.mesh : [];
  let accepted = 0;
  let duplicate = 0;
  for (const raw of candidates) {
    const cand = {
      ...(raw || {}),
      by: String((raw && raw.by) || (assignee + ":lineage-worker")),
      note: String((raw && raw.note) || "lineage-worker").slice(0, 200),
      lineageAgentId: String((raw && raw.lineageAgentId) || (lineage && lineage.agentId) || ""),
    };
    const q = queueAdapterCandidate(cand);
    if (q && q.accepted && !q.duplicate) {
      accepted += 1;
      if (task && task.benchmark === "arc" && cand.code) {
        try { writeFileSync(state.SOL_DIR + "/cand_" + q.candidateCount + ".py", String(cand.code)); } catch {}
      }
    } else if (q && q.duplicate) {
      duplicate += 1;
    }
  }
  for (const msg of mesh) {
    try {
      const from = String((msg && msg.from) || assignee || "lineage");
      const target = String((msg && msg.target) || "lead");
      const content = "[lineage " + String((lineage && lineage.agentId) || "?") + "] " + String((msg && msg.message) || "").slice(0, 1000);
      if (content.trim()) state.meshBus.send(from, target, content);
    } catch {}
  }
  if (accepted > 0) await afterCandidateQueued("lineage-member");
  return { accepted, duplicate, mesh: mesh.length };
}
async function maybeRunLineageMemberBridge({ assignee, subtaskId, objective, prompt, instructions, maxTurns, task } = {}) {
  // The gate's candidate mode never starts the lineage worker: it is a child process with its own provider (live credentials) and operator CTX.
  // This is the one spawn site of lineage-member-worker.mjs, so nothing else needs the guard.
  if (CANDIDATE === true) return { ok: false, skipped: true, reason: "candidate-mode-no-lineage-worker", mode: "off" };
  const policy = lineageExecutionPolicy({ benchmark: task && task.benchmark, env: process.env });
  if (!policy.enabled) return { ok: false, skipped: true, reason: policy.reason, mode: policy.mode };
  const lineage = lineageForAssignee(assignee);
  const dispatch = shouldDispatchLineageMember({ lineage, currentRunnerScript: THIS_FILE, env: process.env });
  if (!dispatch.dispatch) return { ok: false, skipped: true, reason: dispatch.reason, mode: policy.mode, lineageAgentId: lineage && lineage.agentId };
  const runDir = mkdtempSync(resolve(tmpdir(), "omega-lineage-member-"));
  const payloadFile = resolve(runDir, "payload.json");
  const startedAt = new Date().toISOString();
  try {
    const payload = buildLineageWorkerPayload({
      lineage,
      task,
      memberName: assignee,
      subtaskId,
      objective,
      prompt,
      instructions,
      maxTurns: Math.min(Math.max(1, Number(maxTurns) || 1), policy.maxTurns),
      benchmark: task && task.benchmark,
    });
    writeFileSync(payloadFile, JSON.stringify(payload));
    const childEnv = {
      ...lineageWorkerEnv(lineage, process.env, undefined, { ctx: CTX }),
      OMEGA_CTX: CTX,
      OMEGA_CORE_ROOT: CORE_ROOT,
      OMEGA_BRAIN_DIR: BRAIN,
    };
    const { stdout, stderr } = await execFileP(process.execPath, [dispatch.workerScript, "--payload", payloadFile], {
      cwd: lineageWorkerCwd(lineage),
      env: childEnv,
      timeout: policy.timeoutMs,
      maxBuffer: 12 * 1024 * 1024,
    });
    const parsed = parseLineageWorkerStdout(stdout);
    const result = parsed.ok ? parsed.result : { ok: false, error: parsed.reason, captured: String(stdout || "").slice(-2000) };
    const applied = await acceptLineageWorkerResult(result, { lineage, assignee, subtaskId, task });
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "lineage-member-dispatch",
      benchmark: task && task.benchmark,
      task: task && task.id,
      member: assignee,
      subtaskId,
      mode: policy.mode,
      lineageAgentId: lineage && lineage.agentId,
      runnerScript: dispatch.runnerScript,
      workerScript: dispatch.workerScript,
      ok: !!(result && result.ok),
      acceptedCandidates: applied.accepted,
      duplicateCandidates: applied.duplicate,
      meshMessages: applied.mesh,
      stdoutChars: String(stdout || "").length,
      stderr: String(stderr || "").slice(0, 500),
      startedAt,
    });
    return { ok: !!(result && result.ok), mode: policy.mode, lineage, result, applied, captured: String((result && result.captured) || "").slice(-1500) };
  } catch (e) {
    const reason = String(e && e.message ? e.message : e).slice(0, 500);
    appendOrgAudit({ ts: new Date().toISOString(), kind: "lineage-member-dispatch-error", benchmark: task && task.benchmark, task: task && task.id, member: assignee, subtaskId, mode: policy.mode, lineageAgentId: lineage && lineage.agentId, reason, startedAt });
    return { ok: false, mode: policy.mode, lineage, reason };
  } finally {
    try { rmSync(runDir, { recursive: true, force: true }); } catch {}
  }
}
  return { maybeRunLineageMemberBridge };
}

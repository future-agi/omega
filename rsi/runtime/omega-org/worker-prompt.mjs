import { readFileSync } from "node:fs";
import { antiThrashPenalty, summarizeEvolutionDriveDecision } from "../../components/evolution-drives.mjs";
import { assessPressure, pressurePolicy } from "../../components/pressure-policy.mjs";
import { buildDelegateDiscipline, renderDelegateDisciplinePrompt } from "../../components/delegate-discipline.mjs";
import { buildImaginationRuntimePlan, imaginationRuntimeAuditRow, renderImaginationRuntimePrompt } from "../../components/imagination-runtime.mjs";
import { buildReasoningFrontier, renderReasoningFrontierPrompt } from "../../components/reasoning-frontier.mjs";
import { buildToolForgePreflight, renderToolForgePreflightPrompt, toolForgePreflightAuditRow } from "../../components/tool-forge-preflight.mjs";
import { buildToolUsePressure, renderToolUsePressurePrompt, toolUsePressureAuditRow } from "../../components/tool-use-pressure.mjs";
import { generalizeText } from "../../components/memory-transfer-filter.mjs";
import { pruneContext } from "../../components/context-pruning.mjs";
import { loadJsonLines as loadJSONL } from "./json-store.mjs";

export async function buildWorkerPromptContext(input, dependencies) {
  const {
    task,
    subtaskId,
    objective,
    assignee,
    meshInbox,
    ARC_RUNPY_SEEN,
    CANDIDATES,
    CURRENT_CELL_COMMITTEE,
    CURRENT_CELL_COMMITTEE_PROMPT,
    CURRENT_TASK_BATCH_PROMPT,
    WON_THIS_TASK,
    WORKED_ASSIGNEES,
    meshBus,
  } = input;
  const {
    ADAPTERS,
    BRAIN,
    MISSION,
    ORG_LEDGER,
    ROLE_DEFS,
    TEAM_ID,
    appendOrgAudit,
    arcRunpyKey,
    arcVisibleTaskPrompt,
    brainMemory,
    core,
    curiosityHintFor,
    distilledCrossTaskFailureLessons,
    failedMemory,
    forgeStore,
    goalKeyOf,
    governance,
    knowledge,
    latestPostOracleRepairPrompt,
    mandateFor,
    memoryRender,
    normalizeRoleId,
    readTeamRoomBlock,
    recallInsights,
    roomPathForBenchmark,
    sharedConsciousnessBlock,
    stableKeyHash,
    taskInputHash,
    tb2CandidateSemanticWeak,
    toolHealth,
  } = dependencies;

const mandate = mandateFor(assignee, task && task.benchmark) || ROLE_DEFS.engineer.mandate;
const taskBlock = task && task.benchmark === "arc"
  ? `CURRENT TASK (ARC-AGI-2, id ${task.id}): ${arcVisibleTaskPrompt(task)}`
  : (task && ADAPTERS[task.benchmark] ? ADAPTERS[task.benchmark].brief(task) : `CURRENT TASK: ${task ? task.id : "(none)"}`);
// ── PRESSURE POLICY (organ #7, Yerkes-Dodson non-monotone). Computed UNCONDITIONALLY (pure/cheap, a real
//    call site every run) from cheap live signals; the resulting non-monotone DIRECTIVE is injected into the
//    member prompt ONLY when OMEGA_ORG_PRESSURE=1 (default-OFF — does NOT change default behavior, and the
//    anti-thrash / route-control actuators stay OUT per FOUNDATION.md owner policy). ──
const _pressureDirective = (() => {
  try {
    const log = meshBus.log ? meshBus.log() : [];
    const fails = log.filter((m) => m && m.from === "oracle").length;          // oracle-FAIL lessons broadcast so far
    const signals = {
      clockConsumed: 0, turnBudgetConsumed: 0,
      failureDensity: Math.min(1, fails / 6),                                   // repeated oracle rejections ⇒ demand up
      novelty: task && task.benchmark === "arc" ? 0.6 : 0.4,
      openScope: 0.4, blockers: 0,
      remainingBudget: 0.8, relevantRecallHits: 0.3, relevantTools: 0.5, contextHeadroom: 0.7,
      progressSlope: CANDIDATES.length ? 0.3 : 0,
      repeatedIdenticalFailure: Math.min(1, Math.max(0, fails - 1) / 4),
      complexity: 0.6,
    };
    const assessment = assessPressure(signals);
    const policy = pressurePolicy(assessment);                    // assess→policy ALWAYS runs (organ called)
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "pressure-policy",
        benchmark: task && task.benchmark,
        task: task && task.id,
        team: TEAM_ID,
        member: assignee,
        subtaskId,
        injected: process.env.OMEGA_ORG_PRESSURE === "1",
        signals,
        assessment: {
          quadrant: assessment && assessment.quadrant,
          appraisal: assessment && assessment.appraisal,
          controllability: assessment && assessment.controllability,
          arousal: assessment && assessment.arousal,
          optimum: assessment && assessment.optimum,
          overshoot: assessment && assessment.overshoot,
          contextPressure: assessment && assessment.contextPressure,
        },
        policy: {
          regimeSwitch: policy && policy.regimeSwitch,
          directive: String(policy && policy.directive || "").slice(0, 320),
          parallelism: policy && policy.parallelism,
          compressContext: !!(policy && policy.compressContext),
          decomposeToSubGoal: !!(policy && policy.decomposeToSubGoal),
          changeActionClass: !!(policy && policy.changeActionClass),
        },
      });
    } catch {}
    return policy && policy.directive ? policy.directive : "";
  } catch { return ""; }
})();
// ── SYMMETRIC FAILURE RECALL (the load-bearing twin of the win recall). Read the durable FAILURE memory for THIS
//    task's SAME (goalKey, inputHash) and inject a DO-NOT-REPEAT block into EVERY member prompt, on the SAME
//    broadcast-to-all channel the wins/knowledge/governance use. We read NON-MUTATINGLY via snapshot()+find so the
//    13-team fleet never triggers recallVerified's per-read hits-bump-and-write churn (advisor's robustness note).
//    Salience-ordered (most-re-walked dead-ends first), capped so the prompt can't bloat. ──
	  const _failBlock = (() => {
	    try {
	      if (!task) return "";
    const gk = goalKeyOf(task.benchmark + ":" + task.id), ih = taskInputHash(task);
    const snap = (typeof failedMemory.snapshot === "function" ? failedMemory.snapshot().verified : []) || [];
    const rec = snap.find((r) => r && r.goalKey === gk && r.inputHash === ih);
    const list = rec && Array.isArray(rec.output) ? [...rec.output].sort((a, b) => (b.count || 1) - (a.count || 1)).slice(0, 6) : [];
    if (!list.length) return "";
	      return "PAST FAILURES on THIS task — DEAD-ENDS an EXECUTION oracle already REFUTED. Do NOT repeat any of these; a refuted approach prunes that whole region — try a fundamentally DIFFERENT one:\n" +
	        list.map((a, i) => (i + 1) + ". approach: " + String(a.approach || "").slice(0, 900).replace(/\s+/g, " ") + "\n   rejected because (execution oracle): " + String(a.reason || "").slice(0, 260) + (a.count > 1 ? " [re-tried " + a.count + "× — strongly avoid]" : "")).join("\n");
	    } catch { return ""; }
	  })();
	  const _postOracleRepairBlock = (() => {
	    try {
	      const block = latestPostOracleRepairPrompt(task);
	      if (block) appendOrgAudit({
	        ts: new Date().toISOString(),
	        kind: "post-oracle-repair-context",
	        benchmark: task && task.benchmark,
	        task: task && task.id,
	        team: TEAM_ID,
	        member: assignee,
	        subtaskId,
	        chars: block.length,
	      });
	      return block;
	    } catch { return ""; }
	  })();
// ── ANTI-THRASH DRIVE (evolution-drives E3): the Shannon entropy of THIS task's approach distribution. Owner's HARD
//    rule: BUILT but DEFAULT-OFF / not-included — short-circuits unless OMEGA_ORG_ANTITHRASH=1, so default prompts are
//    byte-identical. Reads the SAME durable failedMemory as _failBlock (non-mutating); when the search has COLLAPSED
//    (low normalized entropy) AND is not improving, injects a REQUIRED control-change (switch-technique→decompose→research). ──
const _antiThrashBlock = (() => {
  if (process.env.OMEGA_ORG_ANTITHRASH !== "1") return "";
  try {
    if (!task) return "";
    const gk = goalKeyOf(task.benchmark + ":" + task.id), ih = taskInputHash(task);
    const snap = (typeof failedMemory.snapshot === "function" ? failedMemory.snapshot().verified : []) || [];
    const rec = snap.find((r) => r && r.goalKey === gk && r.inputHash === ih);
    const refuted = rec && Array.isArray(rec.output) ? rec.output : [];
    const history = [];
    for (const a of refuted) {
      const label = String(a.approachHash || stableKeyHash(String(a.approach || "")).slice(0, 12));
      const n = Math.max(1, Math.min(20, Number(a.count) || 1));
      for (let i = 0; i < n; i++) history.push({ action: label, success: false });
    }
    if (history.length < 3) return "";
    const r = antiThrashPenalty(history);
    return (r && r.penalty > 0 && r.action !== "continue")
      ? "[ANTI-THRASH] " + r.reason + " (entropyNorm " + Number(r.entropyNorm).toFixed(2) + ", penalty " + Number(r.penalty).toFixed(2) + ") — REQUIRED control change: " + r.action + "."
      : "";
  } catch { return ""; }
})();
// ── REASONING FRONTIER — reusable control brick that turns task state into falsifiable self-questions and
//    route hints. It owns the reasoning policy; omega-org only supplies live task/candidate/failure signals,
//    injects the compact prompt block, and records a durable runtime proof row.
const _reasoningFrontierBlock = (() => {
  if (process.env.OMEGA_ORG_REASONING_FRONTIER === "0") return "";
  try {
    if (!task) return "";
    const gk = goalKeyOf(task.benchmark + ":" + task.id), ih = taskInputHash(task);
    const snap = (typeof failedMemory.snapshot === "function" ? failedMemory.snapshot().verified : []) || [];
    const rec = snap.find((r) => r && r.goalKey === gk && r.inputHash === ih);
    const recentFailures = rec && Array.isArray(rec.output) ? rec.output.slice(-8) : [];
    const activeRoles = CURRENT_CELL_COMMITTEE && Array.isArray(CURRENT_CELL_COMMITTEE.pipeline)
      ? CURRENT_CELL_COMMITTEE.pipeline.map((p) => normalizeRoleId(p && p.roleId)).filter(Boolean)
      : [];
    const frontier = buildReasoningFrontier({
      benchmark: task.benchmark,
      role: assignee,
      candidateCount: CANDIDATES.length,
      recentFailures,
      activeRoles,
      hasVerifiedWin: !!WON_THIS_TASK,
      turnCount: WORKED_ASSIGNEES.size,
      novelty: task.benchmark === "arc" ? 0.6 : 0.4,
    }, {
      maxQuestions: Number(process.env.OMEGA_ORG_REASONING_FRONTIER_QUESTIONS || 5),
      maxChecks: Number(process.env.OMEGA_ORG_REASONING_FRONTIER_CHECKS || 3),
    });
    const block = renderReasoningFrontierPrompt(frontier, { maxChars: Number(process.env.OMEGA_ORG_REASONING_FRONTIER_CHARS || 1800) });
    if (block) {
      const evolutionDrive = summarizeEvolutionDriveDecision({ control: frontier.control });
      try {
        appendOrgAudit({
          ts: new Date().toISOString(),
          kind: "reasoning-frontier",
          benchmark: task.benchmark,
          task: task.id,
          team: TEAM_ID,
          member: assignee,
          subtaskId,
          candidateCount: CANDIDATES.length,
          recentFailureCount: recentFailures.length,
          activeRoles,
          control: {
            action: frontier.control && frontier.control.action,
            mode: frontier.control && frontier.control.mode,
            score: frontier.control && frontier.control.score,
          },
          selfQuestions: (frontier.selfQuestions || []).map((q) => q && q.id).filter(Boolean),
          checks: (frontier.checks || []).map((c) => c && c.id).filter(Boolean),
          routeHints: frontier.routeHints || [],
        });
      } catch {}
      if (evolutionDrive && evolutionDrive.selectedDrive) {
        try {
          appendOrgAudit({
            ts: new Date().toISOString(),
            kind: "evolution-drives",
            benchmark: task.benchmark,
            task: task.id,
            team: TEAM_ID,
            member: assignee,
            subtaskId,
            selectedDrive: evolutionDrive.selectedDrive,
            driveAction: evolutionDrive.driveAction,
            downstreamAction: evolutionDrive.downstreamAction,
            routeChange: !!evolutionDrive.routeChange,
            score: evolutionDrive.score,
            reason: evolutionDrive.reason,
            recentFailureCount: recentFailures.length,
            curiosity: evolutionDrive.curiosity,
            antiThrash: evolutionDrive.antiThrash,
            survival: evolutionDrive.survival,
            conjectureCount: evolutionDrive.conjectureCount,
          });
        } catch {}
      }
    }
    return block;
  } catch { return ""; }
})();
const _imaginationBlock = (() => {
  if (process.env.OMEGA_ORG_IMAGINATION === "0") return "";
  try {
    if (!task) return "";
    const gk = goalKeyOf(task.benchmark + ":" + task.id), ih = taskInputHash(task);
    const snap = (typeof failedMemory.snapshot === "function" ? failedMemory.snapshot().verified : []) || [];
    const rec = snap.find((r) => r && r.goalKey === gk && r.inputHash === ih);
    const recentFailures = rec && Array.isArray(rec.output) ? rec.output.slice(-8) : [];
    const activeRoles = CURRENT_CELL_COMMITTEE && Array.isArray(CURRENT_CELL_COMMITTEE.pipeline)
      ? CURRENT_CELL_COMMITTEE.pipeline.map((p) => normalizeRoleId(p && p.roleId)).filter(Boolean)
      : [];
    const plan = buildImaginationRuntimePlan({
      benchmark: task.benchmark,
      task: task.id,
      role: assignee,
      recentFailures,
      activeRoles,
      candidateCount: CANDIDATES.length,
    }, {
      maxConjectures: Number(process.env.OMEGA_ORG_IMAGINATION_CONJECTURES || 4),
      maxAtoms: Number(process.env.OMEGA_ORG_IMAGINATION_ATOMS || 12),
    });
    const block = renderImaginationRuntimePrompt(plan, { maxChars: Number(process.env.OMEGA_ORG_IMAGINATION_CHARS || 900) });
    if (block) {
      try {
        appendOrgAudit(imaginationRuntimeAuditRow(plan, {
          benchmark: task.benchmark,
          task: task.id,
          team: TEAM_ID,
          member: assignee,
          subtaskId,
        }));
      } catch {}
    }
    return block;
  } catch { return ""; }
})();
// ── TOOL-LIFECYCLE REPAIR CONSUMER (tool-lifecycle D1): names the EXECUTION-unreliable forged tools (flagged by the
//    oracle-grounded producer in the self-heal pass below) so members avoid them or call improve_tool. Empty until the
//    (default-OFF) producer stamps repairCandidate → byte-identical on legacy/OFF data, so it needs no own flag. ──
const _repairBlock = (() => {
  try {
    const cand = forgeStore.load().filter((r) => r && r.repairCandidate && !r.retired)
      .sort((a, b) => (Number(a.reliability) || 0) - (Number(b.reliability) || 0)).slice(0, 6);
    if (!cand.length) return "";
    return "EXECUTION-UNRELIABLE forged tools (oracle-grounded repair candidates) — prefer a different approach, or call improve_tool to repair/retire:\n"
      + cand.map((r) => "  • " + r.name + " (reliability " + (Number(r.reliability) || 0).toFixed(2) + "; " + String(r.repairReason || "").slice(0, 80) + ")").join("\n");
  } catch { return ""; }
})();
const _toolUsePressure = (() => {
  try {
    const limit = Math.max(20, Math.min(300, Number(process.env.OMEGA_TOOL_USE_PRESSURE_ROWS || 80)));
    return buildToolUsePressure({
      task,
      ledgerRows: loadJSONL(ORG_LEDGER, limit),
      roomRows: task && task.benchmark ? loadJSONL(roomPathForBenchmark(task.benchmark), limit) : [],
      forgedTools: forgeStore.load(),
      toolHealth: typeof toolHealth.list === "function" ? toolHealth.list() : [],
      window: limit,
    });
  } catch { return null; }
})();
const _toolUsePressureBlock = renderToolUsePressurePrompt(_toolUsePressure);
if (_toolUsePressureBlock) {
  try { appendOrgAudit(toolUsePressureAuditRow({ pressure: _toolUsePressure, member: assignee, team: TEAM_ID })); } catch {}
}
const _toolForgePreflight = (() => {
  try {
    return buildToolForgePreflight({
      task,
      member: assignee,
      role: assignee,
      pressure: _toolUsePressure,
      env: process.env,
    });
  } catch { return null; }
})();
const _toolForgePreflightBlock = renderToolForgePreflightPrompt(_toolForgePreflight);
if (_toolForgePreflightBlock) {
  try { appendOrgAudit(toolForgePreflightAuditRow({ plan: _toolForgePreflight, member: assignee, subtaskId, event: "required" })); } catch {}
}
// ── DE-ORPHANED INSIGHTS (memory.jsonl, 379 entries, finally read). Top-k relevant by benchmark/keyword, injected
//    through the SAME broadcast channel so the society's accumulated insights reach the members who can act. ──
const _insightBlock = await (async () => {
  try {
    // ASSOCIATIVE recall (brain-memory spreading-activation over the linked graph), with the flat keyword recall as
    // the FAIL-SAFE fallback. Same-benchmark relevance gate preserved (filter brain hits by metadata.benchmark).
    let lines = [];
    // P30 RECALL-TIME SANITIZER: pre-P30 wins stored the verbatim answer inside the insight ("artifact=answer<ANSWER>").
    // For SHORT-ANSWER benchmarks (gaia/finance) that answer leaks to a SIBLING task via recall → it gets copied.
    // P30 stops NEW poisoning at store-time; this neutralizes the ~1000 OLD poisoned seed insights at READ-time:
    // for answer-benchmarks, cut each recalled line at "artifact=answer" so the verbatim answer never surfaces.
    const _answerBench = task.benchmark === "gaia" || task.benchmark === "finance";
    // v2 fix: catch BOTH the new `artifact=answer...` form AND the OLD prefix-less `; answer=Logitech` form (the
    // actual leak — the old regex anchored on `artifact=answer` which the ~1000 pre-P30 poisoned insights lack).
    const _sanitizeRecall = (s) => { let t = String(s || ""); if (_answerBench) t = t.replace(/(?:;\s*)?(?:artifact=answer|answer=)[\s\S]*$/i, "(answer omitted — reuse the METHOD)"); return t; };
    // ANTI-LEAKAGE (all benchmarks): drop recalled content that is an EXACT deliverable
    // (full code/patch/diff body or a large grid/JSON blob) — only generic insight transfers.
    // Returns "" when the content is an exact deliverable, so the caller skips that line.
    const _generalize = (s) => { const g = generalizeText(String(s || ""), { maxChars: 1000 }); return g == null ? "" : g; };
    const _memoryHitRecord = (h) => {
      if (!h) return null;
      if (h.record) return h.record;
      if (h.content != null || h.metadata || h.tags) return h;
      return null;
    };
    if (brainMemory) {
      try {
        const got = await brainMemory.retrieve(taskBlock + " " + (task.id || ""), 12);
        // BrainMemoryBackend returns MemoryBackendHit directly; SQLite adapters may wrap rows as {record}.
        // Normalize both shapes so default in-memory activation is actually consumed.
        lines = got.map(_memoryHitRecord).filter((r) => r && r.metadata && r.metadata.benchmark === task.benchmark).slice(0, 4)
          .map((r) => { const g = _generalize(_sanitizeRecall(String(r.content || ""))); return g ? "• " + g.slice(0, 220) : null; })
          .filter(Boolean);
      } catch {}
    }
    if (!lines.length) {
      const hits = recallInsights(task, taskBlock, 4);
      lines = hits.map((it) => { const g = _generalize(_sanitizeRecall(String(it.insight || ""))); const sum = _sanitizeRecall(String(it.summary || "")).slice(0, 100); return (sum || g) ? ("• [" + (it.benchmark || "?") + "] " + sum + (g ? " — " + g.slice(0, 160) : "")) : null; }).filter(Boolean);
    }
    // CROSS-TASK FAILURE-MODE LESSONS (distillFailures, default-OFF): append the top generalized failure modes
    // distilled from the durable failedMemory across ALL prior tasks. ADDITIVE: when the flag is off the helper
    // returns [] and this block is a no-op (lines unchanged). Capped + redacted (the seeds carry the oracle reason,
    // never raw approach/code). These teach the member what classes of attempt the execution oracle has REFUTED
    // before, on the SAME broadcast channel as the rest of _insightBlock.
    try {
      const seeds = await distilledCrossTaskFailureLessons();
      for (const s of seeds.slice(0, 4)) {
        const txt = String((s && (s.correction || s.lesson)) || "").replace(/\s+/g, " ").trim();
        if (txt) lines.push("• [cross-task failure mode] AVOID — the execution oracle has refuted this class before: " + txt.slice(0, 200));
      }
    } catch {}
    // PEER-TRACE SOCIAL LEARNING (P3, default-OFF behind OMEGA_ORG_PEER_TRACE=1). The N fleet teams already share
    // verified-WIN memory + forged tools, but never each other's winning REASONING. Humans learn most by watching
    // OTHERS succeed (imitation/apprenticeship). Read the shared, append-only peer-traces.jsonl (written on a win
    // below), take OTHER teams' winning traces on the SAME benchmark, and distill a TRANSFERABLE skill candidate via
    // core.distillFromPeerTrace (fail-closed: only `outcome:"passed"` traces yield a candidate; PROPOSAL only). We
    // inject the candidate's skillSummary on the SAME broadcast channel as the rest of _insightBlock. ADDITIVE: when
    // the flag is off this is a no-op; when on and the file is absent/empty it's a no-op. Own team's traces are
    // skipped (you already shared their wins via verified memory). Capped + truncated; fully fail-closed.
    try {
      if (process.env.OMEGA_ORG_PEER_TRACE === "1") {
        let raw = "";
        try { raw = readFileSync(BRAIN + "/peer-traces.jsonl", "utf8"); } catch {}
        const recs = raw.split("\n").map((l) => { try { const j = JSON.parse(l); return (j && j.outcome === "passed" && j.approach) ? j : null; } catch { return null; } }).filter(Boolean);
        const peers = recs.filter((r) => r.benchmark === task.benchmark && String(r.team) !== String(TEAM_ID)).slice(-3);
        for (const r of peers) {
          try {
            const approach = generalizeText(String(r.approach || ""), { maxChars: 700 });
            if (!approach) continue;
            const cand = core.distillFromPeerTrace({
              trace: { peerId: String(r.peerId || ("team" + r.team)), steps: [{ step: 1, action: String(r.by || "peer"), description: approach.slice(0, 600) }], outcome: "passed", ...(r.reason ? { note: String(r.reason).slice(0, 200) } : {}) },
              task: { taskId: String(r.taskId || task.id), taskName: String(r.taskName || (task.benchmark + " " + task.id)), tags: [String(r.benchmark || task.benchmark)] },
            });
            const summary = cand && String(cand.skillSummary || "").replace(/\s+/g, " ").trim();
            if (summary) lines.push("• [peer win — " + String(r.peerId || ("team" + r.team)) + "] LEARN FROM ANOTHER TEAM'S SUCCESS on a same-benchmark task: " + summary.slice(0, 240));
          } catch {}
        }
      }
    } catch {}
    if (!lines.length) return "";
    return "RELEVANT PAST INSIGHTS (the society's associative memory — reuse what already worked):\n" + lines.join("\n");
  } catch { return ""; }
})();
const _legacyMemoryBlock = (() => {
  try { return memoryRender(taskBlock + " " + (task && task.id || ""), task && task.benchmark).slice(0, 1800); } catch { return ""; }
})();
const _consciousnessBlock = sharedConsciousnessBlock({ benchmark: task && task.benchmark });
const _roomBlock = readTeamRoomBlock(task);
const _curiosityBlock = curiosityHintFor(task, assignee);
const _pressureBlock = (process.env.OMEGA_ORG_PRESSURE === "1" && _pressureDirective) ? _pressureDirective : "";
// UNIFIED DELIVERABLE HANDOFF — the ONE mechanism that couples the task-tree pipeline (explore→implement→test→
// review), for ANY benchmark. Same code, the task's deliverable is the only variable. tb2 already couples
// naturally because its deliverable is a shared work CONTAINER (state flows between nodes BY REFERENCE) — which
// is exactly WHY the society cracks tb2. A swe patch (or a gaia/finance answer, an arc solver) is a STRING that
// did NOT flow between tree nodes: the main node executor injected mesh + memory but NEVER the team's current
// candidate (only the triangulation path did), so downstream nodes re-derived from scratch instead of building on
// the upstream deliverable — the pipeline ran as disconnected members. This injects the team's current best
// candidate deliverable (patch | code | answer — whatever this task produces) so every node BUILDS ON it, giving
// string-deliverable tasks the same coupling the container gives tb2. Held-out-safe (the team's own work only).
const _candidateBlock = (() => {
  try {
    if (!task) return "";
    const cands = CANDIDATES.filter((c) => c && (String(c.patch || "").trim() || String(c.code || "").trim() || String(c.answer || "").trim()));
    if (!cands.length) return "";
    const best = [...cands].reverse().find((c) => c.sweVerified === true || (c.tb2Verified === true && !tb2CandidateSemanticWeak(c))) || cands[cands.length - 1];
    const kind = String(best.patch || "").trim() ? "PATCH" : String(best.code || "").trim() ? "SOLVER CODE" : "ANSWER";
    const body = String(best.patch || best.code || best.answer || "").slice(0, 9000);
    if (!body.trim()) return "";   // container-only candidate (tb2) carries no text — its state is already shared by reference
    const verified = (best.sweVerified || (best.tb2Verified && !tb2CandidateSemanticWeak(best))) ? " (already execution-VERIFIED — a real check passed with it)" : " (NOT yet verified — a real execution check must pass with it before it is submittable)";
    return "CURRENT TEAM " + kind + " — the society's shared deliverable-so-far from an upstream teammate" + verified + ". BUILD ON THIS: test/refine it in the real environment and propose_solution the working version. Do NOT re-derive a brand-new one from scratch unless it is on the wrong file/approach:\n```\n" + body + "\n```";
  } catch { return ""; }
})();
if (process.env.OMEGA_ORG_DEBUG && (_failBlock || _insightBlock || _legacyMemoryBlock || _consciousnessBlock || _roomBlock || _curiosityBlock || _pressureBlock)) console.log("[worker " + assignee + "/" + subtaskId + "] INJECT: failBlock=" + _failBlock.length + "ch insightBlock=" + _insightBlock.length + "ch memoryBlock=" + _legacyMemoryBlock.length + "ch consciousnessBlock=" + _consciousnessBlock.length + "ch roomBlock=" + _roomBlock.length + "ch curiosityBlock=" + _curiosityBlock.length + "ch pressureBlock=" + _pressureBlock.length + "ch");
const _disciplineBlock = (() => {
  try {
    if (!task) return "";
    const gk = arcRunpyKey(task, assignee);
    const rec = ARC_RUNPY_SEEN.get(gk) || { runs: 0, solveSeen: 0 };
    const plan = buildDelegateDiscipline({
      benchmark: task.benchmark,
      role: assignee,
      candidateCount: CANDIDATES.length,
      trainPairCount: Array.isArray(task.train) ? task.train.length : 0,
      runCount: rec.runs,
      solveSeen: rec.solveSeen,
      requiresReadyCandidate: task.benchmark === "arc",
      hasReadyCandidate: CANDIDATES.some((c) => c && c.arcTrainPass),
    });
    return renderDelegateDisciplinePrompt(plan);
  } catch { return ""; }
})();

const _rawTexts = [
  "MISSION: " + MISSION,
  _consciousnessBlock,
  _roomBlock,
  knowledge() ? "KNOWLEDGE (your constitution · research · inspiration — internalize it):\n" + knowledge() : "",
	    governance() ? "GOVERNANCE (the human is steering you live — follow this):\n" + governance() : "",
	    _failBlock,
	    _postOracleRepairBlock,
		    _insightBlock,
		    _legacyMemoryBlock,
  CURRENT_TASK_BATCH_PROMPT,
  CURRENT_CELL_COMMITTEE_PROMPT,
  _reasoningFrontierBlock,
  _imaginationBlock,
	    _curiosityBlock,
  _pressureBlock,
  _antiThrashBlock,
	    _repairBlock,
	    _toolUsePressureBlock,
		    _toolForgePreflightBlock,
		    _candidateBlock,
	    _disciplineBlock ? "REQUIRED CONTRACT & ROLE DISCIPLINE:\n" + _disciplineBlock : "",
  "You are a member of THE ONE society-org collaborating on this task. Your role:",
  mandate,
  meshInbox && meshInbox.length ? "MESH (messages to you from teammates):\n" + meshInbox : "",
  "YOUR SUBTASK (" + subtaskId + "): " + objective,
  taskBlock,
	    task && task.benchmark === "arc" ? "ARC EXECUTION DISCIPLINE: your run_python cell should define `def solve(grid)` and test it on every TRAIN pair. If it reproduces every train output, stop exploring and call propose_solution immediately with that exact solve code. Do not spend more than two run_python calls without either changing the rule or submitting the train-passing solver." : "",
  "COORDINATE on the mesh: announce your hypothesis/claim BEFORE you act, read teammates' messages, build on theirs, don't duplicate. ANALYZE first, then call propose_solution with your best answer/code/patch (the execution oracle will CHECK it). If a missing decision, credential, safety gate, or ambiguous acceptance criterion blocks you, call ask_matrix once with the concrete question and keep doing reversible work. If traces reveal a reusable OMEGA BUG in routing, prompts, memory, lineage, tool wiring, or decomposition, call propose_source_patch with a unified diff; it creates a child Git lineage only, and matrix promotion/restart decides adoption. Do not use source patches for benchmark answers. If you are lead or you need a role-specific cross-check, call delegate_to_member with a concrete instruction so analyst/engineer/re_performer/red_teamer/reviewer actually do their own work. Search archived/promoted capabilities with search_tools, then invoke a chosen archived tool via use_tool(args_json) when it fits. Forge a reusable TOOL when a sub-routine recurs. And if this task needs a SPECIALIZED capability the standing roster lacks (e.g. signal/Fourier analysis, a specific filing/format parser, a domain expert), call request_specialist — a new expert member is created for it and PERSISTS for future tasks.",
];
// CONTEXT-PRUNING ORGAN — a holistic token budget on top of each block's local cap. PINNED/task-critical blocks
// (mission/governance/role/mandate/subtask/task/arc/coordinate) are never dropped; only when the assembled prompt
// would exceed the budget are the lowest salience-density FREE blocks trimmed (fights context-rot / lost-in-the-
// middle). _blockMeta runs PARALLEL to _rawTexts (same order). Default-ON; BYTE-IDENTICAL to the prior filter+join
// when off, under budget, or if the meta ever drifts out of sync (fail-safe) — never silently reorders.
const _blockMeta = [
		    { id: "mission", pinned: true, salience: 10 }, { id: "consciousness", pinned: false, salience: 5 }, { id: "room", pinned: false, salience: 5 },
		    { id: "knowledge", pinned: false, salience: 8 }, { id: "governance", pinned: true, salience: 9 }, { id: "failBlock", pinned: false, salience: 9 }, { id: "postOracleRepair", pinned: true, salience: 10 },
		    { id: "insightBlock", pinned: false, salience: 7 }, { id: "legacyMemory", pinned: false, salience: 4 }, { id: "taskBatch", pinned: true, salience: 10 }, { id: "cellCommittee", pinned: true, salience: 10 }, { id: "reasoningFrontier", pinned: false, salience: 8 }, { id: "imagination", pinned: false, salience: 6 }, { id: "curiosity", pinned: false, salience: 3 },
	    { id: "pressure", pinned: false, salience: 6 }, { id: "antiThrash", pinned: false, salience: 8 }, { id: "repair", pinned: false, salience: 6 },
	    { id: "toolUsePressure", pinned: false, salience: 8 },
	    { id: "toolForgePreflight", pinned: false, salience: 8 },
	    { id: "candidatePatch", pinned: true, salience: 10 },
	    { id: "discipline", pinned: true, salience: 10 },
  { id: "role", pinned: true, salience: 10 }, { id: "mandate", pinned: true, salience: 10 }, { id: "meshInbox", pinned: false, salience: 8 },
  { id: "subtask", pinned: true, salience: 10 }, { id: "taskBlock", pinned: true, salience: 10 }, { id: "arcLine", pinned: true, salience: 10 },
  { id: "coordinate", pinned: true, salience: 10 },
];
let prompt;
if (process.env.OMEGA_ORG_CONTEXT_PRUNE === "0" || _rawTexts.length !== _blockMeta.length) {
  prompt = _rawTexts.filter(Boolean).join("\n\n"); // exact prior behavior (also the fail-safe if meta drifts)
} else {
  const _est = (s) => Math.ceil(String(s || "").length / 4); // deterministic ~4 chars/token
  const _items = _rawTexts.map((t, i) => ({ ..._blockMeta[i], text: t, tokens: _est(t) })).filter((b) => b.text);
  const _res = pruneContext(_items, { tokenBudget: Number(process.env.OMEGA_ORG_CONTEXT_PRUNE_BUDGET || 24000) });
  const _kept = new Set(_res.kept.map((k) => k.id));
  if (process.env.OMEGA_ORG_DEBUG && _res.dropped.length) console.log("[CONTEXT-PRUNE] " + assignee + "/" + subtaskId + " dropped=" + _res.dropped.map((d) => d.id).join(",") + " keptTok=" + _res.keptTokens);
  prompt = _items.filter((b) => _kept.has(b.id)).map((b) => b.text).join("\n\n"); // ORIGINAL order preserved
}


  return {
    prompt,
    taskBlock,
    failBlock: _failBlock,
    insightBlock: _insightBlock,
    toolUsePressure: _toolUsePressure,
    toolForgePreflight: _toolForgePreflight,
  };
}

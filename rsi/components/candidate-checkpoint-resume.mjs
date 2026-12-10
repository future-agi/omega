#!/usr/bin/env node
// candidate-checkpoint-resume - pure scheduling policy for salvaged candidates.
//
// Candidate checkpoint restore happens inside runOrgOnTask, but queue filters run
// before that. This component makes the checkpointed task visible to scheduling
// without weakening normal pass/lease protections.

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const CANDIDATE_CHECKPOINT_RESUME_PROTOCOL = "omega-candidate-checkpoint-resume/v0";

const DAY_MS = 24 * 60 * 60 * 1000;

function asText(v) {
  return String(v == null ? "" : v).trim();
}

export function checkpointTaskKey(benchmark, taskId) {
  const b = asText(benchmark).toLowerCase();
  const id = asText(taskId);
  return b && id ? b + ":" + id : "";
}

export function checkpointResumeTargetFromDoc(doc, {
  nowMs = Date.now(),
  maxAgeMs = DAY_MS,
  agentId = "",
  sourceCommit = "",
} = {}) {
  if (!doc || typeof doc !== "object") {
    return { protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL, ok: false, reason: "missing-checkpoint" };
  }
  const benchmark = asText(doc.benchmark).toLowerCase();
  const taskId = asText(doc.task || doc.taskId || doc.id);
  const key = checkpointTaskKey(benchmark, taskId);
  const candidates = Array.isArray(doc.candidates) ? doc.candidates : [];
  if (!key) return { protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL, ok: false, reason: "missing-task-identity" };
  if (!candidates.length) return { protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL, ok: false, reason: "empty-candidate-checkpoint", benchmark, taskId, key };

  const tsMs = Date.parse(asText(doc.ts));
  const fresh = Number.isFinite(tsMs) && (Number(nowMs) - tsMs) >= 0 && (Number(nowMs) - tsMs) < Number(maxAgeMs || DAY_MS);
  if (!fresh) return { protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL, ok: false, reason: "stale-checkpoint", benchmark, taskId, key, candidateCount: candidates.length };

  const expectedAgent = asText(agentId);
  const expectedCommit = asText(sourceCommit);
  const sameIdentity = asText(doc.agentId) === expectedAgent && asText(doc.sourceCommit) === expectedCommit;
  if (!sameIdentity) {
    return {
      protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL,
      ok: false,
      reason: "identity-mismatch",
      benchmark,
      taskId,
      key,
      candidateCount: candidates.length,
      checkpointAgentId: asText(doc.agentId),
      checkpointSourceCommit: asText(doc.sourceCommit),
    };
  }

  return {
    protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL,
    ok: true,
    reason: "resume-checkpoint",
    benchmark,
    taskId,
    key,
    candidateCount: candidates.length,
    verifiedCandidateCount: candidates.filter((c) => c && (c.sweVerified === true || c.tb2Verified === true)).length,
  };
}

export function readCandidateCheckpointResumeTarget({
  file = "",
  env = process.env,
  nowMs = Date.now(),
  maxAgeMs = DAY_MS,
  exists = existsSync,
  read = readFileSync,
} = {}) {
  const path = asText(file);
  if (!path) return { protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL, ok: false, reason: "no-checkpoint-file" };
  try {
    if (!exists(path)) return { protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL, ok: false, reason: "checkpoint-file-absent", file: path };
    const doc = JSON.parse(read(path, "utf8"));
    return {
      ...checkpointResumeTargetFromDoc(doc, {
        nowMs,
        maxAgeMs,
        agentId: env && env.OMEGA_MATRIX_AGENT_ID,
        sourceCommit: env && env.OMEGA_MATRIX_SOURCE_COMMIT,
      }),
      file: path,
    };
  } catch (e) {
    return {
      protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL,
      ok: false,
      reason: "checkpoint-read-error: " + String(e && e.message ? e.message : e).slice(0, 180),
      file: path,
    };
  }
}

export function checkpointResumeTaskKeyFromItem(item) {
  if (!item || typeof item !== "object") return "";
  if (item.benchmark === "arc" && item._file) return checkpointTaskKey("arc", String(item._file).replace(/\.json$/i, ""));
  return checkpointTaskKey(item.benchmark, item.id || item.taskId || item.task || item.name);
}

export function taskMatchesCheckpointResume(task, target) {
  if (!(target && target.ok)) return false;
  return checkpointResumeTaskKeyFromItem(task) === target.key;
}

export function prioritizeCandidateCheckpointResumeQueue(queue = [], target = null, {
  fallbackQueue = [],
  taskKeyOf = checkpointResumeTaskKeyFromItem,
} = {}) {
  const original = Array.isArray(queue) ? queue : [];
  if (!(target && target.ok && target.key)) {
    return { protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL, queue: original.slice(), changed: false, found: false, source: "disabled", reason: target && target.reason || "no-valid-checkpoint" };
  }
  const keyOf = (item) => {
    try { return String(taskKeyOf(item) || ""); } catch { return ""; }
  };
  const withoutTarget = original.filter((item) => keyOf(item) !== target.key);
  const inQueue = original.find((item) => keyOf(item) === target.key);
  if (inQueue) {
    return {
      protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL,
      queue: [inQueue, ...withoutTarget],
      changed: original[0] !== inQueue,
      found: true,
      source: "queue",
      targetKey: target.key,
      reason: "checkpoint-task-prioritized",
    };
  }
  const fallback = Array.isArray(fallbackQueue) ? fallbackQueue : [];
  const inFallback = fallback.find((item) => keyOf(item) === target.key);
  if (inFallback) {
    return {
      protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL,
      queue: [inFallback, ...withoutTarget],
      changed: true,
      found: true,
      source: "fallback",
      targetKey: target.key,
      reason: "checkpoint-task-restored-from-filtered-queue",
    };
  }
  return {
    protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL,
    queue: original.slice(),
    changed: false,
    found: false,
    source: "none",
    targetKey: target.key,
    reason: "checkpoint-task-not-in-loaded-benchmark-set",
  };
}

export function checkpointResumeBypassDecision({ task, target, barrier = "" } = {}) {
  const b = asText(barrier);
  if (!taskMatchesCheckpointResume(task, target)) {
    return { protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL, bypass: false, reason: "not-checkpoint-task", barrier: b };
  }
  if (b === "fresh-fail-retry-cap" || b === "rotation-cooldown" || b === "rotation-durable-defer") {
    return { protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL, bypass: true, reason: "resume-checkpoint-before-filter", barrier: b, targetKey: target.key };
  }
  return { protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL, bypass: false, reason: "barrier-not-bypassable", barrier: b, targetKey: target.key };
}

export function checkpointResumeOracleFirstDecision({
  task,
  target,
  restoredCandidateCount = 0,
  hasOracle = false,
  env = process.env,
} = {}) {
  if (env && String(env.OMEGA_ORG_RESTORED_CANDIDATE_ORACLE_FIRST || "") === "0") {
    return { protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL, run: false, reason: "disabled-by-env" };
  }
  if (!taskMatchesCheckpointResume(task, target)) {
    return { protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL, run: false, reason: "not-checkpoint-task" };
  }
  const count = Math.max(0, Number(restoredCandidateCount) || 0);
  if (!count) return { protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL, run: false, reason: "no-restored-candidates", targetKey: target.key };
  if (!hasOracle) return { protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL, run: false, reason: "no-oracle-for-benchmark", targetKey: target.key, restoredCandidateCount: count };
  return {
    protocol: CANDIDATE_CHECKPOINT_RESUME_PROTOCOL,
    run: true,
    reason: "grade-restored-candidates-before-society-spend",
    targetKey: target.key,
    restoredCandidateCount: count,
  };
}

export function runCandidateCheckpointResumeSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass++;
    else {
      fail++;
      console.error("FAIL " + name);
    }
  };
  const now = Date.parse("2026-07-06T20:00:00.000Z");
  const doc = { ts: "2026-07-06T19:00:00.000Z", benchmark: "swe", task: "t1", agentId: "a", sourceCommit: "c", candidates: [{ patch: "diff", sweVerified: true }] };
  const target = checkpointResumeTargetFromDoc(doc, { nowMs: now, agentId: "a", sourceCommit: "c" });
  ok("valid target", target.ok && target.key === "swe:t1" && target.verifiedCandidateCount === 1);
  ok("identity mismatch rejects", checkpointResumeTargetFromDoc(doc, { nowMs: now, agentId: "b", sourceCommit: "c" }).reason === "identity-mismatch");
  ok("stale rejects", checkpointResumeTargetFromDoc(doc, { nowMs: now + 2 * DAY_MS, agentId: "a", sourceCommit: "c" }).reason === "stale-checkpoint");
  ok("empty candidates reject", checkpointResumeTargetFromDoc({ ...doc, candidates: [] }, { nowMs: now, agentId: "a", sourceCommit: "c" }).reason === "empty-candidate-checkpoint");
  const q = [{ benchmark: "tb2", id: "x" }, { benchmark: "swe", id: "t1" }];
  const p = prioritizeCandidateCheckpointResumeQueue(q, target);
  ok("queue target moved first", p.found && p.source === "queue" && p.queue[0].id === "t1");
  const f = prioritizeCandidateCheckpointResumeQueue([{ benchmark: "tb2", id: "x" }], target, { fallbackQueue: q });
  ok("fallback target restored", f.found && f.source === "fallback" && f.queue[0].id === "t1");
  ok("bypasses retry cap", checkpointResumeBypassDecision({ task: { benchmark: "swe", id: "t1" }, target, barrier: "fresh-fail-retry-cap" }).bypass);
  ok("does not bypass pass/lease barrier", !checkpointResumeBypassDecision({ task: { benchmark: "swe", id: "t1" }, target, barrier: "active-lease" }).bypass);
  ok("oracle-first grades restored candidates", checkpointResumeOracleFirstDecision({ task: { benchmark: "swe", id: "t1" }, target, restoredCandidateCount: 1, hasOracle: true }).run);
  ok("oracle-first respects env off", !checkpointResumeOracleFirstDecision({ task: { benchmark: "swe", id: "t1" }, target, restoredCandidateCount: 1, hasOracle: true, env: { OMEGA_ORG_RESTORED_CANDIDATE_ORACLE_FIRST: "0" } }).run);
  console.log("[candidate-checkpoint-resume-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runCandidateCheckpointResumeSelftest() ? 0 : 1;
}

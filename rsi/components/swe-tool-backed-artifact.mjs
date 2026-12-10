#!/usr/bin/env node
// swe-tool-backed-artifact - synthesize SWE artifacts through repo tools.
//
// Generic artifact finalization can be useful for text/code benchmarks, but SWE
// patches are brittle when generated as raw diff text. This component makes the
// delegate-finalizer contract tool-first: inspect the checkout, build/check a
// patch, run a public command, then submit the best patch.

import { fileURLToPath } from "node:url";

export const SWE_TOOL_BACKED_ARTIFACT_PROTOCOL = "omega-swe-tool-backed-artifact/v0";

function clean(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function multiline(value, max = 12000) {
  return String(value == null ? "" : value).replace(/\r/g, "").trim().slice(0, max);
}

function toolName(toolDef) {
  return clean(
    (toolDef && (toolDef.name || toolDef.id)) ||
    (toolDef && toolDef.spec && (toolDef.spec.name || toolDef.spec.id)) ||
    "",
    120,
  );
}

function toolSet(tools = []) {
  return new Set((Array.isArray(tools) ? tools : []).map(toolName).filter(Boolean));
}

function usedToolSet(usedTools = []) {
  return new Set((Array.isArray(usedTools) ? usedTools : []).map((x) => clean(x, 120)).filter(Boolean));
}

const INSPECTION_TOOLS = new Set(["list_dir", "grep", "read_file"]);
const PATCH_BUILDER_TOOLS = new Set(["make_patch", "check_patch_applies"]);
const PROOF_TOOLS = new Set(["run_command"]);
const SUBMIT_TOOLS = new Set(["propose_solution"]);
const TERMINAL_SUBMIT_REQUIRED_REASONS = new Set([
  "post-proof-submit-required",
  "proof-budget-before-submit",
]);

function envFlag(env, key, fallback = true) {
  const raw = env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
  if (raw == null || raw === "") return fallback;
  return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase());
}

function envInt(env, key, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const raw = env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function sweRoleWallHintMs(env) {
  return Math.max(
    0,
    envInt(env, "OMEGA_ORG_CELL_ROLE_SWE_WALL_MS", 0, 0),
    envInt(env, "OMEGA_ORG_HEAVY_WALL_MS", 0, 0),
    envInt(env, "OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_DEFAULT_MS", 0, 0),
  );
}

function sweRoleTurnsHint(env) {
  return Math.max(
    0,
    envInt(env, "OMEGA_ORG_CELL_ROLE_SWE_TURNS", 0, 0, 4096),
    envInt(env, "OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_DEFAULT_TURNS", 0, 0, 4096),
  );
}

export function sweToolBackedArtifactBudget({
  benchmark = "",
  requestedTimeoutMs = 0,
  env = process.env,
} = {}) {
  const bench = clean(benchmark, 40).toLowerCase();
  const requested = Math.floor(Number(requestedTimeoutMs) || 0);
  const isSwe = bench === "swe";
  const allowSmall = envFlag(env, "OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_ALLOW_SMALL_BUDGET", false);
  const roleWallMs = isSwe ? sweRoleWallHintMs(env) : 0;
  const roleTurns = isSwe ? sweRoleTurnsHint(env) : 0;
  const defaultTotalMs = isSwe ? Math.max(300000, roleWallMs) : 120000;
  const minTotalMs = isSwe && !allowSmall ? Math.max(300000, roleWallMs) : 5000;
  const totalMs = Math.max(
    5000,
    minTotalMs,
    envInt(env, "OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_MS", Math.max(requested || 0, defaultTotalMs), 5000),
  );
  const maxAttempts = Math.max(1, envInt(env, "OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_ATTEMPTS", isSwe ? 2 : 1, 1, 8));
  const minTurns = isSwe && !allowSmall ? Math.max(32, roleTurns ? Math.ceil(roleTurns / 4) : 32) : 2;
  const defaultTurns = isSwe ? Math.max(minTurns, roleTurns ? Math.ceil(roleTurns / 2) : 32) : 10;
  const maxTurns = Math.max(minTurns, envInt(env, "OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_TURNS", defaultTurns, 2, 512));
  const defaultRetryReserveMs = maxAttempts > 1
    ? Math.min(isSwe ? 180000 : 60000, Math.max(isSwe ? 60000 : 15000, Math.floor(totalMs / 3)))
    : 0;
  const retryReserveMs = maxAttempts > 1
    ? Math.min(
      Math.max(5000, envInt(env, "OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_RETRY_RESERVE_MS", defaultRetryReserveMs, 5000)),
      Math.max(5000, totalMs - 5000),
    )
    : 0;
  return {
    protocol: SWE_TOOL_BACKED_ARTIFACT_PROTOCOL,
    benchmark: bench,
    requestedTimeoutMs: Math.max(0, requested),
    totalMs,
    maxAttempts,
    maxTurns,
    retryReserveMs,
    roleWallMs,
    roleTurns,
    reason: isSwe ? "swe-tool-backed-artifact-heavy-budget" : "non-swe-default-budget",
  };
}

export function createSweToolBackedArtifactProgressState({ env = process.env } = {}) {
  return {
    protocol: SWE_TOOL_BACKED_ARTIFACT_PROTOCOL,
    maxInspectionBeforePatch: envInt(env, "OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_MAX_INSPECTION_BEFORE_PATCH", 4, 1, 64),
    maxInspectionAfterPatch: envInt(env, "OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_MAX_INSPECTION_AFTER_PATCH", 2, 0, 32),
    maxProofBeforeSubmit: envInt(env, "OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_MAX_PROOF_BEFORE_SUBMIT", 4, 1, 32),
    requireRunCommand: envFlag(env, "OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_REQUIRE_RUN_COMMAND", true),
    usedTools: [],
    blockedTools: [],
    failedTools: [],
    counts: {
      inspection: 0,
      patchBuilder: 0,
      proof: 0,
      submit: 0,
      other: 0,
      blocked: 0,
      failed: 0,
    },
  };
}

function progressCount(state, key) {
  return Math.max(0, Math.floor(Number(state && state.counts && state.counts[key]) || 0));
}

export function sweToolBackedArtifactToolResultFailed(result = {}) {
  if (!result || typeof result !== "object") return false;
  if (result.blocked === true) return true;
  const hasExecutionPayload =
    result.exitCode != null ||
    result.patchApplied != null ||
    result.applied != null ||
    result.candidateQueued != null ||
    result.verified != null ||
    clean(result.stdout || "", 1).length > 0 ||
    clean(result.stderr || "", 1).length > 0;
  if (result.ok === false && !hasExecutionPayload) return true;
  const err = clean(result.error || "", 240);
  return !!(err && !hasExecutionPayload);
}

function boundedStateInt(value, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function summarizeSweToolBackedArtifactProgressState(state = {}) {
  const used = Array.isArray(state.usedTools) ? state.usedTools.map((x) => clean(x, 120)).filter(Boolean) : [];
  const blocked = Array.isArray(state.blockedTools) ? state.blockedTools.map((x) => clean(x, 120)).filter(Boolean) : [];
  const failed = Array.isArray(state.failedTools) ? state.failedTools.map((x) => clean(x, 120)).filter(Boolean) : [];
  return {
    protocol: SWE_TOOL_BACKED_ARTIFACT_PROTOCOL,
    maxInspectionBeforePatch: boundedStateInt(state.maxInspectionBeforePatch, 4, 1),
    maxInspectionAfterPatch: boundedStateInt(state.maxInspectionAfterPatch, 0, 0),
    maxProofBeforeSubmit: boundedStateInt(state.maxProofBeforeSubmit, 4, 1),
    requireRunCommand: state.requireRunCommand !== false,
    usedTools: [...new Set(used)].sort(),
    blockedTools: [...new Set(blocked)].sort(),
    failedTools: [...new Set(failed)].sort(),
    counts: {
      inspection: progressCount(state, "inspection"),
      patchBuilder: progressCount(state, "patchBuilder"),
      proof: progressCount(state, "proof"),
      submit: progressCount(state, "submit"),
      other: progressCount(state, "other"),
      blocked: progressCount(state, "blocked"),
      failed: progressCount(state, "failed"),
    },
  };
}

export function sweToolBackedArtifactToolPolicy({
  toolName = "",
  state = null,
  env = process.env,
} = {}) {
  const name = clean(toolName, 120);
  const s = state || createSweToolBackedArtifactProgressState({ env });
  const maxInspectionBeforePatch = boundedStateInt(
    s.maxInspectionBeforePatch,
    envInt(env, "OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_MAX_INSPECTION_BEFORE_PATCH", 4, 1, 64),
    1,
    64,
  );
  const maxInspectionAfterPatch = boundedStateInt(
    s.maxInspectionAfterPatch,
    envInt(env, "OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_MAX_INSPECTION_AFTER_PATCH", 2, 0, 32),
    0,
    32,
  );
  const maxProofBeforeSubmit = boundedStateInt(
    s.maxProofBeforeSubmit,
    envInt(env, "OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_MAX_PROOF_BEFORE_SUBMIT", 4, 1, 32),
    1,
    32,
  );
  const requireRunCommand = s.requireRunCommand !== false && envFlag(env, "OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_REQUIRE_RUN_COMMAND", true);
  const patchBuilderUsed = progressCount(s, "patchBuilder") > 0;
  const proofUsed = progressCount(s, "proof") > 0;
  const inspectionCount = progressCount(s, "inspection");
  const proofCount = progressCount(s, "proof");
  const base = {
    protocol: SWE_TOOL_BACKED_ARTIFACT_PROTOCOL,
    toolName: name,
    maxInspectionBeforePatch,
    maxInspectionAfterPatch,
    maxProofBeforeSubmit,
    requireRunCommand,
    patchBuilderUsed,
    proofUsed,
    action: "allow",
    reason: "tool-allowed",
    hint: "",
  };
  if (!name) return { ...base, action: "allow", reason: "unknown-tool" };
  if (INSPECTION_TOOLS.has(name) && !patchBuilderUsed && progressCount(s, "inspection") >= maxInspectionBeforePatch) {
    return {
      ...base,
      action: "block",
      reason: "inspection-budget-before-patch",
      hint: "Enough inspection has happened for this SWE finalizer. Use make_patch or check_patch_applies next, then run_command with the patch.",
    };
  }
  if (INSPECTION_TOOLS.has(name) && patchBuilderUsed && proofUsed) {
    return {
      ...base,
      action: "block",
      reason: "post-proof-submit-required",
      hint: "A patch has already been built and a proof command has run. Submit the best checked patch with propose_solution, or revise it with make_patch/check_patch_applies.",
    };
  }
  if (INSPECTION_TOOLS.has(name) && patchBuilderUsed && inspectionCount >= maxInspectionBeforePatch + maxInspectionAfterPatch) {
    return {
      ...base,
      action: "block",
      reason: "inspection-budget-after-patch",
      hint: "Post-patch inspection budget is exhausted. Run a public command with the current patch, revise via make_patch/check_patch_applies, or submit with propose_solution after proof.",
    };
  }
  if (PROOF_TOOLS.has(name) && patchBuilderUsed && proofCount >= maxProofBeforeSubmit) {
    return {
      ...base,
      action: "block",
      reason: "proof-budget-before-submit",
      hint: "Enough proof commands have run for this patch. Submit the best checked patch with propose_solution, or revise it with make_patch/check_patch_applies before more proof.",
    };
  }
  if (SUBMIT_TOOLS.has(name) && !patchBuilderUsed) {
    return {
      ...base,
      action: "block",
      reason: "submit-before-patch-builder",
      hint: "Build or validate a patch with make_patch/check_patch_applies before propose_solution.",
    };
  }
  if (SUBMIT_TOOLS.has(name) && requireRunCommand && !proofUsed) {
    return {
      ...base,
      action: "block",
      reason: "submit-before-run-command",
      hint: "Run a public repo command with run_command using the patch before propose_solution.",
    };
  }
  return base;
}

export function sweToolBackedArtifactTerminalBlock(decision = {}, state = null) {
  const reason = clean(decision && decision.reason, 120);
  const progress = summarizeSweToolBackedArtifactProgressState(state || {});
  const terminal = !!(
    decision &&
    decision.action === "block" &&
    TERMINAL_SUBMIT_REQUIRED_REASONS.has(reason) &&
    progress.counts &&
    Number(progress.counts.patchBuilder || 0) > 0 &&
    Number(progress.counts.proof || 0) > 0
  );
  return {
    protocol: SWE_TOOL_BACKED_ARTIFACT_PROTOCOL,
    terminal,
    reason,
    hint: clean(decision && decision.hint, 240),
    progress,
  };
}

export function recordSweToolBackedArtifactToolCall(state = null, toolName = "", result = {}) {
  const s = state || createSweToolBackedArtifactProgressState();
  if (!s.counts) s.counts = {};
  const name = clean(toolName, 120);
  if (result && result.blocked === true) {
    s.counts.blocked = progressCount(s, "blocked") + 1;
    if (!Array.isArray(s.blockedTools)) s.blockedTools = [];
    if (name) s.blockedTools.push(name);
    return summarizeSweToolBackedArtifactProgressState(s);
  }
  if (sweToolBackedArtifactToolResultFailed(result)) {
    s.counts.failed = progressCount(s, "failed") + 1;
    if (!Array.isArray(s.failedTools)) s.failedTools = [];
    if (name) s.failedTools.push(name);
    return summarizeSweToolBackedArtifactProgressState(s);
  }
  if (name) {
    if (!Array.isArray(s.usedTools)) s.usedTools = [];
    s.usedTools.push(name);
  }
  if (INSPECTION_TOOLS.has(name)) s.counts.inspection = progressCount(s, "inspection") + 1;
  else if (PATCH_BUILDER_TOOLS.has(name)) s.counts.patchBuilder = progressCount(s, "patchBuilder") + 1;
  else if (PROOF_TOOLS.has(name)) s.counts.proof = progressCount(s, "proof") + 1;
  else if (SUBMIT_TOOLS.has(name)) s.counts.submit = progressCount(s, "submit") + 1;
  else if (name) s.counts.other = progressCount(s, "other") + 1;
  return summarizeSweToolBackedArtifactProgressState(s);
}

export function sweToolBackedArtifactDecision({
  benchmark = "",
  reason = "",
  tools = [],
  env = process.env,
} = {}) {
  const bench = clean(benchmark, 40).toLowerCase();
  const enabled = envFlag(env, "OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT", true);
  const names = toolSet(tools);
  const hasRepoRead = names.has("read_file") || names.has("grep") || names.has("list_dir");
  const hasPatchBuilder = names.has("make_patch") || names.has("check_patch_applies");
  const hasRunCommand = names.has("run_command");
  const hasSubmit = names.has("propose_solution");
  const shouldRun = enabled && bench === "swe" && hasRepoRead && hasPatchBuilder && hasRunCommand && hasSubmit;
  return {
    protocol: SWE_TOOL_BACKED_ARTIFACT_PROTOCOL,
    enabled,
    benchmark: bench,
    reason: clean(reason, 160),
    shouldRun,
    decisionReason: !enabled
      ? "disabled"
      : bench !== "swe"
        ? "not-swe"
        : !hasRepoRead
          ? "missing-repo-read-tool"
          : !hasPatchBuilder
            ? "missing-patch-builder-tool"
            : !hasRunCommand
              ? "missing-run-command-tool"
              : !hasSubmit
                ? "missing-submit-tool"
                : "tool-backed-swe-artifact-ready",
    tools: {
      hasRepoRead,
      hasPatchBuilder,
      hasRunCommand,
      hasSubmit,
      names: [...names].sort(),
    },
  };
}

export function renderSweToolBackedArtifactPrompt({
  role = "swe_artifact_surgeon",
  reason = "missing-artifact",
  taskBrief = "",
  priorWork = "",
  instruction = "",
  retry = null,
} = {}) {
  const retryBlock = retry && retry.reason ? [
    "PREVIOUS FINALIZER ATTEMPT WAS NOT GOOD ENOUGH:",
    "Reason: " + clean(retry.reason, 240),
    "Used tools: " + (Array.isArray(retry.usedTools) && retry.usedTools.length ? retry.usedTools.join(", ") : "(none)"),
    "This retry must not stop after inspection. Use make_patch or check_patch_applies, then run_command, then propose_solution if a patch is clean enough.",
  ].join("\n") : "";
  const instructions = [
    "SWE TOOL-BACKED ARTIFACT (" + SWE_TOOL_BACKED_ARTIFACT_PROTOCOL + ")",
    "You are finalizing a SWE patch for role `" + clean(role, 120) + "` because: " + clean(reason, 220) + ".",
    "Do not hand-write fragile unified-diff hunks from memory.",
    "Use repo tools first: list_dir/grep/read_file to inspect the current buggy checkout.",
    "Prefer make_patch with exact oldText/newText copied from read_file output. For a full diff, call check_patch_applies before proposing it.",
    "Use run_command to reproduce or test the patch in the real task image. Applying cleanly is not verification.",
    "Do not submit comment-only, docstring-only, placeholder, dummy, or workflow-unblocking patches; candidate-patch-nonvacuity rejects them before readiness.",
    "Only call propose_solution({patch}) for the cleanest patch you have checked. If run_command verifies it, submit that exact patch.",
    "A finalizer attempt is incomplete if it never uses make_patch/check_patch_applies or never runs run_command.",
    "If you cannot produce a clean patch after that workflow, report the exact blocker in normal text and do not invent a diff-looking artifact.",
  ].join("\n");
  const prompt = [
    instructions,
    retryBlock,
    "",
    "CURRENT TASK BRIEF:",
    multiline(taskBrief, 5000),
    "",
    "ROLE FINALIZATION INSTRUCTION:",
    multiline(instruction, 2500),
    "",
    "PRIOR ROLE WORK / TEAM CONTEXT:",
    multiline(priorWork, 10000),
    "",
    "Required workflow:",
    "1. Inspect the file(s) you will edit.",
    "2. Build a patch with make_patch, or validate a full diff with check_patch_applies.",
    "3. Run a public repo command with run_command and the patch applied.",
    "4. Submit exactly one best patch with propose_solution.",
  ].filter(Boolean).join("\n");
  return { protocol: SWE_TOOL_BACKED_ARTIFACT_PROTOCOL, instructions, prompt };
}

export function sweToolBackedArtifactOutcome({
  candidateQueued = false,
  verifiedQueued = false,
  usedTools = [],
  contentChars = 0,
  error = "",
  requireRunCommand = true,
} = {}) {
  const names = usedToolSet(usedTools);
  const hasPatchBuilderUse = names.has("make_patch") || names.has("check_patch_applies");
  const hasRunCommandUse = names.has("run_command");
  const hasSubmitUse = names.has("propose_solution");
  const queued = !!candidateQueued;
  const verified = !!verifiedQueued;
  const err = clean(error, 300);
  let reason = "tool-backed-artifact-complete";
  let needsRetry = false;
  if (err) {
    reason = "tool-backed-artifact-error";
    needsRetry = /wall|timeout|timed out/i.test(err);
  } else if (verified) {
    reason = "verified-candidate-queued";
  } else if (!hasPatchBuilderUse) {
    reason = "no-patch-builder-used";
    needsRetry = true;
  } else if (requireRunCommand && !hasRunCommandUse) {
    reason = queued ? "queued-without-run-command" : "patch-builder-without-run-command";
    needsRetry = true;
  } else if (!queued) {
    reason = hasSubmitUse ? "submit-used-no-candidate" : "no-clean-swe-patch";
    needsRetry = true;
  } else if (requireRunCommand && hasRunCommandUse && !verified) {
    reason = "queued-but-unverified";
    needsRetry = true;
  } else if (queued) {
    reason = "candidate-queued";
  } else if (Number(contentChars) <= 0) {
    reason = "empty-finalizer-output";
    needsRetry = true;
  }
  return {
    protocol: SWE_TOOL_BACKED_ARTIFACT_PROTOCOL,
    ok: verified || queued,
    candidateQueued: queued,
    verifiedQueued: verified,
    usedTools: [...names].sort(),
    hasPatchBuilderUse,
    hasRunCommandUse,
    hasSubmitUse,
    requireRunCommand: !!requireRunCommand,
    contentChars: Math.max(0, Math.floor(Number(contentChars) || 0)),
    error: err,
    reason,
    needsRetry,
  };
}

export function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[swe-tool-backed-artifact-selftest] FAIL " + name);
    }
  };
  const tools = ["read_file", "make_patch", "run_command", "propose_solution"].map((name) => ({ name }));
  const active = sweToolBackedArtifactDecision({ benchmark: "swe", reason: "missing-artifact", tools, env: {} });
  ok("runs for SWE with required tools", active.shouldRun && active.decisionReason === "tool-backed-swe-artifact-ready");
  ok("rejects non-SWE", sweToolBackedArtifactDecision({ benchmark: "tb2", tools, env: {} }).decisionReason === "not-swe");
  ok("requires patch builder", sweToolBackedArtifactDecision({ benchmark: "swe", tools: [{ name: "read_file" }, { name: "run_command" }, { name: "propose_solution" }], env: {} }).decisionReason === "missing-patch-builder-tool");
  ok("requires submit tool", sweToolBackedArtifactDecision({ benchmark: "swe", tools: [{ name: "read_file" }, { name: "make_patch" }, { name: "run_command" }], env: {} }).decisionReason === "missing-submit-tool");
  ok("can be disabled", sweToolBackedArtifactDecision({ benchmark: "swe", tools, env: { OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT: "0" } }).decisionReason === "disabled");
  const budget = sweToolBackedArtifactBudget({ benchmark: "swe", requestedTimeoutMs: 120000, env: {} });
  ok("swe default budget is heavy enough for tool finalization", budget.totalMs >= 300000 && budget.maxTurns >= 32 && budget.maxAttempts >= 2);
  const lowBudgetOverride = sweToolBackedArtifactBudget({ benchmark: "swe", requestedTimeoutMs: 120000, env: { OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_MS: "180000", OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_TURNS: "10" } });
  ok("low env overrides cannot shrink SWE below heavy floor", lowBudgetOverride.totalMs >= 300000 && lowBudgetOverride.maxTurns >= 32);
  const roleBudgetOverride = sweToolBackedArtifactBudget({
    benchmark: "swe",
    requestedTimeoutMs: 120000,
    env: {
      OMEGA_ORG_CELL_ROLE_SWE_WALL_MS: "900000",
      OMEGA_ORG_CELL_ROLE_SWE_TURNS: "256",
      OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_MS: "180000",
      OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_TURNS: "10",
    },
  });
  ok("role wall prevents deep SWE probes from shrinking artifact finalizer", roleBudgetOverride.totalMs >= 900000 && roleBudgetOverride.maxTurns >= 64);
  const highBudgetOverride = sweToolBackedArtifactBudget({ benchmark: "swe", requestedTimeoutMs: 120000, env: { OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_MS: "420000", OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_TURNS: "48" } });
  ok("high budget env overrides are respected", highBudgetOverride.totalMs === 420000 && highBudgetOverride.maxTurns === 48);
  const smallBudgetOverride = sweToolBackedArtifactBudget({ benchmark: "swe", requestedTimeoutMs: 120000, env: { OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_ALLOW_SMALL_BUDGET: "1", OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_MS: "180000", OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_TURNS: "10" } });
  ok("explicit small-budget escape hatch works", smallBudgetOverride.totalMs === 180000 && smallBudgetOverride.maxTurns === 10);
  const rendered = renderSweToolBackedArtifactPrompt({
    role: "patch_surgeon",
    reason: "missing-artifact",
    taskBrief: "Fix repo bug.",
    priorWork: "Candidate failed because corrupt patch at line 12.",
    instruction: "Produce one final patch.",
  });
  ok("prompt requires tool-backed workflow", /make_patch/.test(rendered.prompt) && /check_patch_applies/.test(rendered.prompt) && /run_command/.test(rendered.prompt));
  ok("prompt forbids dummy/no-op patches", /comment-only/.test(rendered.prompt) && /candidate-patch-nonvacuity/.test(rendered.prompt));
  ok("prompt preserves prior evidence", /corrupt patch/.test(rendered.prompt));
  const idleOutcome = sweToolBackedArtifactOutcome({ candidateQueued: false, usedTools: ["read_file", "grep"], contentChars: 10 });
  ok("outcome retries inspection-only attempts", idleOutcome.needsRetry && idleOutcome.reason === "no-patch-builder-used");
  const unverifiedOutcome = sweToolBackedArtifactOutcome({ candidateQueued: true, usedTools: ["read_file", "make_patch"], contentChars: 10 });
  ok("outcome retries queued patch without run command", unverifiedOutcome.needsRetry && unverifiedOutcome.reason === "queued-without-run-command");
  const timeoutOutcome = sweToolBackedArtifactOutcome({ candidateQueued: false, usedTools: [], error: "swe tool-backed artifact wall 60000ms" });
  ok("outcome retries wall timeout attempts", timeoutOutcome.needsRetry && timeoutOutcome.reason === "tool-backed-artifact-error");
  const verifiedOutcome = sweToolBackedArtifactOutcome({ candidateQueued: true, verifiedQueued: true, usedTools: ["make_patch", "run_command", "propose_solution"], contentChars: 10 });
  ok("outcome accepts verified candidate", verifiedOutcome.ok && !verifiedOutcome.needsRetry && verifiedOutcome.reason === "verified-candidate-queued");
  const progress = createSweToolBackedArtifactProgressState({ env: {} });
  for (let i = 0; i < 4; i++) recordSweToolBackedArtifactToolCall(progress, "read_file");
  ok("progress policy blocks inspection-only loops", sweToolBackedArtifactToolPolicy({ toolName: "grep", state: progress, env: {} }).reason === "inspection-budget-before-patch");
  ok("progress policy blocks submit before patch builder", sweToolBackedArtifactToolPolicy({ toolName: "propose_solution", state: progress, env: {} }).reason === "submit-before-patch-builder");
  recordSweToolBackedArtifactToolCall(progress, "make_patch");
  ok("progress policy allows inspection after patch builder", sweToolBackedArtifactToolPolicy({ toolName: "read_file", state: progress, env: {} }).action === "allow");
  ok("progress policy blocks submit before run_command", sweToolBackedArtifactToolPolicy({ toolName: "propose_solution", state: progress, env: {} }).reason === "submit-before-run-command");
  const failedProof = createSweToolBackedArtifactProgressState({ env: {} });
  recordSweToolBackedArtifactToolCall(failedProof, "make_patch");
  const failedProofSummary = recordSweToolBackedArtifactToolCall(failedProof, "run_command", { ok: false, error: "no SWE task context for run_command (need the current task's image)" });
  ok("failed run_command does not count as proof", failedProofSummary.counts.proof === 0 && failedProofSummary.counts.failed === 1 && failedProofSummary.failedTools.includes("run_command"));
  ok("failed run_command still blocks submit", sweToolBackedArtifactToolPolicy({ toolName: "propose_solution", state: failedProof, env: {} }).reason === "submit-before-run-command");
  const realFailingCommand = createSweToolBackedArtifactProgressState({ env: {} });
  recordSweToolBackedArtifactToolCall(realFailingCommand, "make_patch");
  const realFailingSummary = recordSweToolBackedArtifactToolCall(realFailingCommand, "run_command", { exitCode: 1, stdout: "1 failed", stderr: "" });
  ok("real nonzero run_command counts as proof signal", realFailingSummary.counts.proof === 1 && realFailingSummary.usedTools.includes("run_command"));
  recordSweToolBackedArtifactToolCall(progress, "run_command");
  ok("progress policy blocks inspection after proof", sweToolBackedArtifactToolPolicy({ toolName: "read_file", state: progress, env: {} }).reason === "post-proof-submit-required");
  ok("progress policy allows submit after patch and run command", sweToolBackedArtifactToolPolicy({ toolName: "propose_solution", state: progress, env: {} }).action === "allow");
  const terminalBlock = sweToolBackedArtifactTerminalBlock(sweToolBackedArtifactToolPolicy({ toolName: "read_file", state: progress, env: {} }), progress);
  ok("submit-required block is terminal for the current attempt", terminalBlock.terminal && terminalBlock.reason === "post-proof-submit-required");
  const zeroPostPatchInspection = createSweToolBackedArtifactProgressState({ env: { OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_MAX_INSPECTION_AFTER_PATCH: "0" } });
  for (let i = 0; i < 4; i++) recordSweToolBackedArtifactToolCall(zeroPostPatchInspection, "read_file");
  recordSweToolBackedArtifactToolCall(zeroPostPatchInspection, "make_patch");
  ok("progress policy respects zero post-patch inspection budget", sweToolBackedArtifactToolPolicy({ toolName: "read_file", state: zeroPostPatchInspection, env: {} }).reason === "inspection-budget-after-patch");
  const proofLoop = createSweToolBackedArtifactProgressState({ env: { OMEGA_ORG_SWE_TOOL_BACKED_ARTIFACT_MAX_PROOF_BEFORE_SUBMIT: "2" } });
  recordSweToolBackedArtifactToolCall(proofLoop, "make_patch");
  recordSweToolBackedArtifactToolCall(proofLoop, "run_command");
  recordSweToolBackedArtifactToolCall(proofLoop, "run_command");
  ok("progress policy blocks proof loops before submit", sweToolBackedArtifactToolPolicy({ toolName: "run_command", state: proofLoop, env: {} }).reason === "proof-budget-before-submit");
  const proofTerminal = sweToolBackedArtifactTerminalBlock(sweToolBackedArtifactToolPolicy({ toolName: "run_command", state: proofLoop, env: {} }), proofLoop);
  ok("proof-budget block is terminal for the current attempt", proofTerminal.terminal && proofTerminal.reason === "proof-budget-before-submit");
  ok("progress summary records tool use", summarizeSweToolBackedArtifactProgressState(progress).usedTools.includes("make_patch"));
  console.log("[swe-tool-backed-artifact-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}

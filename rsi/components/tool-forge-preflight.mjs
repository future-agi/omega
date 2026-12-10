#!/usr/bin/env node
// tool-forge-preflight - make the tool lane decide reuse/forge early.
//
// Tool exposure and pressure are necessary but not sufficient: a toolsmith can
// still spend the whole wall in terminal work. This component turns active
// tool-use pressure into a small, auditable contract: tool-focused roles must
// search the archive before long direct execution, then make a concrete
// reuse/forge/repair decision instead of treating a token search as enough.

import { fileURLToPath } from "node:url";

export const TOOL_FORGE_PREFLIGHT_PROTOCOL = "omega-tool-forge-preflight/v0";

export const TOOL_FORGE_PREFLIGHT_SATISFY_TOOLS = new Set([
  "search_tools",
  "use_tool",
  "forge_tool",
  "improve_tool",
]);

export const TOOL_FORGE_PREFLIGHT_DECISION_TOOLS = new Set([
  "use_tool",
  "forge_tool",
  "improve_tool",
]);

export const TOOL_FORGE_PREFLIGHT_BLOCKED_TOOLS = new Set([
  "terminal_exec",
  "run_bash",
  "run_python",
  "write_file",
  "edit_file",
  "run_task_smoke",
  "make_patch",
]);

function clean(value, max = 240) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function envFlagOff(env, name) {
  return String((env || {})[name] || "").trim() === "0";
}

export function toolForgePreflightApplies(input = {}) {
  const env = input.env || {};
  if (envFlagOff(env, "OMEGA_TOOL_FORGE_PREFLIGHT")) return false;
  const benchmark = clean(input.benchmark || input.task?.benchmark, 80);
  const role = clean(input.role || input.member, 120).toLowerCase();
  const pressure = input.pressure || {};
  const heavy = benchmark === "tb2" || benchmark === "swe";
  const pressureActive = pressure.active === true || String(pressure.severity || "") === "high";
  // In the live committee runner the lead builds a shared tool surface that
  // role agents inherit. Include lead so the shared surface gets the same
  // preflight that a directly-wrapped toolsmith surface would get.
  const defaultRoles = /(^|[:/_-])(lead|toolsmith|dependency_mechanic|environment_operator)([:/_-]|$)/;
  const roleMatches = defaultRoles.test(role);
  if (String(env.OMEGA_TOOL_FORGE_PREFLIGHT_ALL_ROLES || "") === "1") return heavy && pressureActive;
  return heavy && pressureActive && roleMatches;
}

export function buildToolForgePreflight(input = {}) {
  const active = toolForgePreflightApplies(input);
  const benchmark = clean(input.benchmark || input.task?.benchmark, 80);
  const taskId = clean(input.taskId || input.task?.id || input.task?.taskId || input.task?.name, 180);
  const member = clean(input.member || input.role, 120);
  const maxDenials = Math.max(0, Number(input.maxDenials ?? input.env?.OMEGA_TOOL_FORGE_PREFLIGHT_MAX_DENIALS ?? 3) || 0);
  const requireDecisionAfterSearch = active && String(input.env?.OMEGA_TOOL_FORGE_PREFLIGHT_DECISION_AFTER_SEARCH || "1") !== "0";
  const releaseEmptySearch = String(input.env?.OMEGA_TOOL_FORGE_PREFLIGHT_RELEASE_EMPTY_SEARCH || "1") !== "0";
  const prompt = active ? [
    "TOOL FORGE PREFLIGHT (" + TOOL_FORGE_PREFLIGHT_PROTOCOL + "):",
    "- You are in a tool-focused lane under active tool-use pressure.",
    "- Before terminal/file/smoke-test work, call search_tools once with the reusable capability you are about to need.",
    "- After search_tools, make a concrete tool decision before direct work: call use_tool for a relevant fit, forge_tool for a missing reusable pure helper, or improve_tool for an unhealthy archived tool.",
    "- Do not forge task-answer shortcuts. If search finds no reusable tool, continue with direct task progress rather than forging a task-answer shortcut.",
  ].join("\n") : "";
  return {
    protocol: TOOL_FORGE_PREFLIGHT_PROTOCOL,
    active,
    benchmark,
    task: taskId,
    member,
    maxDenials,
    requiredTool: "search_tools",
    requireDecisionAfterSearch,
    releaseEmptySearch,
    satisfyTools: [...TOOL_FORGE_PREFLIGHT_SATISFY_TOOLS],
    decisionTools: [...TOOL_FORGE_PREFLIGHT_DECISION_TOOLS],
    blockedTools: [...TOOL_FORGE_PREFLIGHT_BLOCKED_TOOLS],
    prompt,
  };
}

export function renderToolForgePreflightPrompt(plan) {
  return plan && plan.active ? plan.prompt : "";
}

export function toolForgePreflightAuditRow(input = {}) {
  const plan = input.plan && input.plan.protocol === TOOL_FORGE_PREFLIGHT_PROTOCOL
    ? input.plan
    : buildToolForgePreflight(input);
  return {
    ts: input.ts || new Date().toISOString(),
    kind: "tool-forge-preflight",
    protocol: TOOL_FORGE_PREFLIGHT_PROTOCOL,
    benchmark: plan.benchmark,
    task: plan.task,
    member: clean(input.member || plan.member, 120),
    subtaskId: clean(input.subtaskId, 160),
    event: clean(input.event || (plan.active ? "required" : "inactive"), 80),
    active: plan.active,
    requiredTool: plan.requiredTool,
    stage: clean(input.stage, 80),
    toolName: clean(input.toolName, 120),
    denialCount: Math.max(0, Number(input.denialCount) || 0),
    maxDenials: plan.maxDenials,
    searched: input.searched === true,
    decisionRequired: input.decisionRequired === true,
    resultToolCount: input.resultToolCount === undefined ? "" : Math.max(0, Number(input.resultToolCount) || 0),
    reason: clean(input.reason, 500),
  };
}

export function createToolForgePreflightState(plan) {
  return {
    active: !!(plan && plan.active),
    requireDecisionAfterSearch: !!(plan && plan.requireDecisionAfterSearch),
    releaseEmptySearch: plan && plan.releaseEmptySearch !== false,
    searched: false,
    decisionRequired: false,
    satisfied: false,
    denials: 0,
    maxDenials: Math.max(0, Number(plan && plan.maxDenials) || 0),
  };
}

export function observeToolForgePreflightCall(state, toolName) {
  if (!state || !state.active) return { action: "inactive" };
  const name = clean(toolName, 120);
  if (name === "search_tools") {
    state.searched = true;
    if (!state.requireDecisionAfterSearch) state.satisfied = true;
    return { action: state.requireDecisionAfterSearch ? "searched" : "satisfied", toolName: name };
  }
  if (TOOL_FORGE_PREFLIGHT_DECISION_TOOLS.has(name)) {
    state.decisionRequired = false;
    state.satisfied = true;
    return { action: "satisfied", toolName: name };
  }
  const blockingDirect = TOOL_FORGE_PREFLIGHT_BLOCKED_TOOLS.has(name);
  const needsSearch = !state.searched;
  const needsDecision = state.requireDecisionAfterSearch && state.decisionRequired && !state.satisfied;
  if ((needsSearch || needsDecision) && blockingDirect && state.denials < state.maxDenials) {
    state.denials += 1;
    return {
      action: "block",
      toolName: name,
      denialCount: state.denials,
      stage: needsSearch ? "search" : "decision",
      reason: needsSearch
        ? "tool-focused lane must call search_tools before long direct execution"
        : "tool-focused lane searched; call use_tool, forge_tool, or improve_tool before continuing direct execution",
    };
  }
  if ((needsSearch || needsDecision) && blockingDirect) {
    state.satisfied = true;
    state.decisionRequired = false;
    return {
      action: "release",
      toolName: name,
      denialCount: state.denials,
      stage: needsSearch ? "search" : "decision",
      reason: "preflight denial budget exhausted; allowing progress",
    };
  }
  return { action: "allow", toolName: name };
}

export function observeToolForgePreflightResult(state, toolName, result) {
  if (!state || !state.active || !state.requireDecisionAfterSearch) return { action: "inactive" };
  const name = clean(toolName, 120);
  if (name !== "search_tools") return { action: "allow", toolName: name };
  const tools = Array.isArray(result && result.tools) ? result.tools : [];
  if (!tools.length && state.releaseEmptySearch) {
    state.decisionRequired = false;
    state.satisfied = true;
    return {
      action: "released",
      toolName: name,
      stage: "decision",
      resultToolCount: 0,
      reason: "search returned no tools; releasing preflight for direct progress",
    };
  }
  state.decisionRequired = true;
  state.satisfied = false;
  return {
    action: "decision_required",
    toolName: name,
    stage: "decision",
    resultToolCount: tools.length,
    reason: tools.length
      ? "search returned candidate tools; require use_tool or an explicit forge/repair decision"
      : "search returned no tools; require forge_tool for a reusable missing helper or an explicit release",
  };
}

export function runToolForgePreflightSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => {
    if (condition) pass += 1;
    else {
      fail += 1;
      console.error("[tool-forge-preflight-selftest] FAIL " + name);
    }
  };

  const plan = buildToolForgePreflight({
    benchmark: "tb2",
    task: { id: "hard" },
    member: "toolsmith",
    pressure: { active: true, severity: "high" },
    env: {},
  });
  ok("active for pressured tb2 toolsmith", plan.active === true);
  ok("prompt requires search", /search_tools/.test(plan.prompt) && /forge_tool/.test(plan.prompt));
  const state = createToolForgePreflightState(plan);
  const first = observeToolForgePreflightCall(state, "terminal_exec");
  ok("blocks direct terminal before search", first.action === "block" && first.denialCount === 1);
  const search = observeToolForgePreflightCall(state, "search_tools");
  ok("search advances preflight", search.action === "searched" && state.searched === true);
  const result = observeToolForgePreflightResult(state, "search_tools", { tools: [] });
  ok("empty search releases for progress", result.action === "released" && state.satisfied === true && state.decisionRequired === false);
  const decisionPlan = buildToolForgePreflight({
    benchmark: "tb2",
    task: { id: "hard" },
    member: "toolsmith",
    pressure: { active: true, severity: "high" },
    env: { OMEGA_TOOL_FORGE_PREFLIGHT_RELEASE_EMPTY_SEARCH: "0" },
  });
  const decisionState = createToolForgePreflightState(decisionPlan);
  observeToolForgePreflightCall(decisionState, "search_tools");
  const configuredDecision = observeToolForgePreflightResult(decisionState, "search_tools", { tools: [] });
  ok("empty search can still require a decision by env", configuredDecision.action === "decision_required" && decisionState.decisionRequired === true);
  const candidateState = createToolForgePreflightState(plan);
  observeToolForgePreflightCall(candidateState, "search_tools");
  const candidateResult = observeToolForgePreflightResult(candidateState, "search_tools", { tools: [{ name: "reader" }] });
  ok("candidate search still requires a tool decision", candidateResult.action === "decision_required" && candidateState.decisionRequired === true);
  const after = observeToolForgePreflightCall(decisionState, "terminal_exec");
  ok("blocks direct execution after undecided search", after.action === "block" && after.stage === "decision");
  const forge = observeToolForgePreflightCall(decisionState, "forge_tool");
  ok("forge satisfies decision gate", forge.action === "satisfied" && decisionState.satisfied === true);
  const finalDirect = observeToolForgePreflightCall(decisionState, "terminal_exec");
  ok("allows direct execution after decision", finalDirect.action === "allow");
  const inactive = buildToolForgePreflight({
    benchmark: "tb2",
    member: "reviewer",
    pressure: { active: true },
    env: {},
  });
  ok("inactive for non-tool role by default", inactive.active === false);
  const sharedLead = buildToolForgePreflight({
    benchmark: "tb2",
    member: "lead",
    pressure: { active: true },
    env: {},
  });
  ok("active for shared lead tool surface", sharedLead.active === true);
  const off = buildToolForgePreflight({
    benchmark: "tb2",
    member: "toolsmith",
    pressure: { active: true },
    env: { OMEGA_TOOL_FORGE_PREFLIGHT: "0" },
  });
  ok("env can disable", off.active === false);
  const row = toolForgePreflightAuditRow({ plan, event: "blocked", toolName: "terminal_exec", denialCount: 1 });
  ok("audit row carries protocol", row.kind === "tool-forge-preflight" && row.protocol === TOOL_FORGE_PREFLIGHT_PROTOCOL);

  console.log("[tool-forge-preflight-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  process.exitCode = runToolForgePreflightSelftest() ? 0 : 1;
}

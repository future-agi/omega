// producer-proof-delegate-discipline - keeps producer-proof delegates from
// drifting into generic inspection loops.
//
// This component is pure policy. The runtime owns tool wrapping, audit writes,
// and candidate queues.
import { fileURLToPath } from "node:url";

export const PRODUCER_PROOF_DELEGATE_DISCIPLINE_PROTOCOL = "omega-producer-proof-delegate-discipline/v0";

function clean(value, max = 2000) {
  return String(value == null ? "" : value).replace(/\r\n/g, "\n").trim().slice(0, max);
}

function normBenchmark(value) {
  const s = clean(value, 80).toLowerCase();
  if (s.includes("tb")) return "tb2";
  if (s.includes("swe")) return "swe";
  if (s.includes("arc")) return "arc";
  return s || "general";
}

function envValue(env, key) {
  return env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
}

function envFlag(env, key, fallback = true) {
  const raw = envValue(env, key);
  if (raw == null || raw === "") return fallback;
  return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase());
}

function envInt(env, key, fallback) {
  const raw = Number(envValue(env, key));
  return Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : fallback;
}

function defaultRequiredTool(benchmark) {
  const bench = normBenchmark(benchmark);
  if (bench === "tb2") return "run_task_smoke";
  if (bench === "swe") return "run_command";
  return "";
}

export function producerProofDelegateDisciplinePlan({
  benchmark = "",
  taskId = "",
  role = "",
  requiredTool = "",
  env = process.env,
} = {}) {
  const bench = normBenchmark(benchmark);
  const required = clean(requiredTool || defaultRequiredTool(bench), 80);
  const enabled = envFlag(env, "OMEGA_ORG_PRODUCER_PROOF_DELEGATE_DISCIPLINE", true);
  const maxSetupCalls = envInt(env, "OMEGA_ORG_PRODUCER_PROOF_MAX_SETUP_CALLS", 4);
  const maxRepairCalls = envInt(env, "OMEGA_ORG_PRODUCER_PROOF_MAX_REPAIR_CALLS", 4);
  const supported = bench === "tb2" || bench === "swe";
  return {
    protocol: PRODUCER_PROOF_DELEGATE_DISCIPLINE_PROTOCOL,
    enabled,
    benchmark: bench,
    taskId: clean(taskId, 160),
    role: clean(role || "test_runner", 120),
    requiredTool: required,
    supported,
    maxSetupCalls,
    maxRepairCalls,
    active: !!(enabled && supported && required),
    reason: !enabled
      ? "disabled"
      : (!supported
          ? "unsupported-benchmark"
          : (required ? "proof-tool-discipline-active" : "missing-required-tool")),
  };
}

export function createProducerProofDelegateDisciplineState(plan = {}) {
  return {
    protocol: PRODUCER_PROOF_DELEGATE_DISCIPLINE_PROTOCOL,
    requiredTool: clean(plan.requiredTool, 80),
    proofCalls: 0,
    nonProofBeforeFirstProof: 0,
    nonProofSinceLastProof: 0,
    blockedCalls: 0,
    lastTool: "",
  };
}

export function observeProducerProofDelegateToolCall(state = {}, plan = {}, toolName = "") {
  const name = clean(toolName, 120);
  const required = clean(plan.requiredTool || state.requiredTool, 80);
  const active = !!(plan && plan.active && required);
  const beforeFirstProof = Number(state.proofCalls || 0) === 0;
  const limit = beforeFirstProof ? Number(plan.maxSetupCalls || 0) : Number(plan.maxRepairCalls || 0);
  const used = beforeFirstProof ? Number(state.nonProofBeforeFirstProof || 0) : Number(state.nonProofSinceLastProof || 0);
  const base = {
    protocol: PRODUCER_PROOF_DELEGATE_DISCIPLINE_PROTOCOL,
    active,
    toolName: name,
    requiredTool: required,
    proofCalls: Number(state.proofCalls || 0),
    nonProofBeforeFirstProof: Number(state.nonProofBeforeFirstProof || 0),
    nonProofSinceLastProof: Number(state.nonProofSinceLastProof || 0),
    maxSetupCalls: Number(plan.maxSetupCalls || 0),
    maxRepairCalls: Number(plan.maxRepairCalls || 0),
    action: "allow",
    reason: "not-active",
  };
  if (!active || !name) return base;
  if (name === required) {
    state.proofCalls = Number(state.proofCalls || 0) + 1;
    state.nonProofSinceLastProof = 0;
    state.lastTool = name;
    return { ...base, action: "allow", reason: "required-proof-tool-called", proofCalls: state.proofCalls };
  }
  if (limit >= 0 && used >= limit) {
    state.blockedCalls = Number(state.blockedCalls || 0) + 1;
    state.lastTool = name;
    return {
      ...base,
      action: "block",
      reason: beforeFirstProof ? "setup-budget-exhausted-before-proof-tool" : "repair-budget-exhausted-before-next-proof-tool",
      blockedCalls: state.blockedCalls,
    };
  }
  if (beforeFirstProof) state.nonProofBeforeFirstProof = used + 1;
  else state.nonProofSinceLastProof = used + 1;
  state.lastTool = name;
  return {
    ...base,
    action: "allow",
    reason: beforeFirstProof ? "setup-call-before-proof-tool" : "repair-call-before-next-proof-tool",
    nonProofBeforeFirstProof: Number(state.nonProofBeforeFirstProof || 0),
    nonProofSinceLastProof: Number(state.nonProofSinceLastProof || 0),
  };
}

export function renderProducerProofDelegateDisciplinePrompt(plan = {}) {
  if (!plan || plan.protocol !== PRODUCER_PROOF_DELEGATE_DISCIPLINE_PROTOCOL || !plan.active) return "";
  return [
    "[PRODUCER-PROOF-DELEGATE-DISCIPLINE]",
    "Required proof tool: " + plan.requiredTool + ".",
    "You may use at most " + plan.maxSetupCalls + " setup/inspection/edit tool call(s) before the first " + plan.requiredTool + " call.",
    "After a failed proof call, you may use at most " + plan.maxRepairCalls + " repair/setup tool call(s) before calling " + plan.requiredTool + " again.",
    "When that budget is exhausted, non-proof tools are blocked; call the proof tool with a public behavioral check.",
    "For TB2, compile-only, bare ./program, file-exists, and image-format-only smoke commands are structural; they do not queue verified candidates. Include a public assertion/sentinel that proves the produced artifact's behavior or required public properties.",
  ].join("\n");
}

export function producerProofDelegateDisciplineAuditRow({
  benchmark = "",
  taskId = "",
  team = "",
  role = "",
  member = "",
  decision = {},
  event = "",
} = {}) {
  return {
    ts: new Date().toISOString(),
    kind: "producer-proof-delegate-discipline",
    protocol: PRODUCER_PROOF_DELEGATE_DISCIPLINE_PROTOCOL,
    benchmark: normBenchmark(benchmark),
    task: clean(taskId, 160),
    team,
    role: clean(role, 120),
    member: clean(member, 160),
    event: clean(event || decision.reason || decision.action, 120),
    decision,
  };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => cond ? pass++ : (fail++, console.error("[producer-proof-delegate-discipline-selftest] FAIL " + name));
  const plan = producerProofDelegateDisciplinePlan({ benchmark: "tb2", taskId: "x", role: "test_runner", env: { OMEGA_ORG_PRODUCER_PROOF_MAX_SETUP_CALLS: "2" } });
  ok("tb2 plan active", plan.active && plan.requiredTool === "run_task_smoke" && plan.maxSetupCalls === 2);
  const state = createProducerProofDelegateDisciplineState(plan);
  ok("first setup allowed", observeProducerProofDelegateToolCall(state, plan, "terminal_exec").action === "allow");
  ok("second setup allowed", observeProducerProofDelegateToolCall(state, plan, "edit_file").action === "allow");
  const block = observeProducerProofDelegateToolCall(state, plan, "terminal_exec");
  ok("third setup blocked before proof", block.action === "block" && block.reason === "setup-budget-exhausted-before-proof-tool");
  const proof = observeProducerProofDelegateToolCall(state, plan, "run_task_smoke");
  ok("required proof allowed and resets repair counter", proof.action === "allow" && proof.reason === "required-proof-tool-called" && state.nonProofSinceLastProof === 0);
  const off = producerProofDelegateDisciplinePlan({ benchmark: "tb2", env: { OMEGA_ORG_PRODUCER_PROOF_DELEGATE_DISCIPLINE: "0" } });
  ok("disabled inactive", !off.active && off.reason === "disabled");
  const prompt = renderProducerProofDelegateDisciplinePrompt(plan);
  ok("prompt names tool and budget", /run_task_smoke/.test(prompt) && /2 setup/.test(prompt));
  console.log("[producer-proof-delegate-discipline-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}

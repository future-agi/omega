// task-cell-mesh-protocol - deterministic role traffic for one task cell.
//
// The open society mesh is useful only when task-cell roles actually publish
// compact state to it. This component plans role-intent and role-outcome
// messages that the runtime can emit through the existing mesh bus before and
// after role waves. It is pure policy: no model calls, no bus dependency.
import { fileURLToPath } from "node:url";

export const TASK_CELL_MESH_PROTOCOL = "omega-task-cell-mesh-protocol/v0";

function cleanId(value) {
  return String(value == null ? "" : value).trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_");
}

function cleanText(value, max = 360) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function envValue(env, key) {
  return env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
}

function envFlag(env, key, fallback = true) {
  const raw = envValue(env, key);
  if (raw == null || raw === "") return fallback;
  return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase());
}

function pipelineSteps(pipeline) {
  return (Array.isArray(pipeline) ? pipeline : []).map((step, index) => {
    const roleId = cleanId(typeof step === "string" ? step : (step && (step.roleId || step.id || step.name))) || "role_" + String(index + 1);
    return {
      ordinal: Math.max(1, Number(step && step.ordinal) || index + 1),
      roleId,
      instruction: cleanText(step && step.instruction, 300),
    };
  }).filter((step) => step.roleId);
}

function targetsFor(roleId, roles) {
  return roles.filter((id) => id && id !== roleId);
}

function intentContent({ benchmark, taskId, step }) {
  const owns = step.instruction
    ? " owns " + step.instruction
    : " owns its role-specific slice";
  return "[cell-intent] " + step.roleId + owns + " for " + cleanId(benchmark) + ":" + cleanText(taskId, 120) + ". Share evidence, avoid duplicate work, and leave a gradeable artifact path.";
}

function outcomeContent({ benchmark, taskId, outcome }) {
  const role = cleanId(outcome && outcome.role) || "role";
  const status = outcome && outcome.ok ? "worked" : "needs-followup";
  const artifact = outcome && outcome.artifactQueued ? " artifact=queued" : " artifact=none";
  const candidates = Number.isFinite(Number(outcome && outcome.candidateCount)) ? " candidates=" + String(Number(outcome.candidateCount)) : "";
  const note = cleanText((outcome && (outcome.finding || outcome.note || outcome.reason)) || "", 260);
  return "[cell-outcome] " + role + " " + status + artifact + candidates + " on " + cleanId(benchmark) + ":" + cleanText(taskId, 120) + (note ? " - " + note : "");
}

export function planTaskCellMeshMessages({
  benchmark = "",
  taskId = "",
  pipeline = [],
  roleOutcomes = [],
  phase = "intent",
  env = process.env,
} = {}) {
  const enabled = envFlag(env, "OMEGA_ORG_CELL_MESH_PROTOCOL", true);
  const steps = pipelineSteps(pipeline);
  const roles = steps.map((step) => step.roleId);
  const messages = [];
  if (enabled && roles.length > 1) {
    if (phase === "outcome") {
      for (const outcome of Array.isArray(roleOutcomes) ? roleOutcomes : []) {
        const roleId = cleanId(outcome && outcome.role);
        if (!roleId || !roles.includes(roleId)) continue;
        const content = outcomeContent({ benchmark, taskId, outcome });
        for (const to of targetsFor(roleId, roles)) messages.push({ from: roleId, to, content, phase: "outcome" });
      }
    } else {
      for (const step of steps) {
        const content = intentContent({ benchmark, taskId, step });
        for (const to of targetsFor(step.roleId, roles)) messages.push({ from: step.roleId, to, content, phase: "intent" });
      }
    }
  }
  return {
    protocol: TASK_CELL_MESH_PROTOCOL,
    enabled,
    benchmark: cleanId(benchmark),
    taskId: String(taskId || ""),
    phase: String(phase || "intent"),
    roles,
    messages,
    reason: enabled ? "role state is published through the shared task-cell mesh" : "disabled by OMEGA_ORG_CELL_MESH_PROTOCOL",
  };
}

export function summarizeTaskCellMeshPlan(plan) {
  const messages = Array.isArray(plan && plan.messages) ? plan.messages : [];
  const senders = new Set(messages.map((m) => m.from).filter(Boolean));
  const recipients = new Set(messages.map((m) => m.to).filter(Boolean));
  return {
    protocol: TASK_CELL_MESH_PROTOCOL,
    enabled: !!(plan && plan.enabled),
    phase: String(plan && plan.phase || ""),
    roles: Array.isArray(plan && plan.roles) ? plan.roles.length : 0,
    messages: messages.length,
    senders: senders.size,
    recipients: recipients.size,
  };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[task-cell-mesh-protocol-selftest] FAIL " + name);
    }
  };
  const pipeline = [
    { roleId: "problem_framer", instruction: "frame the invariant" },
    { roleId: "patch_surgeon", instruction: "write the patch" },
    { roleId: "reviewer", instruction: "verify the artifact" },
  ];
  const intent = planTaskCellMeshMessages({ benchmark: "swe", taskId: "repo-bug", pipeline, env: {} });
  ok("intent broadcasts each role to every peer", intent.messages.length === 6 && intent.messages.every((m) => m.from !== m.to && /cell-intent/.test(m.content)));
  ok("intent summary counts roles and traffic", summarizeTaskCellMeshPlan(intent).roles === 3 && summarizeTaskCellMeshPlan(intent).senders === 3 && summarizeTaskCellMeshPlan(intent).recipients === 3);
  const outcome = planTaskCellMeshMessages({
    benchmark: "swe",
    taskId: "repo-bug",
    pipeline,
    phase: "outcome",
    roleOutcomes: [{ role: "patch_surgeon", ok: false, artifactQueued: false, candidateCount: 1, note: "timeout" }],
    env: {},
  });
  ok("outcome broadcasts role status to peers", outcome.messages.length === 2 && outcome.messages.every((m) => /cell-outcome/.test(m.content) && /timeout/.test(m.content)));
  ok("disabled mesh emits no messages", planTaskCellMeshMessages({ pipeline, env: { OMEGA_ORG_CELL_MESH_PROTOCOL: "0" } }).messages.length === 0);
  ok("single role does not self-message", planTaskCellMeshMessages({ pipeline: ["reviewer"], env: {} }).messages.length === 0);
  console.log("[task-cell-mesh-protocol-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}

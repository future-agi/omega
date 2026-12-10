// society-cell-committee - pure planning layer for task-cell teams.
//
// A task cell is not one isolated agent. It is a bounded local committee inside
// the one society: the lead branches work to task-shaped roles, members share
// mesh/memory/tools, and the lead integrates one gradeable artifact.
//
// This module is deliberately pure: no model calls, no file I/O, no git calls.
// The runtime owns execution and versioning; this component only plans the
// committee and renders compact prompt context.
import { fileURLToPath } from "node:url";
import {
  WORLD_CHARACTER_CATALOG,
  buildActiveSocietyRoles,
  buildTaskRolePipeline,
  roleDelegationInstruction,
  safeRoleId,
} from "./role-emergence.mjs";
import {
  DEFAULT_CELL_VERSIONING_POLICY,
  planWildCellGenomes,
  renderWildCellGenomePrompt,
} from "./society-cell-genome.mjs";
import {
  planSpecialistGap,
  renderSpecialistGapPrompt,
  specialistCoversCapability,
} from "./specialist-gap-policy.mjs";

export const SOCIETY_CELL_COMMITTEE_PROTOCOL = "omega-society-cell-committee/v0";

export const SOCIETY_VERSIONING_POLICY = DEFAULT_CELL_VERSIONING_POLICY;

const DEFAULT_MAX_MEMBERS = 12;
const HARD_MAX_MEMBERS = 32;

const BENCH_REQUIRED_PIPELINES = Object.freeze({
  swe: ["problem_framer", "code_localizer", "dependency_mechanic", "toolsmith", "memory_curator", "patch_surgeon", "test_runner", "reviewer"],
  tb2: ["problem_framer", "environment_operator", "code_localizer", "dependency_mechanic", "toolsmith", "memory_curator", "patch_surgeon", "test_runner", "reviewer"],
  arc: ["analyst", "visual_spatial_reasoner", "object_tracker", "symmetry_geometer", "engineer", "re_performer", "red_teamer", "reviewer"],
  gaia: ["problem_framer", "source_researcher", "document_parser", "evidence_librarian", "reviewer"],
  finance: ["problem_framer", "filing_analyst", "table_extractor", "numeric_auditor", "reviewer"],
});

function cleanText(value, max = 1200) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function clampInt(value, min, max, fallback = min) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function envValue(env, key) {
  return env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
}

function envEnabled(env, key, fallback = true) {
  const v = envValue(env, key);
  if (v == null || v === "") return fallback;
  return !/^(0|false|off|no)$/i.test(String(v).trim());
}

function taskIdOf(task) {
  return cleanText(task && (task.id || task.taskId || task._file || task.name) || "task", 180) || "task";
}

function benchmarkOf(task, benchmark) {
  return safeRoleId(benchmark || (task && task.benchmark) || "free");
}

function maxMembersFor({ benchmark, populationSlots, env } = {}) {
  const explicit = envValue(env, "OMEGA_ORG_CELL_MAX_MEMBERS");
  if (explicit != null && explicit !== "") return clampInt(explicit, 1, HARD_MAX_MEMBERS, DEFAULT_MAX_MEMBERS);
  const slots = clampInt(populationSlots, 1, HARD_MAX_MEMBERS, DEFAULT_MAX_MEMBERS);
  const bench = safeRoleId(benchmark || "");
  const floor = bench === "swe" || bench === "tb2" ? 8 : 6;
  return clampInt(Math.max(DEFAULT_MAX_MEMBERS, slots, floor), 1, HARD_MAX_MEMBERS, DEFAULT_MAX_MEMBERS);
}

function priorityCatalogFor(benchmark) {
  const required = new Set(BENCH_REQUIRED_PIPELINES[safeRoleId(benchmark)] || []);
  const before = [];
  const after = [];
  for (const role of WORLD_CHARACTER_CATALOG) {
    if (required.has(safeRoleId(role && role.id))) before.push(role);
    else after.push(role);
  }
  return [...before, ...after];
}

function roleDefOf(roleSpec, roleId) {
  const id = safeRoleId(roleId);
  return roleSpec && roleSpec.roleDefs && roleSpec.roleDefs[id] || null;
}

function matchingArchivedSpecialists(roleSpec, specialistGap) {
  if (!roleSpec || !specialistGap || !specialistGap.archivedCovered || !specialistGap.capability) return [];
  return (roleSpec.specialistRoleIds || [])
    .map((id) => safeRoleId(id))
    .filter((id) => {
      const def = roleDefOf(roleSpec, id);
      return def && def.source === "specialist-archive" && specialistCoversCapability(def, specialistGap.capability);
    });
}

function normalizePipeline({ benchmark, roleSpec, maxMembers, specialistGap = null }) {
  const bench = safeRoleId(benchmark);
  const required = BENCH_REQUIRED_PIPELINES[bench] || ["problem_framer", "toolsmith", "memory_curator", "reviewer"];
  const active = new Set((roleSpec && roleSpec.roleIds || []).map(safeRoleId));
  const primaryPairs = buildTaskRolePipeline({
    benchmark: bench,
    roleIds: roleSpec && roleSpec.roleIds || [],
    roleDefs: roleSpec && roleSpec.roleDefs || {},
    maxRoles: maxMembers,
  });
  const ids = [];
  const add = (id) => {
    const rid = safeRoleId(id);
    if (!rid || ids.includes(rid) || !active.has(rid)) return;
    ids.push(rid);
  };
  for (const id of matchingArchivedSpecialists(roleSpec, specialistGap)) add(id);
  for (const [id] of primaryPairs) add(id);
  for (const id of required) add(id);
  const capped = ids.slice(0, Math.max(1, maxMembers));
  return capped.map((roleId, index) => {
    const def = roleDefOf(roleSpec, roleId) || {};
    return {
      ordinal: index + 1,
      roleId,
      name: def.name || roleId,
      source: def.source || "base-roster",
      instruction: roleDelegationInstruction(roleId, bench, def),
    };
  });
}

export function planSocietyCellCommittee({
  task = null,
  benchmark = "",
  brief = "",
  baseRoleDefs = {},
  baseRoleIds = [],
  specialists = [],
  populationSlots = 1,
  env = {},
} = {}) {
  const bench = benchmarkOf(task, benchmark);
  const taskId = taskIdOf(task);
  const enabled = envEnabled(env, "OMEGA_ORG_CELL_COMMITTEE", true);
  const maxMembers = maxMembersFor({ benchmark: bench, populationSlots, env });
  const baseIds = (baseRoleIds || []).map(safeRoleId).filter(Boolean);
  const maxCatalogRoles = clampInt(
    envValue(env, "OMEGA_ORG_CELL_MAX_CATALOG_ROLES"),
    0,
    HARD_MAX_MEMBERS,
    Math.max(maxMembers, 12)
  );
  const roleSpec = buildActiveSocietyRoles({
    baseRoleDefs,
    baseRoleIds: baseIds,
    benchmark: bench,
    brief: cleanText(brief, 6000),
    characterCatalog: priorityCatalogFor(bench),
    maxCatalogRoles,
    specialists,
    maxSpecialists: clampInt(envValue(env, "OMEGA_ORG_CELL_MAX_SPECIALISTS"), 0, HARD_MAX_MEMBERS, Math.min(4, maxMembers)),
  });
  const specialistGap = enabled ? planSpecialistGap({
    task,
    benchmark: bench,
    brief,
    specialists,
    env,
  }) : null;
  const pipeline = enabled ? normalizePipeline({ benchmark: bench, roleSpec, maxMembers, specialistGap }) : [];
  const cellGenome = enabled ? planWildCellGenomes({
    task,
    benchmark: bench,
    brief,
    pipeline,
    maxVariants: Math.min(6, maxMembers),
    env,
  }) : null;
  return {
    protocol: SOCIETY_CELL_COMMITTEE_PROTOCOL,
    enabled,
    benchmark: bench,
    taskId,
    maxMembers,
    roleSpec,
    pipeline,
    cellGenome,
    specialistGap,
    versioning: { ...SOCIETY_VERSIONING_POLICY },
    reason: enabled
      ? "task cell gets a task-shaped local committee inside the one society"
      : "disabled by OMEGA_ORG_CELL_COMMITTEE",
  };
}

export function renderSocietyCellCommitteePrompt(plan) {
  if (!plan || !plan.enabled) return "";
  const pipeline = Array.isArray(plan.pipeline) ? plan.pipeline : [];
  const roleLines = pipeline.map((step) =>
    String(step.ordinal || 0) + ". " + step.roleId + " - " + cleanText(step.instruction, 360)
  );
  const genomePrompt = renderWildCellGenomePrompt(plan.cellGenome);
  const specialistPrompt = renderSpecialistGapPrompt(plan.specialistGap);
  return [
    "SOCIETY CELL COMMITTEE (" + SOCIETY_CELL_COMMITTEE_PROTOCOL + ")",
    "This task is one cell inside the one Omega society. The cell should branch into role members as needed, share mesh/memory/tools, and integrate one gradeable artifact.",
    "Task: " + String(plan.benchmark || "task") + ":" + String(plan.taskId || "task") + ". Max planned members for this cell: " + String(plan.maxMembers || pipeline.length || 1) + ".",
    roleLines.length ? "Planned member pipeline:\n" + roleLines.join("\n") : "",
    specialistPrompt,
    genomePrompt,
    "Versioning policy: tools=" + plan.versioning.tools + "; cell=" + plan.versioning.cell + "; society=" + plan.versioning.society + "; matrix=" + plan.versioning.matrix + ".",
  ].filter(Boolean).join("\n");
}

export function runSocietyCellCommitteeSelftest() {
  let pass = 0;
  let fail = 0;
  const log = [];
  const ok = (name, cond) => {
    if (cond) { pass++; log.push("  ok " + name); }
    else { fail++; log.push("  fail " + name); }
  };
  const baseRoleDefs = {
    lead: { name: "Lead", capabilities: "coordination", mandate: "Coordinate." },
    analyst: { name: "Analyst", capabilities: "analysis", mandate: "Analyze." },
    engineer: { name: "Engineer", capabilities: "build", mandate: "Build." },
    re_performer: { name: "Re-performer", capabilities: "second pass", mandate: "Re-derive." },
    red_teamer: { name: "Red-teamer", capabilities: "break", mandate: "Break." },
    reviewer: { name: "Reviewer", capabilities: "verify", mandate: "Verify." },
  };
  const baseRoleIds = Object.keys(baseRoleDefs);
  const swe = planSocietyCellCommittee({
    task: { benchmark: "swe", id: "repo-bug" },
    brief: "Fix a repository bug, patch code, run tests, handle dependency issues.",
    baseRoleDefs,
    baseRoleIds,
    populationSlots: 8,
    env: {},
  });
  const sweRoles = new Set(swe.pipeline.map((p) => p.roleId));
  ok("swe has multiple task-shaped roles", swe.pipeline.length >= 5 && sweRoles.has("code_localizer") && sweRoles.has("patch_surgeon") && sweRoles.has("test_runner"));
  ok("swe heavy cell has at least eight working roles", swe.pipeline.length >= 8 && sweRoles.has("toolsmith") && sweRoles.has("memory_curator"));
  ok("swe retains base verifier role", sweRoles.has("reviewer"));
  const tb2 = planSocietyCellCommittee({
    task: { benchmark: "tb2", id: "terminal-build" },
    brief: "Build a working deliverable in a live terminal environment and verify it.",
    baseRoleDefs,
    baseRoleIds,
    populationSlots: 8,
    env: {},
  });
  const tb2Roles = new Set(tb2.pipeline.map((p) => p.roleId));
  ok("tb2 includes environment/dependency members", tb2Roles.has("environment_operator") && tb2Roles.has("dependency_mechanic"));
  ok("tb2 heavy cell has at least eight working roles", tb2.pipeline.length >= 8 && tb2Roles.has("toolsmith") && tb2Roles.has("memory_curator"));
  ok("tb2 qemu-like task requests specialist gap", planSocietyCellCommittee({ task: { benchmark: "tb2", id: "qemu-alpine-ssh" }, brief: "QEMU Alpine SSH sshpass failure", baseRoleDefs, baseRoleIds, populationSlots: 8 }).specialistGap.needsSpecialist);
  const covered = planSocietyCellCommittee({
    task: { benchmark: "tb2", id: "qemu-alpine-ssh" },
    brief: "QEMU Alpine SSH sshpass failure",
    baseRoleDefs,
    baseRoleIds,
    specialists: [{ name: "qemu_kvm_ssh_expert", capability: "QEMU KVM Alpine Linux SSH virtualization debugging", mandate: "Debug VM boot, networking, and SSH." }],
    populationSlots: 8,
    env: { OMEGA_ORG_CELL_MAX_MEMBERS: "8" },
  });
  ok("archived matching specialist is scheduled into active task cell", covered.specialistGap.archivedCovered && covered.pipeline.some((p) => p.roleId === "sp_qemu_kvm_ssh_expert"));
  ok("versioning policy matches society design", tb2.versioning.tools === "shared-no-git" && tb2.versioning.cell === "git-versioned" && tb2.versioning.society === "git-versioned" && tb2.versioning.matrix === "git-versioned");
  ok("wild cell genomes are attached to task cells", tb2.cellGenome && tb2.cellGenome.variants.length > 1 && tb2.cellGenome.promotionPolicy.minNewSolves === 1);
  ok("render names committee, DNA, and versioning", /SOCIETY CELL COMMITTEE/.test(renderSocietyCellCommitteePrompt(tb2)) && /WILD CELL GENOMES/.test(renderSocietyCellCommitteePrompt(tb2)) && /tools=shared-no-git/.test(renderSocietyCellCommitteePrompt(tb2)));
  ok("disabled plan keeps role spec but no pipeline", planSocietyCellCommittee({ baseRoleDefs, baseRoleIds, env: { OMEGA_ORG_CELL_COMMITTEE: "0" } }).enabled === false);
  console.log("[society-cell-committee-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSocietyCellCommitteeSelftest() ? 0 : 1;
}

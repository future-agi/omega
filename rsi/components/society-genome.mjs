// society-genome - executable genome manifest for the full Matrix society.
//
// The Matrix should not evolve an opaque script. It should evolve an explicit,
// auditable graph of roles, organs, tools, memory/topology policy, evidence
// gates, and mutation operators. This component is the pure manifest layer:
// runtime code builds it, evaluators score it, and future Matrix lanes mutate it
// in child worktrees. No I/O, no model calls, no benchmark execution.

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { assignLineagesToMembers, normalizeMemberId, parseLineageRosterJson } from "./lineage-society.mjs";
import { DEFAULT_ORGAN_CATALOG, disconnectedOrganIds, organCatalogEdges, societyOrganCatalog } from "./organ-catalog.mjs";

export const SOCIETY_GENOME_PROTOCOL = "omega-society-genome/v0";
export { DEFAULT_ORGAN_CATALOG, disconnectedOrganIds, organCatalogEdges, societyOrganCatalog } from "./organ-catalog.mjs";

export const DEFAULT_EVIDENCE_SCHEMA = [
  { id: "oracle-verdict", source: "external-oracle", admissibleForPromotion: true },
  { id: "execution-test", source: "tool-or-test", admissibleForPromotion: true },
  { id: "witness-audit", source: "read-only-witness", admissibleForPromotion: false },
  { id: "member-claim", source: "self-report", admissibleForPromotion: false },
];

export const DEFAULT_MUTATION_OPERATORS = [
  { id: "role.add", target: "roles", gate: "task-need + later oracle credit" },
  { id: "role.mutate", target: "roles", gate: "child worktree + paired evidence; required roles may be repaired but not pruned" },
  { id: "role.prune", target: "roles", gate: "low contribution + no required role" },
  { id: "organ.mutate", target: "organs", gate: "child worktree + protected eval" },
  { id: "tool.forge", target: "tools", gate: "execution canary + later task transfer" },
  { id: "topology.rewire", target: "topology", gate: "trace audit + no-regression eval" },
  { id: "memory.policy", target: "memory", gate: "recall precision + contamination check" },
  { id: "evidence.schema", target: "evidence", gate: "parent gate only" },
];

const REQUIRED_BASE_ROLE_IDS = new Set(["lead", "analyst", "engineer", "re_performer", "red_teamer", "reviewer"]);

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function cleanId(value, fallback = "node") {
  return cleanText(value || fallback, 120)
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, "_")
    .replace(/^_+|_+$/g, "") || fallback;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = canonical(value[k]);
    return out;
  }
  return value;
}

export function societyGenomeFingerprint(value) {
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex").slice(0, 32);
}

function architectureRole(r) {
  return {
    id: cleanId(r && r.id, "role"),
    ordinal: Number(r && r.ordinal) || 0,
    name: cleanText(r && r.name, 160),
    kind: cleanText(r && r.kind, 80),
    source: cleanText(r && r.source, 120) || null,
    capabilities: cleanText(r && r.capabilities, 500),
    mandate: cleanText(r && r.mandate, 1200),
    required: !!(r && r.required),
  };
}

function architectureTool(t) {
  return {
    id: cleanId(t && t.id, "tool"),
    ordinal: Number(t && t.ordinal) || 0,
    status: cleanText(t && t.status, 40) || "active",
    capability: cleanText(t && t.capability, 300),
  };
}

export function societyGenomeArchitectureCore(genome) {
  const roles = (Array.isArray(genome && genome.roles) ? genome.roles : []).map(architectureRole);
  const organs = Array.isArray(genome && genome.organs) ? genome.organs : [];
  const tools = (Array.isArray(genome && genome.tools) ? genome.tools : []).map(architectureTool);
  return {
    protocol: genome && genome.protocol,
    roles,
    organs,
    tools,
    topology: buildTopology({ roles, organs, tools }),
    memoryPolicy: genome && genome.memoryPolicy || null,
    evidenceSchema: Array.isArray(genome && genome.evidenceSchema) ? genome.evidenceSchema : [],
    mutationOperators: Array.isArray(genome && genome.mutationOperators) ? genome.mutationOperators : [],
  };
}

export function societyGenomeInstanceCore(genome) {
  const architectureFingerprint = (genome && genome.architectureFingerprint) || societyGenomeFingerprint(societyGenomeArchitectureCore(genome));
  return {
    protocol: genome && genome.protocol,
    architectureFingerprint,
    id: genome && genome.id,
    parentId: genome && genome.parentId || null,
    generation: Number(genome && genome.generation) || 0,
    matrixId: genome && genome.matrixId || null,
    branchRef: genome && genome.branchRef || null,
    roles: Array.isArray(genome && genome.roles) ? genome.roles : [],
    tools: Array.isArray(genome && genome.tools) ? genome.tools : [],
  };
}

export const societyGenomeStableCore = societyGenomeArchitectureCore;

function roleRecordsFrom({ roleSpec = null, roles = [], roleDefs = {}, roleIds = [] } = {}) {
  const ids = (roleSpec && (roleSpec.roleIds || roleSpec.roster)) || roleIds || [];
  const defs = (roleSpec && roleSpec.roleDefs) || roleDefs || {};
  const candidates = (roleSpec && roleSpec.candidates) || roles || [];
  const byId = new Map();

  for (const c of candidates) {
    const id = cleanId(c && (c.id || c.name), "role");
    if (!id || byId.has(id)) continue;
    const d = defs[id] || {};
    byId.set(id, {
      id,
      name: cleanText((c && c.name) || d.name || id, 160),
      kind: cleanText((c && c.kind) || d.kind || (id === "lead" ? "manager" : "member"), 80),
      source: cleanText((c && c.source) || d.source || "", 120) || null,
      capabilities: cleanText((c && c.capabilities) || d.capabilities || "", 500),
      mandate: cleanText((c && c.mandate) || d.mandate || "", 1200),
      required: !!((c && c.required) || d.required || REQUIRED_BASE_ROLE_IDS.has(id)),
    });
  }

  for (const idRaw of ids) {
    const id = cleanId(idRaw, "role");
    if (byId.has(id)) continue;
    const d = defs[id] || {};
    byId.set(id, {
      id,
      name: cleanText(d.name || id, 160),
      kind: cleanText(d.kind || (id === "lead" ? "manager" : "member"), 80),
      source: cleanText(d.source || "base-roster", 120),
      capabilities: cleanText(d.capabilities || "", 500),
      mandate: cleanText(d.mandate || "", 1200),
      required: REQUIRED_BASE_ROLE_IDS.has(id) || !!d.required,
    });
  }

  const order = ids.length ? ids.map((x) => cleanId(x, "role")).filter((x) => byId.has(x)) : [...byId.keys()];
  for (const id of byId.keys()) if (!order.includes(id)) order.push(id);
  return order.map((id, i) => ({ ...byId.get(id), ordinal: i + 1 }));
}

function normalizeOrgans(organs = DEFAULT_ORGAN_CATALOG) {
  return (organs || []).filter(Boolean).map((o, i) => ({
    id: cleanId(o.id || o.name, "organ"),
    ordinal: i + 1,
    layer: cleanText(o.layer || "organ", 80),
    component: cleanText(o.component || "", 180) || null,
    mutable: o.mutable !== false,
    protected: o.protected === true,
    evidence: cleanText(o.evidence || "oracle-verdict", 80),
    purpose: cleanText(o.purpose || o.capability || "", 400),
    profiles: Array.isArray(o.profiles) ? o.profiles.map((p) => cleanId(p, "profile")).filter(Boolean) : [],
  }));
}

function normalizeTools(tools = []) {
  return (tools || []).filter(Boolean).map((t, i) => ({
    id: cleanId(t.name || t.id || t.toolId, "tool"),
    ordinal: i + 1,
    status: t.retired ? "retired" : "active",
    successes: Number(t.successes || t.succ || 0) || 0,
    failures: Number(t.failures || t.fail || 0) || 0,
    capability: cleanText(t.capability || t.reason || t.description || "", 300),
  }));
}

function buildTopology({ roles, organs, tools, taskBatchTree, workboard }) {
  const nodes = [
    ...roles.map((r) => ({ id: "role:" + r.id, kind: "role" })),
    ...organs.map((o) => ({ id: "organ:" + o.id, kind: "organ" })),
    ...tools.filter((t) => t.status === "active").map((t) => ({ id: "tool:" + t.id, kind: "tool" })),
  ];
  const edges = [];
  const organIds = new Set(organs.map((o) => o.id));
  for (const edge of organCatalogEdges(organs)) {
    if (!organIds.has(edge.from) || !organIds.has(edge.to)) continue;
    edges.push({ from: "organ:" + edge.from, to: "organ:" + edge.to, kind: edge.kind });
  }
  for (const r of roles) {
    edges.push({ from: "organ:role-emergence", to: "role:" + r.id, kind: "selects" });
    edges.push({ from: "role:" + r.id, to: "organ:fitness-attribution", kind: "emits-evidence" });
  }
  for (const t of tools.filter((row) => row.status === "active")) {
    edges.push({ from: "organ:tool-lifecycle", to: "tool:" + t.id, kind: "loads-tool" });
    if (organIds.has("tool-forge-exposure-policy")) {
      edges.push({ from: "organ:tool-forge-exposure-policy", to: "tool:" + t.id, kind: "exposes-tool" });
    }
    edges.push({ from: "tool:" + t.id, to: "organ:fitness-attribution", kind: "emits-tool-evidence" });
  }
  const roleIds = roles.map((r) => r.id);
  if (roleIds.includes("lead")) {
    for (const id of roleIds) if (id !== "lead") edges.push({ from: "role:lead", to: "role:" + id, kind: "delegates" });
  }
  return { mode: "mesh+organ-dag", nodes, edges };
}

function buildPhenotypeTopology({ taskBatchTree, workboard, taskEcology }) {
  const nodes = [];
  const edges = [];
  const seen = new Set();
  const addNode = (node) => {
    if (!node || seen.has(node.id)) return;
    seen.add(node.id);
    nodes.push(node);
  };
  const currentKey = taskEcology && taskEcology.currentKey;
  if (currentKey) {
    const node = "task:" + cleanId(currentKey, "task");
    addNode({ id: node, kind: "current-task-cell" });
    edges.push({ from: "organ:society-workboard", to: node, kind: "focuses" });
  }
  if (workboard && Array.isArray(workboard.activeKeys)) {
    for (const key of workboard.activeKeys) {
      const node = "task:" + cleanId(key, "task");
      addNode({ id: node, kind: "task-cell" });
      edges.push({ from: "organ:society-workboard", to: node, kind: "exposes" });
    }
  }
  if (taskBatchTree && Array.isArray(taskBatchTree.nodes)) {
    for (const n of taskBatchTree.nodes) {
      const node = "batch:" + cleanId(n.id, "node");
      addNode({ id: node, kind: n.kind || "batch-node" });
      for (const dep of n.dependsOn || []) edges.push({ from: "batch:" + cleanId(dep, "node"), to: node, kind: "depends-on" });
    }
  }
  return { mode: "task-phenotype-snapshot", nodes, edges };
}

export function buildSocietyGenome({
  id = "",
  parentId = null,
  generation = 0,
  matrixId = "",
  branchRef = "",
  roleSpec = null,
  roles = [],
  roleDefs = {},
  roleIds = [],
  lineageRoster = [],
  organs = null,
  tools = [],
  workboard = null,
  taskBatchTree = null,
  taskEcology = null,
  evidenceSchema = DEFAULT_EVIDENCE_SCHEMA,
  mutationOperators = DEFAULT_MUTATION_OPERATORS,
  memoryPolicy = null,
} = {}) {
  const roleRecords = roleRecordsFrom({ roleSpec, roles, roleDefs, roleIds });
  const lineageList = parseLineageRosterJson(lineageRoster);
  const assignments = assignLineagesToMembers(lineageList, roleRecords.map((r) => r.id));
  const rolesWithLineage = roleRecords.map((r) => ({ ...r, lineageAgentId: assignments[r.id] || null }));
  const toolRecords = normalizeTools(tools);
  const ecology = taskEcology || {
    workboardKeys: workboard && Array.isArray(workboard.activeKeys) ? workboard.activeKeys.slice() : [],
    batchKeys: taskBatchTree && Array.isArray(taskBatchTree.activeKeys) ? taskBatchTree.activeKeys.slice() : [],
    currentKey: taskBatchTree && taskBatchTree.currentKey || null,
  };
  const organRecords = normalizeOrgans(Array.isArray(organs) ? organs : societyOrganCatalog({ taskEcology: ecology }));
  const genotype = {
    protocol: SOCIETY_GENOME_PROTOCOL,
    id: cleanText(id || ("society-genome-g" + (Number(generation) || 0)), 160),
    parentId: parentId ? cleanText(parentId, 160) : null,
    generation: Number(generation) || 0,
    matrixId: cleanText(matrixId, 160) || null,
    branchRef: cleanText(branchRef, 240) || null,
    roles: rolesWithLineage,
    organs: organRecords,
    tools: toolRecords,
    topology: buildTopology({ roles: rolesWithLineage, organs: organRecords, tools: toolRecords }),
    memoryPolicy: memoryPolicy || { scope: "shared+lineage", decay: "evidence-weighted", contaminationGuard: true },
    evidenceSchema: (evidenceSchema || []).map((e) => ({
      id: cleanId(e.id, "evidence"),
      source: cleanText(e.source || "", 120),
      admissibleForPromotion: e.admissibleForPromotion === true,
    })),
    mutationOperators: (mutationOperators || []).map((m) => ({
      id: cleanId(m.id, "mutation"),
      target: cleanText(m.target || "", 80),
      gate: cleanText(m.gate || "", 300),
    })),
  };
  const phenotypeSnapshot = {
    taskEcology: ecology,
    taskTopology: buildPhenotypeTopology({ taskBatchTree, workboard, taskEcology: ecology }),
  };
  const architectureFingerprint = societyGenomeFingerprint(societyGenomeArchitectureCore(genotype));
  const instanceFingerprint = societyGenomeFingerprint(societyGenomeInstanceCore({ ...genotype, architectureFingerprint }));
  const snapshotFingerprint = societyGenomeFingerprint({ instanceFingerprint, phenotypeSnapshot });
  return {
    ...genotype,
    taskEcology: ecology,
    phenotypeSnapshot,
    architectureFingerprint,
    instanceFingerprint,
    fingerprint: architectureFingerprint,
    snapshotFingerprint,
  };
}

export function validateSocietyGenome(genome) {
  const errors = [];
  if (!genome || genome.protocol !== SOCIETY_GENOME_PROTOCOL) errors.push("invalid protocol");
  if (!Array.isArray(genome && genome.roles) || genome.roles.length === 0) errors.push("at least one role is required");
  if (!Array.isArray(genome && genome.organs) || genome.organs.length === 0) errors.push("at least one organ is required");
  if (!genome || !genome.fingerprint) errors.push("fingerprint is required");
  if (genome && genome.fingerprint) {
    const expectedArchitecture = societyGenomeFingerprint(societyGenomeArchitectureCore(genome));
    const expectedInstance = societyGenomeFingerprint(societyGenomeInstanceCore({ ...genome, architectureFingerprint: expectedArchitecture }));
    const expectedSnapshot = societyGenomeFingerprint({ instanceFingerprint: expectedInstance, phenotypeSnapshot: genome.phenotypeSnapshot || null });
    if (genome.architectureFingerprint && genome.architectureFingerprint !== expectedArchitecture) errors.push("architecture fingerprint mismatch");
    if (genome.instanceFingerprint && genome.instanceFingerprint !== expectedInstance) errors.push("instance fingerprint mismatch");
    if (genome.snapshotFingerprint && genome.snapshotFingerprint !== expectedSnapshot) errors.push("snapshot fingerprint mismatch");
    if (genome.fingerprint !== expectedArchitecture) errors.push("fingerprint mismatch");
    if (!genome.architectureFingerprint) errors.push("architectureFingerprint is required");
    if (!genome.instanceFingerprint) errors.push("instanceFingerprint is required");
    if (!genome.snapshotFingerprint) errors.push("snapshotFingerprint is required");
  }
  const evidenceIds = new Set((genome && genome.evidenceSchema || []).map((e) => e && e.id).filter(Boolean));
  const evidence = new Set((genome && genome.evidenceSchema || []).filter((e) => e.admissibleForPromotion).map((e) => e.id));
  if (!evidence.has("oracle-verdict") && !evidence.has("execution-test")) errors.push("promotion needs external evidence");
  if (!Array.isArray(genome && genome.mutationOperators) || !genome.mutationOperators.length) errors.push("mutation operators are required");
  for (const [name, rows] of [["role", genome && genome.roles], ["organ", genome && genome.organs], ["tool", genome && genome.tools], ["evidence", genome && genome.evidenceSchema], ["mutation", genome && genome.mutationOperators]]) {
    const seen = new Set();
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = row && row.id;
      if (!id) {
        errors.push(name + " id is required");
        continue;
      }
      if (seen.has(id)) errors.push("duplicate " + name + " id: " + id);
      seen.add(id);
    }
  }
  const protectedOrgans = new Set(["fitness-attribution", "lineage-society"]);
  for (const organ of Array.isArray(genome && genome.organs) ? genome.organs : []) {
    if (organ.evidence && !evidenceIds.has(organ.evidence)) errors.push("organ evidence is not declared: " + organ.id + " -> " + organ.evidence);
    if ((protectedOrgans.has(organ.id) || organ.protected === true) && organ.mutable !== false) errors.push("protected organ must be immutable: " + organ.id);
  }
  const disconnected = disconnectedOrganIds(genome && genome.organs, (genome && genome.topology && genome.topology.edges || []).map((e) => ({
    from: String(e && e.from || "").replace(/^organ:/, ""),
    to: String(e && e.to || "").replace(/^organ:/, ""),
    kind: e && e.kind,
  })));
  if (disconnected.length) errors.push("disconnected organs: " + disconnected.slice(0, 8).join(","));
  return { valid: errors.length === 0, errors };
}

export function societyTraceEvent({
  genomeId = "",
  task = null,
  roleId = "",
  organId = "",
  toolId = "",
  action = "",
  evidenceKind = "member-claim",
  outcome = "unknown",
  credit = null,
  detail = "",
  ts = null,
} = {}) {
  const benchmark = cleanText(task && task.benchmark, 80).toLowerCase();
  const taskId = cleanText(task && (task.id || task.taskId || task._file), 160).replace(/\.json$/i, "");
  const row = {
    kind: "society-genome-trace",
    protocol: SOCIETY_GENOME_PROTOCOL,
    genomeId: cleanText(genomeId, 160),
    taskKey: benchmark || taskId ? (benchmark || "task") + ":" + (taskId || "unknown") : "",
    roleId: roleId ? normalizeMemberId(roleId) : null,
    organId: organId ? cleanId(organId, "organ") : null,
    toolId: toolId ? cleanId(toolId, "tool") : null,
    action: cleanText(action, 160),
    evidenceKind: cleanId(evidenceKind, "member-claim"),
    outcome: cleanText(outcome, 80),
    credit: credit != null && Number.isFinite(Number(credit)) ? Number(credit) : null,
    detail: cleanText(detail, 500),
    ts: ts ? cleanText(ts, 80) : null,
  };
  return { ...row, id: societyGenomeFingerprint(row).slice(0, 16) };
}

function roleFromProducer(by) {
  const s = cleanText(by, 160);
  if (!s) return "";
  return s.split(":")[0] || s;
}

export function societyCausalTraceEvents({
  genomeId = "",
  task = null,
  workedAssignees = [],
  usedTools = [],
  candidates = [],
  candidateCount = null,
  outcome = "unknown",
} = {}) {
  const events = [];
  const producerRoles = new Set();
  const count = Number.isFinite(Number(candidateCount)) ? Number(candidateCount) : (Array.isArray(candidates) ? candidates.length : 0);
  for (const cand of Array.isArray(candidates) ? candidates : []) {
    const by = cleanText(cand && cand.by, 160);
    const roleId = roleFromProducer(by);
    if (!roleId) continue;
    producerRoles.add(roleId);
    events.push(societyTraceEvent({
      genomeId,
      task,
      roleId,
      action: "candidate-produced",
      evidenceKind: "oracle-verdict",
      outcome,
      detail: by + (cand && cand.note ? " note=" + cleanText(cand.note, 140) : ""),
    }));
  }
  for (const roleId of workedAssignees || []) {
    const role = roleFromProducer(roleId);
    if (!role || producerRoles.has(role)) continue;
    events.push(societyTraceEvent({
      genomeId,
      task,
      roleId: role,
      action: "member-worked-support",
      evidenceKind: "witness-audit",
      outcome,
      credit: outcome === "fail" ? -0.1 : null,
      detail: cleanText(roleId, 160),
    }));
  }
  for (const toolId of usedTools || []) {
    events.push(societyTraceEvent({ genomeId, task, toolId, organId: "tool-lifecycle", action: "tool-used", evidenceKind: "oracle-verdict", outcome }));
  }
  if (outcome === "fail" && count === 0) {
    events.push(societyTraceEvent({
      genomeId,
      task,
      organId: "delegate-discipline",
      action: "no-gradeable-candidate",
      evidenceKind: "oracle-verdict",
      outcome,
      credit: -0.35,
      detail: "oracle completed with zero proposed candidates",
    }));
  }
  if (!events.length) {
    events.push(societyTraceEvent({ genomeId, task, organId: "society-workboard", action: "task-attempted", evidenceKind: "oracle-verdict", outcome }));
  }
  return events;
}

function evidenceWeight(kind) {
  if (kind === "oracle-verdict") return 1;
  if (kind === "execution-test") return 0.9;
  if (kind === "witness-audit") return 0.4;
  return 0;
}

export function scoreSocietyGenomeCredit(events = [], { ok = false, skipped = false } = {}) {
  const sign = skipped ? 0 : (ok ? 1 : -0.25);
  const byTarget = new Map();
  for (const ev of events || []) {
    const w = evidenceWeight(cleanId(ev && ev.evidenceKind, "member-claim"));
    if (!w) continue;
    const eventCredit = ev && ev.credit != null && Number.isFinite(Number(ev.credit)) ? Number(ev.credit) : sign;
    for (const [kind, id] of [["role", ev.roleId], ["organ", ev.organId], ["tool", ev.toolId]]) {
      if (!id) continue;
      const key = kind + ":" + cleanId(id, kind);
      const cur = byTarget.get(key) || { target: key, kind, id: cleanId(id, kind), credit: 0, events: 0 };
      cur.credit += eventCredit * w;
      cur.events += 1;
      byTarget.set(key, cur);
    }
  }
  const ranked = [...byTarget.values()].map((r) => ({ ...r, credit: Number(r.credit.toFixed(4)) }))
    .sort((a, b) => (b.credit - a.credit) || (b.events - a.events) || a.target.localeCompare(b.target));
  return {
    protocol: SOCIETY_GENOME_PROTOCOL,
    ok: !!ok,
    skipped: !!skipped,
    ranked,
    positive: ranked.filter((r) => r.credit > 0),
    negative: ranked.filter((r) => r.credit < 0).reverse(),
  };
}

export function proposeSocietyGenomeMutations({ genome, credit = null, recentResults = [] } = {}) {
  const proposals = [];
  const failRows = (recentResults || []).filter((r) => String(r && r.oracle || "").toLowerCase() === "fail");
  const noCandidateFails = failRows.filter((r) => Number(r && r.candidates) === 0);
  const roleCount = Array.isArray(genome && genome.roles) ? genome.roles.length : 0;
  const activeTools = (genome && genome.tools || []).filter((t) => t.status === "active").length;

  const add = (operator, target, reason, gate, risk = "") => {
    const p = {
      id: cleanId(operator + ":" + target + ":" + proposals.length, "mutation"),
      operator,
      target,
      reason: cleanText(reason, 400),
      gate: cleanText(gate, 300),
      risk: cleanText(risk, 240),
      status: "proposal",
    };
    proposals.push(p);
  };

  if (noCandidateFails.length) {
    add("role.add", "artifact_producer", "Recent failures produced no gradeable candidate; add or strengthen a producer role for the affected task profile.", "child genome must increase candidate rate without lowering oracle pass rate", "can add coordination cost");
  }
  if (!activeTools && failRows.length) {
    add("tool.forge", "reusable_task_tool", "Failures occurred with no active reusable tools; search for a repeated subroutine worth forging.", "tool must pass canary and transfer to a later task", "task-specific tools can overfit");
  }
  const worst = credit && Array.isArray(credit.negative) && credit.negative[0];
  if (worst) {
    const role = worst.kind === "role" && Array.isArray(genome && genome.roles) ? genome.roles.find((r) => r.id === worst.id) : null;
    const op = worst.kind === "role"
      ? (role && role.required ? "role.mutate" : "role.prune")
      : (worst.kind === "tool" ? "tool.forge" : "organ.mutate");
    const reason = role && role.required
      ? "Required role has the lowest external-evidence credit; repair its mandate/routing/artifact contract in a child genome rather than pruning it."
      : "Lowest credited target across external evidence should be repaired, rewired, or ablated in a child genome.";
    add(op, worst.kind === "tool" ? worst.id : worst.target, reason, "paired eval against parent on same task slice", "negative credit can be noisy on small samples");
  }
  if (roleCount > 14 && failRows.length) {
    add("topology.rewire", "role_pipeline", "Large roster with failures suggests coordination cost; test a narrower task-specific role pipeline.", "cost-normalized pass@1 must improve", "may remove rare useful specialists");
  }
  if (genome && genome.taskEcology && (genome.taskEcology.batchKeys || []).length > 1 && failRows.length) {
    add("memory.policy", "cross_task_distillation", "Same-society task ecology is active; distill reusable failure lessons without copying answers between cells.", "future task pass/fail must cite external oracle evidence", "memory contamination between tasks");
  }

  return {
    protocol: SOCIETY_GENOME_PROTOCOL,
    genomeId: genome && genome.id || "",
    proposals,
  };
}

export function renderSocietyGenomePrompt(genome, { maxRoles = 10, maxOrgans = 10 } = {}) {
  if (!genome || genome.protocol !== SOCIETY_GENOME_PROTOCOL) return "";
  const roles = (genome.roles || []).slice(0, maxRoles).map((r) =>
    "- " + r.id + (r.lineageAgentId ? " lineage=" + r.lineageAgentId : "") + " kind=" + r.kind + (r.source ? " source=" + r.source : "")
  ).join("\n");
  const organs = (genome.organs || []).slice(0, maxOrgans).map((o) =>
    "- " + o.id + " layer=" + o.layer + " mutable=" + (o.mutable ? "yes" : "no") + " evidence=" + o.evidence
  ).join("\n");
  const ecology = genome.taskEcology && ((genome.taskEcology.batchKeys || genome.taskEcology.workboardKeys || []).length)
    ? "\nActive ecology: " + [...(genome.taskEcology.batchKeys || []), ...(genome.taskEcology.workboardKeys || [])].filter(Boolean).slice(0, 12).join(", ")
    : "";
  return "\n\nEXECUTABLE SOCIETY GENOME (" + SOCIETY_GENOME_PROTOCOL + "):\n" +
    "genome=" + genome.id + " gen=" + genome.generation + " fp=" + genome.fingerprint + "\n" +
    "This society is an evolvable graph of roles, organs, tools, topology, memory policy, evidence schema, and mutation operators. " +
    "Create candidates freely, but only external oracle/test evidence may promote a mutation. If you find a reusable flaw in this graph, propose a source patch or matrix question; do not self-grade it.\n" +
    "Roles:\n" + roles + "\nOrgans:\n" + organs + ecology;
}

export function runSocietyGenomeSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };
  const roleSpec = {
    roleIds: ["lead", "engineer", "reviewer"],
    roleDefs: {
      lead: { name: "Lead", capabilities: "coordination" },
      engineer: { name: "Engineer", capabilities: "build" },
      reviewer: { name: "Reviewer", capabilities: "verify" },
    },
    candidates: [],
  };
  const genome = buildSocietyGenome({
    id: "sg-test",
    generation: 3,
    roleSpec,
    lineageRoster: [{ slotId: 0, agentId: "agent-a" }, { slotId: 1, agentId: "agent-b" }],
    tools: [{ name: "object_extract", successes: 2, failures: 1 }],
    taskBatchTree: { activeKeys: ["arc:a", "arc:b"], currentKey: "arc:a", nodes: [{ id: "cell-1", dependsOn: [] }] },
  });
  ok("build: protocol + fingerprints", genome.protocol === SOCIETY_GENOME_PROTOCOL && genome.fingerprint.length === 32 && genome.architectureFingerprint.length === 32 && genome.instanceFingerprint.length === 32 && genome.snapshotFingerprint.length === 32);
  ok("build: roles carry lineage assignments", genome.roles.find((r) => r.id === "lead").lineageAgentId === "agent-a");
  ok("build: required base roles survive candidate merge", ["lead", "engineer", "reviewer"].every((id) => genome.roles.find((r) => r.id === id && r.required === true)));
  ok("validate: valid genome", validateSocietyGenome(genome).valid === true);
  ok("topology: includes role and organ edges", genome.topology.edges.some((e) => e.kind === "selects") && genome.topology.nodes.some((n) => n.id === "organ:role-emergence"));
  ok("topology: connects memory/tool/self-write organs", ["organ:brain-memory->organ:context-pruning", "organ:tool-forge-exposure-policy->organ:tool-lifecycle", "organ:tool-lifecycle->organ:organ-forge", "organ:society-mutation-queue->organ:society-mutation-actuator"].every((sig) => genome.topology.edges.some((e) => (e.from + "->" + e.to) === sig)));
  ok("topology: exposes active tools through policy organ", genome.topology.edges.some((e) => e.from === "organ:tool-forge-exposure-policy" && e.to === "tool:object_extract" && e.kind === "exposes-tool"));
  const genomeOtherTask = buildSocietyGenome({ id: "sg-test", generation: 3, roleSpec, lineageRoster: [{ slotId: 0, agentId: "agent-a" }, { slotId: 1, agentId: "agent-b" }], tools: [{ name: "object_extract", successes: 2, failures: 1 }], taskBatchTree: { activeKeys: ["arc:c"], currentKey: "arc:c", nodes: [{ id: "cell-2", dependsOn: [] }] } });
  ok("fingerprint: stable across task phenotype snapshots", genomeOtherTask.architectureFingerprint === genome.architectureFingerprint && genomeOtherTask.instanceFingerprint === genome.instanceFingerprint && genomeOtherTask.snapshotFingerprint !== genome.snapshotFingerprint);
  const genomeOtherInstance = buildSocietyGenome({ id: "sg-test-2", generation: 4, matrixId: "other", branchRef: "child", roleSpec, lineageRoster: [{ slotId: 0, agentId: "agent-x" }], tools: [{ name: "object_extract", successes: 99, failures: 0 }], taskBatchTree: { activeKeys: ["arc:a"], currentKey: "arc:a", nodes: [{ id: "cell-1", dependsOn: [] }] } });
  ok("fingerprint: architecture survives generation/lineage/counter changes", genomeOtherInstance.architectureFingerprint === genome.architectureFingerprint && genomeOtherInstance.instanceFingerprint !== genome.instanceFingerprint);
  ok("phenotype: current task cell is represented", genome.phenotypeSnapshot.taskTopology.nodes.some((n) => n.kind === "current-task-cell"));
  const ev = societyTraceEvent({ genomeId: genome.id, task: { benchmark: "arc", id: "a" }, roleId: "engineer", organId: "reasoning-frontier", evidenceKind: "oracle-verdict", outcome: "pass" });
  ok("trace: task key and stable id", ev.taskKey === "arc:a" && ev.id.length === 16);
  const credit = scoreSocietyGenomeCredit([ev], { ok: true });
  ok("credit: external verdict credits role + organ", credit.positive.some((r) => r.target === "role:engineer") && credit.positive.some((r) => r.target === "organ:reasoning-frontier"));
  const roleOnlyCredit = scoreSocietyGenomeCredit([societyTraceEvent({ genomeId: genome.id, task: { benchmark: "arc", id: "a" }, roleId: "engineer", evidenceKind: "oracle-verdict", outcome: "fail" })], { ok: false });
  ok("credit: role-only trace does not blame role-emergence organ", !roleOnlyCredit.negative.some((r) => r.target === "organ:role-emergence"));
  const causal = societyCausalTraceEvents({ genomeId: genome.id, task: { benchmark: "arc", id: "a" }, workedAssignees: ["lead", "engineer"], candidates: [{ by: "engineer:run_python", code: "x" }], candidateCount: 1, outcome: "fail" });
  const causalCredit = scoreSocietyGenomeCredit(causal, { ok: false });
  ok("causal: candidate producer gets stronger blame than support worker", Math.abs((causalCredit.negative.find((r) => r.target === "role:engineer") || {}).credit || 0) > Math.abs((causalCredit.negative.find((r) => r.target === "role:lead") || {}).credit || 0));
  const props = proposeSocietyGenomeMutations({ genome, credit: scoreSocietyGenomeCredit([ev], { ok: false }), recentResults: [{ oracle: "fail", candidates: 0 }] });
  ok("mutation: proposes candidate-rate repair", props.proposals.some((p) => p.operator === "role.add"));
  ok("render: prompt names executable society genome", /EXECUTABLE SOCIETY GENOME/.test(renderSocietyGenomePrompt(genome)));
  ok("validate: rejects missing external evidence", validateSocietyGenome({ protocol: SOCIETY_GENOME_PROTOCOL, roles: [{}], organs: [{}], fingerprint: "x", evidenceSchema: [], mutationOperators: [{}] }).valid === false);
  ok("validate: rejects tampered fingerprint", validateSocietyGenome({ ...genome, roles: genome.roles.slice(1) }).valid === false);
  console.log("[society-genome-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSocietyGenomeSelftest() ? 0 : 1;
}

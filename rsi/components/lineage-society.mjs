// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// lineage-society — PURE binding between a single society and multiple Matrix lineages.
//
// A single society process can contain multiple branch/genome lineages. This component assigns members to lineage
// slots deterministically and exposes organ bindings (branch/runner/policy metadata) without doing I/O. The runtime can
// then attribute fitness to the member's lineage and, later, dispatch stable organ ABI calls to branch-specific code.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
import { fileURLToPath } from "node:url";

export const LINEAGE_SOCIETY_PROTOCOL = "omega-lineage-society/v0";
export const DEFAULT_SOCIETY_MEMBER_ORDER = ["lead", "analyst", "engineer", "re_performer", "red_teamer", "reviewer"];

export function normalizeMemberId(value) {
  const raw = String(value || "member").trim().toLowerCase().split(/[:/]/)[0];
  if (raw === "pattern_analyst" || raw === "analyst") return "analyst";
  if (raw === "red" || raw === "redteam" || raw === "red_team" || raw === "red-teamer") return "red_teamer";
  if (raw === "review" || raw === "verifier") return "reviewer";
  return raw.replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "member";
}

function stableIndex(key, n) {
  const m = Math.max(1, Math.floor(Number(n) || 1));
  let h = 2166136261;
  for (const ch of String(key || "member")) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h % m;
}

export function parseLineageRosterJson(raw) {
  let arr = raw;
  if (typeof raw === "string") {
    try { arr = JSON.parse(raw || "[]"); } catch { arr = []; }
  }
  if (!Array.isArray(arr)) return [];
  return arr.filter((x) => x && x.agentId).map((x, i) => ({
    slotId: Number.isFinite(Number(x.slotId)) ? Number(x.slotId) : i,
    agentId: String(x.agentId),
    role: x.role != null ? String(x.role) : "",
    variant: x.variant != null ? String(x.variant) : "",
    generation: Number.isFinite(Number(x.generation)) ? Number(x.generation) : null,
    branch: x.branch != null ? String(x.branch) : null,
    commit: x.commit != null ? String(x.commit) : null,
    runnerScript: x.runnerScript != null ? String(x.runnerScript) : null,
    populationQuota: Math.max(0, Number(x.populationQuota) || 0),
    policy: x.policy && typeof x.policy === "object" ? x.policy : null,
  }));
}

export function lineageForMember(roster, memberId, { memberOrder = DEFAULT_SOCIETY_MEMBER_ORDER } = {}) {
  const list = parseLineageRosterJson(roster);
  if (!list.length) return null;
  const member = normalizeMemberId(memberId);
  const order = (memberOrder || []).map(normalizeMemberId);
  const ordered = order.indexOf(member);
  const idx = ordered >= 0 ? ordered % list.length : stableIndex(member, list.length);
  return list[idx] || null;
}

export function assignLineagesToMembers(roster, members = DEFAULT_SOCIETY_MEMBER_ORDER) {
  const out = {};
  for (const m of members || []) {
    const lineage = lineageForMember(roster, m, { memberOrder: members });
    if (lineage) out[normalizeMemberId(m)] = lineage.agentId;
  }
  return out;
}

export function lineageOrganBinding(lineage) {
  if (!lineage) return null;
  const policyEnv = lineage.policy && lineage.policy.env && typeof lineage.policy.env === "object" ? lineage.policy.env : {};
  return {
    protocol: LINEAGE_SOCIETY_PROTOCOL,
    agentId: lineage.agentId,
    role: lineage.role || null,
    variant: lineage.variant || null,
    generation: lineage.generation,
    branch: lineage.branch || null,
    commit: lineage.commit || null,
    runnerScript: lineage.runnerScript || null,
    policyEnv,
  };
}

export function compactLineageForPrompt(lineage) {
  if (!lineage) return "";
  const env = lineage.policy && lineage.policy.env && typeof lineage.policy.env === "object" ? lineage.policy.env : {};
  const knobs = Object.entries(env).map(([k, v]) => k + "=" + v).join(", ");
  return [
    "agentId=" + lineage.agentId,
    lineage.variant ? "variant=" + lineage.variant : "",
    lineage.branch ? "branch=" + lineage.branch : "",
    knobs ? "policy={" + knobs + "}" : "",
  ].filter(Boolean).join("; ");
}

export function runLineageSocietySelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };
  const roster = parseLineageRosterJson(JSON.stringify([
    { slotId: 0, agentId: "agent-arc-deep-000", role: "arc", variant: "deep", policy: { env: { OMEGA_ORG_DEPTH: "3" } } },
    { slotId: 1, agentId: "agent-arc-broad-000", role: "arc", variant: "broad", policy: { env: { OMEGA_ORG_TRIANGULATE: "1" } } },
    { slotId: 2, agentId: "agent-arc-frugal-000", role: "arc", variant: "frugal", policy: { env: { OMEGA_ORG_DECOMPOSE: "0" } } },
  ]));
  ok("parse: keeps three lineages", roster.length === 3);
  ok("assign: lead maps to first lineage", lineageForMember(roster, "lead").agentId === "agent-arc-deep-000");
  ok("assign: analyst maps to second lineage", lineageForMember(roster, "analyst").agentId === "agent-arc-broad-000");
  ok("assign: engineer maps to third lineage", lineageForMember(roster, "engineer").agentId === "agent-arc-frugal-000");
  ok("assign: order wraps for verification roles", lineageForMember(roster, "reviewer").agentId === "agent-arc-frugal-000");
  ok("binding: exposes policy env for branch organ dispatch", lineageOrganBinding(roster[1]).policyEnv.OMEGA_ORG_TRIANGULATE === "1");
  ok("prompt: compact text includes identity and policy", /agent-arc-deep-000/.test(compactLineageForPrompt(roster[0])) && /OMEGA_ORG_DEPTH=3/.test(compactLineageForPrompt(roster[0])));

  console.log("[lineage-society-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runLineageSocietySelftest() ? 0 : 1;
}

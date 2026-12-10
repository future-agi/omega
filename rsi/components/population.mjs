// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// population — the RSI agent-branch POPULATION component (owner's "genome = a BRANCH OF CODE per agent-type").
//
// PURE domain logic only (no git, no I/O, no env, no globals) so it is reusable + unit-testable in isolation. The
// matrix substrate (rsi-git-matrix.mjs) owns the git materialization (branch+worktree per genome) and calls these.
//
// MODEL — the population is NOT a monoculture. Each agent-TYPE (gaia/arc/swe/tb2) carries MULTIPLE competing
// STRATEGY GENOMES (variants), each a real, benign, omega-org-CONSUMED behavioral lever. Different genomes → different
// solving behavior → different executed fitness → selection has real signal:
//   • planAgentPopulation — one entry per (role × variant); deterministic agentId/branch; the variation channel
//     (policy.env) the fleet applies. Diverse by construction.
//   • matchAgentSlot — which genome serves a team: agent-type first, then REPLICATION spreads the role's teams across
//     its variants by populationQuota (even = explore all; after a restage = the winner replicates more), picked
//     deterministically by benchTeamId. Legacy primitive slotId kept for back-compat.
//   • restagePopulationAgents — promote-on-proof: re-allocate each role's slots by executed fitness (subset → proven
//     → propagate). Variants compete WITHIN their role; no cross-role slot theft.
//
// RESEARCH: population genetics (Fisher's fundamental theorem — Cov(fitness,trait) drives mean fitness up; a surviving
// mutation replicates more), island-model demes (a role = a deme; variants = competing genotypes), bandit
// exploration/exploitation (explore all variants first, then exploit the proven winner), and sample-aware selection
// (Wilson lower bound, in genome-evolution.stagePopulationQuota) so a noisy early win can't seize the population.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
import { fileURLToPath } from "node:url";
import { stagePopulationQuota, selectVersionForTeam } from "./genome-evolution.mjs";

// agent-types (finance descoped by owner 2026-06-25).
export const DEFAULT_POPULATION_ROLES = ["gaia", "arc", "swe", "tb2"];

// DEFAULT VARIANTS = distinct strategy genomes per agent-type so the population is genuinely DIVERSE. Each value is a
// real, benign, omega-org-CONSUMED lever (verified reads): depth-first decomposition vs breadth-first triangulation/
// peer-review vs frugal-shallow. (owner: "it should NOT be of mono nature.")
export const DEFAULT_VARIANTS = [
  { variant: "deep",   env: { OMEGA_ORG_DEPTH: "3", OMEGA_ORG_MAXDEPTH: "5", OMEGA_ORG_DECOMPOSE: "1" } },
  { variant: "broad",  env: { OMEGA_ORG_DEPTH: "1", OMEGA_ORG_MAXDEPTH: "3", OMEGA_ORG_TRIANGULATE: "1", OMEGA_ORG_PEER_ROUNDS: "2" } },
  { variant: "frugal", env: { OMEGA_ORG_DEPTH: "1", OMEGA_ORG_MAXDEPTH: "2", OMEGA_ORG_DECOMPOSE: "0" } },
];

// git-ref-safe slug (pure).
export function safeRefPart(value) {
  return String(value || "agent")
    .replace(/[^a-zA-Z0-9._/-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^\/+|\/+$/g, "")
    .slice(0, 96) || "agent";
}

// PURE: plan one entry per (agent-type × variant). agentId/branch deterministic; the I/O seeder fills
// runnerScript/commit/worktreeRepo once each worktree exists. Dedups roles + variants.
export function planAgentPopulation({
  roles = DEFAULT_POPULATION_ROLES,
  variantsByRole = {},
  defaultVariants = DEFAULT_VARIANTS,
  quotaByRole = {},
  generation = 0,
} = {}) {
  const seenRole = new Set();
  const agents = [];
  let slotId = 0;
  for (const raw of roles || []) {
    const role = safeRefPart(raw);
    if (!role || seenRole.has(role)) continue;
    seenRole.add(role);
    const variants = variantsByRole[raw] || variantsByRole[role] || defaultVariants || [{ variant: "base", env: {} }];
    const seenV = new Set();
    for (const v of variants) {
      const variant = safeRefPart((v && v.variant) || "base");
      if (seenV.has(variant)) continue;
      seenV.add(variant);
      const env = v && v.env && typeof v.env === "object" ? v.env : {};
      agents.push({
        agentId: "agent-" + role + "-" + variant + "-" + String(generation).padStart(3, "0"),
        role,
        variant,
        slotId: slotId++,
        generation,
        branch: "rsi/agent/" + role + "/" + variant + "/gen/" + generation,
        branchOf: "refs/heads/rsi/source/live",
        populationQuota: Math.max(1, Number(quotaByRole[raw] ?? quotaByRole[role] ?? 1) | 0),
        policy: { variant, env },
        worktreeRepo: null,
        runnerScript: null,
        commit: null,
      });
    }
  }
  return agents;
}

function selectorRoleSet(obj = {}) {
  const roles = Array.isArray(obj.roles)
    ? obj.roles.map((r) => safeRefPart(r)).filter(Boolean)
    : [];
  if (roles.length) return new Set(roles);
  if (obj.role != null) return new Set([safeRefPart(obj.role)]);
  return null;
}

// PURE selector: which genome serves a team. `selector` is a primitive slotId (legacy) or
// { role, benchTeamId, benchTeams, slotId }. Agent-type first; when a role has MULTIPLE variants, REPLICATION
// spreads the benchmark's teams across them by populationQuota, picking THIS team's variant by benchTeamId.
export function matchAgentSlot(agents, selector) {
  if (!Array.isArray(agents) || !agents.length) return null;
  const obj = selector && typeof selector === "object" ? selector : null;
  const roleSet = obj ? selectorRoleSet(obj) : null;
  const slotId = obj ? obj.slotId : selector;
  if (roleSet && roleSet.size) {
    const variants = agents.filter((a) => a && a.runnerScript && roleSet.has(String(a.role)));
    if (variants.length === 1) return variants[0];
    if (variants.length > 1) {
      const versions = variants.map((v) => ({ id: v.agentId, fitness: Math.max(0, Number(v.populationQuota) || 0) }));
      const nTeams = Number(obj && obj.benchTeams) > 0 ? Number(obj.benchTeams) : variants.length;
      const teamId = Number.isFinite(Number(obj && obj.benchTeamId)) ? Number(obj.benchTeamId) : 0;
      const chosen = selectVersionForTeam(versions, teamId, nTeams);
      const hit = chosen && variants.find((v) => v.agentId === chosen.id);
      return hit || variants[((teamId % variants.length) + variants.length) % variants.length];
    }
    return null;
  }
  if (slotId != null) {
    const bySlot = agents.find((a) => a && a.runnerScript && String(a.slotId) === String(slotId));
    if (bySlot) return bySlot;
  }
  return null;
}

// PURE roster: expose the logical lineage slots available to a single society process. This does NOT spawn
// subprocesses; it tells the society which branch/genome lineages are competing for this role so the fleet can pass a
// compact, structured roster alongside the shared brain. Selection still uses matchAgentSlot, so quota restaging has one
// source of truth.
export function lineageRosterForRole(agents, selector = {}) {
  const obj = selector && typeof selector === "object" ? selector : {};
  const roleSet = selectorRoleSet(obj);
  const slots = Math.max(1, Math.floor(Number(obj.populationSlots ?? obj.benchTeams ?? 1) || 1));
  const seen = new Set();
  const out = [];
  for (let slot = 0; slot < slots; slot++) {
    const agent = matchAgentSlot(agents, { ...obj, benchTeamId: slot, benchTeams: slots, slotId: slot });
    if (!agent || seen.has(agent.agentId)) continue;
    if (roleSet && roleSet.size && !roleSet.has(String(agent.role))) continue;
    seen.add(agent.agentId);
    out.push({
      slotId: slot,
      agentId: agent.agentId,
      role: agent.role,
      variant: agent.variant,
      generation: agent.generation,
      branch: agent.branch,
      commit: agent.commit || null,
      runnerScript: agent.runnerScript || null,
      populationQuota: Math.max(0, Number(agent.populationQuota) || 0),
      policy: agent.policy || null,
    });
  }
  return out;
}

// PURE: re-stage quotas across the population given executed per-agent fitness. Variants compete WITHIN their role
// (no cross-role theft); each role's slots are re-allocated by stagePopulationQuota (subset → proven → propagate).
// slotsByRole overrides a role's team pool (default = the role's current quota sum). Returns a NEW agents[].
export function restagePopulationAgents(agents, fitnessByAgent = {}, { slotsByRole = {}, probeQuota = 1, minTrials = 4 } = {}) {
  const byRole = new Map();
  for (const a of agents || []) {
    if (!a || a.role == null) continue;
    if (!byRole.has(a.role)) byRole.set(a.role, []);
    byRole.get(a.role).push(a);
  }
  const newQuota = new Map();
  for (const [role, variants] of byRole) {
    const stats = variants.map((a) => ({
      agentId: a.agentId,
      successes: Number((fitnessByAgent[a.agentId] || {}).successes) || 0,
      trials: Number((fitnessByAgent[a.agentId] || {}).trials) || 0,
    }));
    const N = Number.isFinite(Number(slotsByRole[role])) && Number(slotsByRole[role]) > 0
      ? Math.floor(Number(slotsByRole[role]))
      : variants.reduce((s, a) => s + Math.max(1, Number(a.populationQuota) || 1), 0);
    const q = stagePopulationQuota(stats, N, { probeQuota, minTrials });
    for (const [id, n] of q) newQuota.set(id, n);
  }
  return (agents || []).map((a) => ({ ...a, populationQuota: newQuota.has(a.agentId) ? newQuota.get(a.agentId) : (a.populationQuota || 0) }));
}

// No-spend selftest of the PURE population logic (diverse plan / variant replication / per-role staged-propagation).
export function runPopulationSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };

  // A1 planAgentPopulation — MULTI-VARIANT (de-mono)
  const plan = planAgentPopulation({ roles: ["gaia", "arc", "gaia", "swe", "tb2"] });
  ok("plan: roles deduped + variants expanded (4×3 = 12 genomes)", plan.length === 12);
  ok("plan: all 12 genome ids distinct", new Set(plan.map((a) => a.agentId)).size === 12);
  ok("plan: agentId carries role+variant", plan[0].agentId === "agent-gaia-deep-000" && plan[1].agentId === "agent-gaia-broad-000");
  ok("plan: branch carries role+variant", plan[1].branch === "rsi/agent/gaia/broad/gen/0");
  ok("plan: variants are DIFFERENT genomes (env differs — NOT mono)", JSON.stringify(plan[0].policy.env) !== JSON.stringify(plan[1].policy.env));
  ok("plan: real consumed levers in env", plan[0].policy.env.OMEGA_ORG_DEPTH === "3" && plan[1].policy.env.OMEGA_ORG_TRIANGULATE === "1");
  ok("plan: slotIds 0..11 contiguous", plan.map((a) => a.slotId).join(",") === Array.from({ length: 12 }, (_, i) => i).join(","));
  const plan2 = planAgentPopulation({ roles: ["gaia"], variantsByRole: { gaia: [{ variant: "x", env: { A: "1" } }, { variant: "y", env: {} }, { variant: "x", env: {} }] } });
  ok("plan: custom variants, dedup within role (x,y,x -> x,y)", plan2.length === 2 && plan2[0].variant === "x" && plan2[1].variant === "y");

  // A2 matchAgentSlot — variant REPLICATION within a role
  const agents = plan.map((a) => ({ ...a, runnerScript: "/x/" + a.role + "/" + a.variant }));
  const explore = [0, 1, 2].map((tid) => matchAgentSlot(agents, { role: "gaia", benchTeamId: tid, benchTeams: 3 }).variant);
  ok("match: 3 equal-quota variants -> 3 teams cover all 3 (explore)", new Set(explore).size === 3);
  const agentsW = agents.map((a) => a.role !== "gaia" ? a : (a.agentId === "agent-gaia-deep-000" ? { ...a, populationQuota: 6 } : { ...a, populationQuota: 0 }));
  const winnerPicks = [0, 1, 2, 3, 4, 5].map((tid) => matchAgentSlot(agentsW, { role: "gaia", benchTeamId: tid, benchTeams: 6 }).variant);
  ok("match: winner variant REPLICATES more (deep takes all 6)", winnerPicks.filter((v) => v === "deep").length === 6);
  ok("match: deterministic (same selector -> same genome)", matchAgentSlot(agents, { role: "arc", benchTeamId: 1, benchTeams: 3 }).agentId === matchAgentSlot(agents, { role: "arc", benchTeamId: 1, benchTeams: 3 }).agentId);
  ok("match: single-variant role returns it", (matchAgentSlot([agents.find((a) => a.role === "swe")], { role: "swe" }) || {}).role === "swe");
  ok("match: legacy primitive slotId", (matchAgentSlot(agents, 5) || {}).slotId === 5);
  ok("match: unknown role -> null", matchAgentSlot(agents, { role: "nope" }) === null);
  ok("match: empty agents -> null", matchAgentSlot([], { role: "gaia" }) === null);
  const roster = lineageRosterForRole(agents, { role: "gaia", populationSlots: 3 });
  ok("lineage roster: one society can see all equal-quota role variants", roster.length === 3 && new Set(roster.map((a) => a.variant)).size === 3);
  const winnerRoster = lineageRosterForRole(agentsW, { role: "gaia", populationSlots: 6 });
  ok("lineage roster: quota collapse exposes the surviving lineage once", winnerRoster.length === 1 && winnerRoster[0].variant === "deep");
  const mixedRoster = lineageRosterForRole(agents, { roles: ["tb2", "swe"], populationSlots: 6 });
  ok("lineage roster: global society can see multiple benchmark roles", mixedRoster.length === 6 && new Set(mixedRoster.map((a) => a.role)).size === 2 && !mixedRoster.some((a) => a.role === "arc"));

  // A3 restagePopulationAgents — PER-ROLE (no cross-role theft)
  const pop = planAgentPopulation({ roles: ["gaia", "arc"] }).map((a) => ({ ...a, runnerScript: "/x" }));
  const fit = { "agent-gaia-deep-000": { successes: 9, trials: 10 }, "agent-gaia-broad-000": { successes: 1, trials: 10 }, "agent-gaia-frugal-000": { successes: 1, trials: 10 } };
  const restaged = restagePopulationAgents(pop, fit, { slotsByRole: { gaia: 6, arc: 3 }, minTrials: 4 });
  const qg = Object.fromEntries(restaged.filter((a) => a.role === "gaia").map((a) => [a.variant, a.populationQuota]));
  const qaSum = restaged.filter((a) => a.role === "arc").reduce((s, a) => s + a.populationQuota, 0);
  ok("restage: proven gaia 'deep' grows most within gaia", qg.deep > qg.broad && qg.deep > qg.frugal);
  ok("restage: gaia quotas sum to its pool (6)", qg.deep + qg.broad + qg.frugal === 6);
  ok("restage: arc untouched by gaia fitness (sums to its own pool 3)", qaSum === 3);

  console.log("[population-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runPopulationSelftest() ? 0 : 1;
}

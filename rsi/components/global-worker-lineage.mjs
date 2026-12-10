// global-worker-lineage — assign each global-society WORKER process a distinct genome lineage.
//
// THE BUG this fixes (2026-07-03): in global-society mode all K workers resolved to the SAME
// agentId (agent-tb2-deep-000) because the selector passed nTeams=16 (logical population slots)
// with worker teamIds 0/1 — selectVersionForTeam packs the top lineage's slots first, so teamId
// 0 and 1 both landed on lineage[0]. Every solve credited ONE lineage, so fitness attribution
// could not tell lineages apart and replication/restaging had nothing to select between — the
// genome layer ran as a single clone.
//
// FIX: with K real workers and L candidate lineages, bind worker j to lineage
// (j + rotationOffset*K) mod L, weighted by quota so a proven lineage (higher quota → more
// slots) is picked more often, while a per-restart rotationOffset walks the 2 worker slots
// across all L lineages over successive runs (explore all, exploit winners). Pure + testable.

import { fileURLToPath } from "node:url";
import { allocateReplicas } from "./genome-evolution.mjs";

export const GLOBAL_WORKER_LINEAGE_PROTOCOL = "omega-global-worker-lineage/v0";

/**
 * @param {object[]} agents         active-matrix agents ({agentId, role, variant, populationQuota, runnerScript, ...})
 * @param {string[]} benchmarks     the benchmarks this global team serves (e.g. ["tb2","swe"]) — lineage roles
 * @param {number}   workerIndex    this worker's index j in [0, workerCount)
 * @param {number}   workerCount    K = number of concurrent global workers
 * @param {number}   rotationOffset per-run counter so K workers walk across all lineages over restarts
 * @returns {object|null} the chosen agent, or null if no lineage matches
 */
export function assignGlobalWorkerLineage(agents, benchmarks, workerIndex, workerCount, rotationOffset = 0) {
  const roleSet = new Set((benchmarks || []).map((b) => String(b || "").trim().toLowerCase()).filter(Boolean));
  const lineages = (Array.isArray(agents) ? agents : [])
    .filter((a) => a && a.agentId && a.runnerScript && roleSet.has(String(a.role).toLowerCase()));
  if (!lineages.length) return null;
  // Stable order so the rotation is deterministic across processes (agentId sort).
  lineages.sort((a, b) => String(a.agentId).localeCompare(String(b.agentId)));
  const L = lineages.length;
  const K = Math.max(1, Math.floor(Number(workerCount) || 1));
  const j = ((Math.floor(Number(workerIndex) || 0) % K) + K) % K;
  const off = ((Math.floor(Number(rotationOffset) || 0) % L) + L) % L;

  // Quota-weighted slot ring: a lineage with higher populationQuota (proven fitter by the
  // restage step) claims more of the L ring positions, so the (j + off*K) index lands on it
  // more often. Equal quota → an even ring (round-robin), which is what we want before any
  // fitness signal exists.
  const versions = lineages.map((a) => ({ id: a.agentId, fitness: Math.max(1e-6, Number(a.populationQuota) || 1) }));
  const alloc = allocateReplicas(versions, L);
  const ring = [];
  for (const a of lineages) for (let i = 0; i < (alloc.get(a.agentId) || 0); i++) ring.push(a.agentId);
  const order = ring.length === L ? ring : lineages.map((a) => a.agentId); // fallback: plain order
  const pick = order[(((j + off * K) % L) + L) % L];
  return lineages.find((a) => a.agentId === pick) || lineages[(((j + off * K) % L) + L) % L];
}

function runSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[global-worker-lineage-selftest] FAIL " + name); } };
  const mk = (id, role, quota = 1) => ({ agentId: id, role, variant: id.split("-")[2] || "deep", populationQuota: quota, runnerScript: "/x/" + id + "/omega-org.mjs" });
  const agents = [
    mk("agent-tb2-deep-000", "tb2"), mk("agent-tb2-broad-000", "tb2"), mk("agent-tb2-frugal-000", "tb2"),
    mk("agent-swe-deep-000", "swe"), mk("agent-swe-broad-000", "swe"), mk("agent-swe-frugal-000", "swe"),
    mk("agent-matrix-deep-000", "matrix"),
  ];
  const bench = ["tb2", "swe"];
  // 2 workers, equal quota, offset 0 → distinct lineages
  const w0 = assignGlobalWorkerLineage(agents, bench, 0, 2, 0);
  const w1 = assignGlobalWorkerLineage(agents, bench, 1, 2, 0);
  ok("two workers get distinct lineages", w0 && w1 && w0.agentId !== w1.agentId);
  ok("never selects a matrix lineage", w0.role !== "matrix" && w1.role !== "matrix");
  // rotation walks across all 6 lineages over 3 offsets
  const covered = new Set();
  for (let off = 0; off < 3; off++) { covered.add(assignGlobalWorkerLineage(agents, bench, 0, 2, off).agentId); covered.add(assignGlobalWorkerLineage(agents, bench, 1, 2, off).agentId); }
  ok("rotation covers all 6 lineages in 3 restarts", covered.size === 6);
  // deterministic: same inputs → same lineage
  ok("deterministic", assignGlobalWorkerLineage(agents, bench, 0, 2, 1).agentId === assignGlobalWorkerLineage(agents, bench, 0, 2, 1).agentId);
  // quota weighting: a 10x-quota lineage is picked for at least one worker at offset 0
  const weighted = agents.map((a) => a.agentId === "agent-swe-deep-000" ? { ...a, populationQuota: 20 } : a);
  const picks = new Set();
  for (let off = 0; off < 3; off++) for (let j = 0; j < 2; j++) picks.add(assignGlobalWorkerLineage(weighted, bench, j, 2, off).agentId);
  ok("high-quota lineage appears in the pick set", picks.has("agent-swe-deep-000"));
  // no matching lineages → null
  ok("null when no lineage matches", assignGlobalWorkerLineage(agents, ["gaia"], 0, 2, 0) === null);
  console.log("[global-worker-lineage-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}

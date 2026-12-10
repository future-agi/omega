#!/usr/bin/env node
/**
 * Live evolutionary run on the fleet — evolve the agent's HARNESS CONFIG as a population.
 *
 * Each BranchVariant is a config genome (a set of gene ids → OMEGA_TB_* env). evolveBranchPopulation
 * evaluates every variant by dispatching its config to a fleet node and running a small TB-2 slice there
 * (pass rate = fitness), then culls the weak, breeds the fit (offspring inherit the parent's genes + a
 * mutation), and spreads winning genes via the shared capability plane. The result is the best-evolved
 * harness config — found by selection, not by hand.
 *
 * Real API spend (runs TB tasks per variant per generation). Run only after the main sweep frees the fleet.
 * Requires your own fleet coordinates — none ship with the repo:
 *   export OMEGA_FLEET_KEY=/path/to/fleet-key.pem   # SSH private key for the fleet nodes
 *   export OMEGA_FLEET_IPS="ip1 ip2 ..."            # space-separated node IPs
 *   node examples/fleet-evolve.mjs
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const { evolveBranchPopulation, createInMemoryBranchStore } =
  await import("../packages/core/dist/evolutionary-branch-population.js");
const { createInMemoryCapabilityPlane } =
  await import("../packages/core/dist/multi-goal-rsi.js");

const KEY = process.env.OMEGA_FLEET_KEY;
const REMOTE_REPOSITORY = process.env.OMEGA_FLEET_REPOSITORY ?? "$HOME/omega";
const REMOTE_LOG = process.env.OMEGA_EVOLVE_LOG ?? "$HOME/evolve-run.log";
const IPS = (process.env.OMEGA_FLEET_IPS ?? "").split(/\s+/).filter(Boolean);
if (!KEY || IPS.length === 0) {
  console.error("fleet-evolve requires explicit fleet coordinates (no defaults ship with the repo):");
  console.error("  export OMEGA_FLEET_KEY=/path/to/fleet-key.pem");
  console.error('  export OMEGA_FLEET_IPS="ip1 ip2 ..."');
  process.exit(1);
}
// accept-new (not "no"): first-connect host keys are recorded, later mismatches fail; BatchMode-safe.
const SSH = ["-i", KEY, "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=10", "-o", "BatchMode=yes"];

// Config genes the population may carry, and the env each maps to. The base is always applied.
const BASE = "OMEGA_TB_MAX_TURNS=80 TB_BACKEND=anthropic";
const GENES = {
  adversarial: "OMEGA_TB_ADVERSARIAL_VERIFY=1 OMEGA_TB_ADVERSARIAL_MAX=2",
  recovery: "OMEGA_TB_TIMEOUT_RECOVERY_MAX_TURNS=20",
  verifyretry: "OMEGA_TB_VERIFICATION_RETRY_MAX_TURNS=20",
  deepctx: "OMEGA_TB_DEEP_CONTEXT=1",
  adaptive: "OMEGA_TB_ADAPTIVE_CONTINUATION=1"
};
const ALL_GENES = Object.keys(GENES);
// A small, config-sensitive slice (mix of pass-prone + failure-prone tasks).
const SLICE = (process.env.OMEGA_EVOLVE_SLICE ??
  "break-filter-js-from-html regex-log adaptive-rejection-sampler largest-eigenval").split(/\s+/).filter(Boolean);

async function ssh(ip, cmd) { try { const { stdout } = await exec("ssh", [...SSH, `ubuntu@${ip}`, cmd]); return stdout; } catch (e) { return e.stdout ?? ""; } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- async node pool: one variant per node at a time ---
const free = [...IPS];
const waiters = [];
const claim = () => new Promise((res) => { const n = free.shift(); n ? res(n) : waiters.push(res); });
const release = (n) => { const w = waiters.shift(); w ? w(n) : free.push(n); };

// --- fleet evaluator: run a variant's config on the slice on one node, return pass rate ---
const evaluator = {
  async evaluate(variant) {
    const ip = await claim();
    try {
      const genomeEnv = variant.genome.map((g) => GENES[g]).filter(Boolean).join(" ");
      const env = `${BASE} ${genomeEnv}`.trim();
      await ssh(ip, `pkill -9 -f 'harbor run' 2>/dev/null; sleep 1; rm -rf ${REMOTE_REPOSITORY}/jobs/* ${REMOTE_LOG} 2>/dev/null; true`);
      await ssh(ip, `cd ${REMOTE_REPOSITORY}/examples/terminal-bench && setsid nohup bash -c 'export ${env}; bash run-tb2.sh -k 1 -n 2 -i "${SLICE.join(" ")}" > ${REMOTE_LOG} 2>&1; echo EVOLVE_DONE >> ${REMOTE_LOG}' >/dev/null 2>&1 </dev/null &`);
      for (let i = 0; i < 75; i += 1) { // up to ~25 min
        await sleep(20_000);
        const done = (await ssh(ip, `grep -c EVOLVE_DONE ${REMOTE_LOG} 2>/dev/null || echo 0`)).trim();
        if (Number(done) > 0) break;
      }
      const passed = Number((await ssh(ip, `grep -rl "^1" ${REMOTE_REPOSITORY}/jobs/*/*__*/verifier/reward.txt 2>/dev/null | wc -l`)).trim()) || 0;
      const scored = Number((await ssh(ip, `ls ${REMOTE_REPOSITORY}/jobs/*/*__*/verifier/reward.txt 2>/dev/null | wc -l`)).trim()) || SLICE.length;
      const rate = passed / Math.max(1, SLICE.length);
      console.log(`  [${variant.id}] genome=[${variant.genome.join(",")}] -> ${passed}/${SLICE.length} pass (${(rate * 100).toFixed(0)}%) on ${ip}`);
      return { successRate: rate, sampleSize: Math.max(scored, SLICE.length) };
    } finally { release(ip); }
  }
};

// deterministic mutation: add the first gene the parent lacks
let mcount = 0;
const mutate = (parent) => { const missing = ALL_GENES.filter((g) => !parent.genome.includes(g)); mcount += 1; return missing.length ? [missing[mcount % missing.length]] : []; };

const seed = [
  { id: "v-base", agentType: "tb-config", branchRef: "base", genome: [], generation: 0 },
  { id: "v-adv", agentType: "tb-config", branchRef: "base", genome: ["adversarial"], generation: 0 },
  { id: "v-adv-rec", agentType: "tb-config", branchRef: "base", genome: ["adversarial", "recovery"], generation: 0 },
  { id: "v-deep", agentType: "tb-config", branchRef: "base", genome: ["deepctx", "adaptive"], generation: 0 }
];

console.log(`[evolve] ${IPS.length} nodes | slice=${SLICE.join(",")} | genes=${ALL_GENES.join(",")}`);
const plane = createInMemoryCapabilityPlane();
const res = await evolveBranchPopulation(seed, {
  generations: 2,
  evaluator,
  branchStore: createInMemoryBranchStore(),
  carryingCapacity: 3,
  survival: { cullAtRisk: false },
  offspringPerParent: 1,
  mutate,
  capabilityPlane: plane
});

console.log("\n=== EVOLUTION RESULT ===");
console.log("mean fitness by generation:", res.meanFitnessByGeneration);
console.log("best fitness by generation:", res.bestFitnessByGeneration);
console.log("culled:", res.culledByGeneration);
console.log(`BEST CONFIG: [${res.best?.genome.join(", ")}] @ ${((res.best?.fitness ?? 0) * 100).toFixed(0)}% (${res.best?.id})`);
console.log("winning env:", `${BASE} ${(res.best?.genome ?? []).map((g) => GENES[g]).join(" ")}`.trim());
process.exit(0);

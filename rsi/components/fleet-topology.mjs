// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// fleet-topology — PURE topology organ for the RSI fleet.
//
// The old fleet used one number for two different things:
//   P_b = OS society processes for benchmark b
//   L_b = logical Matrix lineage slots competing on benchmark b
//
// Matrix v2 defaults to one shared task-society process. Explicit globalWorkers>1 is a federation of independent
// society processes sharing the global queue/rooms, and is labeled as such rather than claiming one process/mesh.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
import { fileURLToPath } from "node:url";

export const FLEET_TOPOLOGY_PROTOCOL = "omega-fleet-topology/v1";

export function boolish(value, fallback = false) {
  if (value === true || value === false) return value;
  if (value == null || value === "") return !!fallback;
  const s = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on", "single", "single-society"].includes(s)) return true;
  if (["0", "false", "no", "off", "legacy", "sharded", "legacy-sharded"].includes(s)) return false;
  return !!fallback;
}

export function fleetSingleSocietyEnabled(scale = {}, env = {}) {
  if (Object.prototype.hasOwnProperty.call(env || {}, "OMEGA_FLEET_SINGLE_SOCIETY")) {
    return boolish(env.OMEGA_FLEET_SINGLE_SOCIETY, true);
  }
  if (Object.prototype.hasOwnProperty.call(scale || {}, "singleSocietyProcess")) {
    return boolish(scale.singleSocietyProcess, true);
  }
  if (scale && scale.processTopology != null) {
    const s = String(scale.processTopology).trim().toLowerCase();
    if (s === "single-society") return true;
    if (s === "legacy-sharded" || s === "sharded") return false;
  }
  return !!(scale && (scale.matrixVersion === "v2" || scale.matrixV2));
}

export function fleetGlobalSocietyEnabled(scale = {}, env = {}) {
  if (Object.prototype.hasOwnProperty.call(env || {}, "OMEGA_FLEET_GLOBAL_SOCIETY")) {
    return boolish(env.OMEGA_FLEET_GLOBAL_SOCIETY, false);
  }
  if (Object.prototype.hasOwnProperty.call(scale || {}, "globalSocietyProcess")) {
    return boolish(scale.globalSocietyProcess, false);
  }
  if (scale && scale.processTopology != null) {
    const s = String(scale.processTopology).trim().toLowerCase();
    if (["global", "global-society", "single-global-society", "one-society", "federated-global-society"].includes(s)) return true;
  }
  return false;
}

export function buildFleetTeams(scale = {}, {
  env = {},
  singleSociety = fleetSingleSocietyEnabled(scale, env),
  globalSociety = fleetGlobalSocietyEnabled(scale, env),
} = {}) {
  const perBenchmark = scale && scale.perBenchmark && typeof scale.perBenchmark === "object" ? scale.perBenchmark : {};
  const entries = Object.entries(perBenchmark)
    .map(([bench, raw]) => [bench, Math.max(0, Math.floor(Number(raw) || 0))])
    .filter(([, slots]) => slots > 0);
  const teams = [];
  if (singleSociety && globalSociety) {
    for (const [bench, slots] of entries.filter(([bench]) => bench === "matrix")) {
      teams.push({
        protocol: FLEET_TOPOLOGY_PROTOCOL,
        bench,
        societyMode: "single-society",
        processCount: 1,
        processIndex: 0,
        benchTeams: 1,
        benchTeamId: 0,
        populationSlots: slots,
        populationSlotId: 0,
        populationSlotIds: Array.from({ length: slots }, (_, i) => i),
      });
    }
    const taskEntries = entries.filter(([bench]) => bench !== "matrix");
    const taskSlots = taskEntries.reduce((sum, [, slots]) => sum + slots, 0);
    if (taskSlots > 0) {
      // globalWorkers > 1 runs K global-society WORKER PROCESSES over the same selected-benchmark
      // queue; omega-org's BENCH_TEAMS sharding gives each an interleaved 1/K partition, so K tasks
      // are genuinely in flight at once. 2026-07-02 lesson: one serial worker for 820 tasks meant
      // effective benchmark concurrency of 1 — a wedged head task stalled the entire fleet.
      // Default 1 (unchanged); size to container memory (each heavy task can hold an 8GB container).
      const workersRaw = env && env.OMEGA_FLEET_GLOBAL_WORKERS != null && env.OMEGA_FLEET_GLOBAL_WORKERS !== ""
        ? env.OMEGA_FLEET_GLOBAL_WORKERS
        : (scale && scale.globalWorkers);
      // Workers shard the WHOLE task corpus mod-K, not just the taskSlots-sized batch, so K>taskSlots
      // still buys finer corpus parallelism. taskSlots was a de-facto memory proxy; the real container-
      // memory guard is now the tb2 grade-serialization lock + infra-watchdog, so honor an explicit
      // operator globalWorkers up to a fork-bomb ceiling (OMEGA_FLEET_MAX_WORKERS, default 32). VM
      // memory is the operator's call — more workers => more concurrent solve containers.
      const hardMax = Math.max(taskSlots, Math.floor(Number(env && env.OMEGA_FLEET_MAX_WORKERS) || 32));
      const workers = Math.max(1, Math.min(hardMax, Math.floor(Number(workersRaw) || 1)));
      const federated = workers > 1;
      for (let j = 0; j < workers; j++) {
        teams.push({
          protocol: FLEET_TOPOLOGY_PROTOCOL,
          bench: "all",
          societyMode: federated ? "federated-global-society-worker" : "global-society",
          globalSociety: !federated,
          federatedGlobalSociety: federated,
          federationWorkers: workers,
          selectedBenchmarks: taskEntries.map(([bench]) => bench),
          perBenchmarkSlots: Object.fromEntries(taskEntries),
          processCount: workers,
          processIndex: j,
          benchTeams: workers,
          benchTeamId: j,
          populationSlots: taskSlots,
          populationSlotId: j,
          populationSlotIds: Array.from({ length: taskSlots }, (_, i) => i),
        });
      }
    }
    return teams;
  }
  for (const [bench, slots] of entries) {
    if (singleSociety) {
      teams.push({
        protocol: FLEET_TOPOLOGY_PROTOCOL,
        bench,
        societyMode: "single-society",
        processCount: 1,
        processIndex: 0,
        benchTeams: 1,
        benchTeamId: 0,
        populationSlots: slots,
        populationSlotId: 0,
        populationSlotIds: Array.from({ length: slots }, (_, i) => i),
      });
    } else {
      for (let j = 0; j < slots; j++) {
        teams.push({
          protocol: FLEET_TOPOLOGY_PROTOCOL,
          bench,
          societyMode: "legacy-sharded",
          processCount: slots,
          processIndex: j,
          benchTeams: slots,
          benchTeamId: j,
          populationSlots: slots,
          populationSlotId: j,
          populationSlotIds: [j],
        });
      }
    }
  }
  return teams;
}

export function summarizeFleetTopology(scale = {}, teams = buildFleetTeams(scale)) {
  const byBench = {};
  for (const t of teams || []) {
    if (!t || !t.bench) continue;
    if (!byBench[t.bench]) byBench[t.bench] = { processes: 0, populationSlots: 0, societyMode: t.societyMode || "unknown" };
    byBench[t.bench].processes += 1;
    byBench[t.bench].populationSlots = Math.max(byBench[t.bench].populationSlots, Math.max(1, Number(t.populationSlots) || 1));
    if (Array.isArray(t.selectedBenchmarks) && t.selectedBenchmarks.length) byBench[t.bench].selectedBenchmarks = t.selectedBenchmarks.slice();
    if (t.perBenchmarkSlots && typeof t.perBenchmarkSlots === "object") byBench[t.bench].perBenchmarkSlots = { ...t.perBenchmarkSlots };
  }
  return {
    protocol: FLEET_TOPOLOGY_PROTOCOL,
    totalProcesses: (teams || []).length,
    totalPopulationSlots: Object.values(byBench).reduce((s, b) => s + Math.max(0, Number(b.populationSlots) || 0), 0),
    byBench,
  };
}

export function runFleetTopologySelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };

  const scale = { matrixVersion: "v2", perBenchmark: { arc: 3, matrix: 1 } };
  const one = buildFleetTeams(scale);
  ok("matrix-v2 defaults to one society process per benchmark", one.length === 2);
  ok("arc keeps three logical lineage slots", one.find((t) => t.bench === "arc").populationSlots === 3);
  ok("arc queue is not sharded in single-society mode", one.find((t) => t.bench === "arc").benchTeams === 1);
  ok("env rollback restores legacy sharding", buildFleetTeams(scale, { env: { OMEGA_FLEET_SINGLE_SOCIETY: "0" } }).filter((t) => t.bench === "arc").length === 3);
  ok("scale rollback restores legacy sharding", buildFleetTeams({ ...scale, singleSocietyProcess: false }).length === 4);
  const sum = summarizeFleetTopology(scale, one);
  ok("summary separates processes from population slots", sum.totalProcesses === 2 && sum.totalPopulationSlots === 4);
  const global = buildFleetTeams({
    matrixVersion: "v2",
    processTopology: "global-society",
    perBenchmark: { matrix: 1, arc: 3, tb2: 8, swe: 8 },
  });
  ok("global mode keeps matrix lane separate", global.length === 2 && global[0].bench === "matrix");
  const all = global.find((t) => t.bench === "all");
  ok("global mode creates one task society across selected benchmarks", all && all.societyMode === "global-society" && all.processCount === 1);
  ok("global mode preserves logical slots as internal population", all && all.populationSlots === 19 && all.populationSlotIds.length === 19);
  ok("global mode records benchmark membership", all && all.selectedBenchmarks.join(",") === "arc,tb2,swe" && all.perBenchmarkSlots.tb2 === 8);
  const multi = buildFleetTeams({
    matrixVersion: "v2",
    processTopology: "global-society",
    globalWorkers: 2,
    perBenchmark: { matrix: 1, tb2: 8, swe: 8 },
  });
  const workers = multi.filter((t) => t.bench === "all");
  ok("globalWorkers spawns an explicitly labeled federation", workers.length === 2 && multi.length === 3 && workers.every((t) => t.federatedGlobalSociety === true && t.globalSociety === false));
  ok("global workers shard the queue via benchTeams", workers.every((t) => t.benchTeams === 2) && workers.map((t) => t.benchTeamId).join(",") === "0,1");
  ok("env override wins for global workers", buildFleetTeams({ matrixVersion: "v2", processTopology: "global-society", globalWorkers: 4, perBenchmark: { matrix: 1, tb2: 8 } }, { env: { OMEGA_FLEET_GLOBAL_WORKERS: "3" } }).filter((t) => t.bench === "all").length === 3);
  ok("default stays one global worker", buildFleetTeams({ matrixVersion: "v2", processTopology: "global-society", perBenchmark: { matrix: 1, tb2: 8 } }).filter((t) => t.bench === "all").length === 1);

  console.log("[fleet-topology-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runFleetTopologySelftest() ? 0 : 1;
}

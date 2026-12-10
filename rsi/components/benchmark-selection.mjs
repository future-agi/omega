// benchmark-selection — PURE benchmark queue selection for omega-org.
//
// Fleet can run a global society over a chosen set of benchmarks. The runner should
// not infer that from a fake benchmark name; it receives an explicit list and filters
// task lists before queue interleaving.
import { fileURLToPath } from "node:url";

export const BENCHMARK_SELECTION_PROTOCOL = "omega-benchmark-selection/v0";

export function parseBenchmarkSelection(raw = "") {
  const out = [];
  const seen = new Set();
  for (const part of String(raw || "").split(",")) {
    const v = part.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

export function filterBenchmarkLists(benchLists = {}, selection = []) {
  const selected = Array.isArray(selection) ? selection.map(String).filter(Boolean) : parseBenchmarkSelection(selection);
  if (!selected.length) {
    return {
      protocol: BENCHMARK_SELECTION_PROTOCOL,
      selectedBenchmarks: [],
      filtered: false,
      benchLists: { ...(benchLists || {}) },
      droppedBenchmarks: [],
    };
  }
  const allow = new Set(selected);
  const kept = {};
  const dropped = [];
  for (const bench of selected) {
    if (Object.prototype.hasOwnProperty.call(benchLists || {}, bench)) {
      const tasks = benchLists[bench];
      kept[bench] = Array.isArray(tasks) ? tasks : [];
    }
  }
  for (const [bench, tasks] of Object.entries(benchLists || {})) {
    if (!allow.has(String(bench))) dropped.push(bench);
  }
  return {
    protocol: BENCHMARK_SELECTION_PROTOCOL,
    selectedBenchmarks: selected,
    filtered: true,
    benchLists: kept,
    droppedBenchmarks: dropped,
  };
}

export function runBenchmarkSelectionSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };
  ok("parse: trims, normalizes, dedups", parseBenchmarkSelection(" TB2, swe, tb2 ").join(",") === "tb2,swe");
  const lists = { arc: [1], tb2: [2], swe: [3], gaia: [4] };
  const none = filterBenchmarkLists(lists, []);
  ok("filter: empty selection keeps all", !none.filtered && Object.keys(none.benchLists).length === 4);
  const some = filterBenchmarkLists(lists, ["tb2", "swe"]);
  ok("filter: selected keeps only requested benchmarks", some.filtered && Object.keys(some.benchLists).join(",") === "tb2,swe");
  const reordered = filterBenchmarkLists({ swe: [3], tb2: [2], arc: [1] }, ["tb2", "swe"]);
  ok("filter: selected order drives queue order", Object.keys(reordered.benchLists).join(",") === "tb2,swe");
  ok("filter: reports dropped benchmarks", some.droppedBenchmarks.includes("arc") && some.droppedBenchmarks.includes("gaia"));
  console.log("[benchmark-selection-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runBenchmarkSelectionSelftest() ? 0 : 1;
}

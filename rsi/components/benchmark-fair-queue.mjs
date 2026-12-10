// benchmark-fair-queue - fair active-branch ordering for one global society.
//
// The fleet may classify tasks into tiers such as unresolved, memory-priority,
// failed-retry, and recall probes. In a global society those tiers must not
// collapse into "all SWE before TB2" just because one benchmark has many more
// tasks. This component keeps the input to the elastic task tree benchmark-fair
// while preserving each benchmark's internal task order.

import { fileURLToPath } from "node:url";

export const BENCHMARK_FAIR_QUEUE_PROTOCOL = "omega-benchmark-fair-queue/v0";

function cleanBench(value) {
  return String(value == null ? "" : value).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "");
}

function clampInt(value, min, max, fallback = min) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function gcd(a, b) {
  let x = Math.abs(Math.floor(Number(a) || 0));
  let y = Math.abs(Math.floor(Number(b) || 0));
  while (y) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

function gcdMany(values) {
  return (values || []).reduce((g, v) => gcd(g, v), 0) || 1;
}

export function queueItemBenchmark(item) {
  return cleanBench(item && item.benchmark || "");
}

export function selectedBenchmarkOrder(selectedBenchmarks = [], items = []) {
  const out = [];
  const seen = new Set();
  for (const bench of selectedBenchmarks || []) {
    const b = cleanBench(bench);
    if (b && !seen.has(b)) {
      seen.add(b);
      out.push(b);
    }
  }
  for (const item of items || []) {
    const b = queueItemBenchmark(item);
    if (b && !seen.has(b)) {
      seen.add(b);
      out.push(b);
    }
  }
  return out;
}

export function weightedBenchmarkCycle(selectedBenchmarks = [], perBenchmarkSlots = {}) {
  const order = selectedBenchmarkOrder(selectedBenchmarks);
  if (!order.length) return [];
  const rawWeights = order.map((bench) => clampInt(perBenchmarkSlots && perBenchmarkSlots[bench], 1, 256, 1));
  const divisor = gcdMany(rawWeights);
  const weights = rawWeights.map((w) => clampInt(w / divisor, 1, 64, 1));
  const cycle = [];
  let remaining = weights.reduce((sum, x) => sum + x, 0);
  const emitted = new Array(order.length).fill(0);
  while (remaining > 0) {
    let bestIndex = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < order.length; i += 1) {
      if (emitted[i] >= weights[i]) continue;
      const score = weights[i] / (emitted[i] + 1);
      if (score > bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    }
    if (bestIndex < 0) break;
    cycle.push(order[bestIndex]);
    emitted[bestIndex] += 1;
    remaining -= 1;
  }
  return cycle.length ? cycle : order;
}

export function benchmarkFairQueue(items = [], {
  selectedBenchmarks = [],
  perBenchmarkSlots = {},
  enabled = true,
} = {}) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (!enabled || list.length <= 1) {
    return {
      protocol: BENCHMARK_FAIR_QUEUE_PROTOCOL,
      enabled: !!enabled,
      queue: list.slice(),
      order: selectedBenchmarkOrder(selectedBenchmarks, list),
      reason: enabled ? "single item" : "disabled",
    };
  }
  const order = selectedBenchmarkOrder(selectedBenchmarks, list);
  const cycle = weightedBenchmarkCycle(order, perBenchmarkSlots);
  const buckets = new Map(order.map((bench) => [bench, []]));
  const overflow = [];
  for (const item of list) {
    const b = queueItemBenchmark(item);
    if (buckets.has(b)) buckets.get(b).push(item);
    else overflow.push(item);
  }
  const queue = [];
  while ([...buckets.values()].some((bucket) => bucket.length)) {
    let moved = false;
    for (const bench of cycle) {
      const bucket = buckets.get(bench);
      if (bucket && bucket.length) {
        queue.push(bucket.shift());
        moved = true;
      }
    }
    if (!moved) break;
  }
  return {
    protocol: BENCHMARK_FAIR_QUEUE_PROTOCOL,
    enabled: true,
    queue: queue.concat(overflow),
    order,
    cycle,
    reason: "weighted round-robin by selected benchmark",
  };
}

export function benchmarkFairTieredQueue({
  tiers = [],
  selectedBenchmarks = [],
  perBenchmarkSlots = {},
  enabled = true,
} = {}) {
  const flat = [];
  const orderSeed = [];
  for (const tier of tiers || []) {
    const items = Array.isArray(tier) ? tier : [];
    for (const item of items) {
      if (item) {
        flat.push(item);
        orderSeed.push(item);
      }
    }
  }
  if (!enabled || flat.length <= 1) {
    return {
      protocol: BENCHMARK_FAIR_QUEUE_PROTOCOL,
      enabled: !!enabled,
      queue: flat,
      order: selectedBenchmarkOrder(selectedBenchmarks, orderSeed),
      reason: enabled ? "single item" : "disabled",
    };
  }
  const order = selectedBenchmarkOrder(selectedBenchmarks, orderSeed);
  const perBenchQueues = new Map(order.map((bench) => [bench, []]));
  const overflow = [];
  for (const tier of tiers || []) {
    for (const item of (Array.isArray(tier) ? tier : [])) {
      const b = queueItemBenchmark(item);
      if (perBenchQueues.has(b)) perBenchQueues.get(b).push(item);
      else overflow.push(item);
    }
  }
  const cycle = weightedBenchmarkCycle(order, perBenchmarkSlots);
  const queue = [];
  while ([...perBenchQueues.values()].some((bucket) => bucket.length)) {
    let moved = false;
    for (const bench of cycle) {
      const bucket = perBenchQueues.get(bench);
      if (bucket && bucket.length) {
        queue.push(bucket.shift());
        moved = true;
      }
    }
    if (!moved) break;
  }
  return {
    protocol: BENCHMARK_FAIR_QUEUE_PROTOCOL,
    enabled: true,
    queue: queue.concat(overflow),
    order,
    cycle,
    reason: "tiered weighted round-robin by selected benchmark",
  };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[benchmark-fair-queue-selftest] FAIL " + name);
    }
  };
  const items = [
    { benchmark: "swe", id: "s1" },
    { benchmark: "swe", id: "s2" },
    { benchmark: "tb2", id: "t1" },
    { benchmark: "swe", id: "s3" },
    { benchmark: "tb2", id: "t2" },
  ];
  const fair = benchmarkFairQueue(items, { selectedBenchmarks: ["tb2", "swe"] }).queue;
  ok("selected benchmark starts first", fair[0].benchmark === "tb2");
  ok("round-robin keeps both benchmarks active", fair.slice(0, 4).map((x) => x.benchmark).join(",") === "tb2,swe,tb2,swe");
  const tiered = benchmarkFairTieredQueue({
    tiers: [[{ benchmark: "swe", id: "s1" }], [{ benchmark: "tb2", id: "t1" }]],
    selectedBenchmarks: ["tb2", "swe"],
  }).queue;
  ok("tiered fairness prevents unresolved-only starvation", tiered[0].benchmark === "tb2" && tiered[1].benchmark === "swe");
  const weighted = benchmarkFairQueue([
    { benchmark: "tb2", id: "t1" },
    { benchmark: "swe", id: "s1" },
    { benchmark: "swe", id: "s2" },
    { benchmark: "swe", id: "s3" },
  ], { selectedBenchmarks: ["tb2", "swe"], perBenchmarkSlots: { tb2: 1, swe: 3 } }).queue;
  ok("weights allow extra larger-benchmark turns", weighted.map((x) => x.benchmark).join(",") === "swe,swe,tb2,swe");
  console.log("[benchmark-fair-queue-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}

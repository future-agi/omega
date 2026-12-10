#!/usr/bin/env node
// Internal measurement tool: wall time, peak RSS (from a fresh child process per run) and event-loop delay of an N-node parallel workflow
// run on a zero-latency stub model, against a sequential run of the same nodes.
// Every result is a deterministic fixture, not a live provider.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { setImmediate as nextTurn } from "node:timers/promises";
import { AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry } from "@omega/core";

export const LABEL = "deterministic fixture, not a live provider";
export const DEFAULT_SIZES = [8, 100, 512, 1000];
export const DEFAULT_RUNS = 5;

const AGENT = { id: "worker", name: "Worker", instructions: "Reply.", model: "stub" };

/** Zero-latency stub provider. `yieldTurn` adds one event-loop turn per call so tests can observe overlap. */
export function createStubProvider({ yieldTurn = false } = {}) {
  const probe = { calls: 0, inFlight: 0, maxInFlight: 0 };
  const provider = {
    id: "stub",
    supports: ["text"],
    billingSource: "caller",
    billing: "free",
    async generate() {
      probe.calls += 1;
      probe.inFlight += 1;
      probe.maxInFlight = Math.max(probe.maxInFlight, probe.inFlight);
      try {
        if (yieldTurn) await nextTurn();
        return { content: "ok" };
      } finally {
        probe.inFlight -= 1;
      }
    }
  };
  return { provider, probe };
}

/** input -> N parallel agent nodes -> output. */
export function buildWorkflow(size) {
  const ids = Array.from({ length: size }, (_, index) => `n${index}`);
  return {
    id: `fan-out-${size}`,
    name: `Fan-out ${size}`,
    outputNodeId: "join",
    maxSupersteps: 8,
    nodes: [
      { id: "input", kind: "input" },
      ...ids.map((id) => ({ id, kind: "agent", config: { agentId: AGENT.id } })),
      { id: "join", kind: "output" }
    ],
    edges: [
      ...ids.map((id) => ({ id: `in-${id}`, source: "input", target: id })),
      ...ids.map((id) => ({ id: `${id}-join`, source: id, target: "join" }))
    ]
  };
}

/** One run. `maxConcurrency: undefined` is the runner default (every ready node starts at once). */
export async function runOnce({ size, maxConcurrency, yieldTurn = false }) {
  const { provider, probe } = createStubProvider({ yieldTurn });
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry()
  });
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: [AGENT],
    ...(maxConcurrency === undefined ? {} : { maxConcurrency })
  });
  const workflow = buildWorkflow(size);
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  histogram.enable();
  const started = process.hrtime.bigint();
  // A run that never yields to timers leaves the histogram empty, so also time a 1 ms timer set at
  // the start: its lateness is the longest stretch the loop was blocked.
  let firstTimerLateMs = 0;
  const timerSet = performance.now();
  const timer = setTimeout(() => { firstTimerLateMs = Math.max(0, performance.now() - timerSet - 1); }, 1);
  const result = await runner.run(workflow, { input: "go" });
  const wallMs = Number(process.hrtime.bigint() - started) / 1e6;
  await new Promise((done) => setTimeout(done, 3));
  clearTimeout(timer);
  histogram.disable();
  const ms = (nanos) => (Number.isFinite(nanos) ? nanos / 1e6 : 0);
  return {
    status: result.status,
    modelCalls: probe.calls,
    maxInFlight: probe.maxInFlight,
    wallMs,
    eventLoopDelayMs: { mean: ms(histogram.mean), p99: ms(histogram.percentile(99)), max: Math.max(ms(histogram.max), firstTimerLateMs) }
  };
}

/**
 * One run in a fresh child process (this file with --child). The child's `resourceUsage().maxRSS` is the
 * OS high-water mark of that process, so it sees the allocation peak in the middle of a run that never
 * returns to the event loop, and no run inherits another run's garbage.
 */
function runInChild({ size, maxConcurrency }) {
  const args = [fileURLToPath(import.meta.url), "--child", String(size)];
  if (maxConcurrency !== undefined) args.push("--max-concurrency", String(maxConcurrency));
  const out = execFileSync(process.execPath, args, { encoding: "utf8", maxBuffer: 1 << 20 });
  return JSON.parse(out);
}

export function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { median, min: sorted[0], max: sorted.at(-1) };
}

function summarizeRuns(runs) {
  return {
    wallMs: summarize(runs.map((run) => run.wallMs)),
    maxRssBytes: summarize(runs.map((run) => run.maxRssBytes)),
    childPids: runs.map((run) => run.pid),
    eventLoopDelayMs: {
      mean: summarize(runs.map((run) => run.eventLoopDelayMs.mean)),
      p99: summarize(runs.map((run) => run.eventLoopDelayMs.p99)),
      max: summarize(runs.map((run) => run.eventLoopDelayMs.max))
    },
    maxInFlight: summarize(runs.map((run) => run.maxInFlight))
  };
}

/** Parallel (runner default) vs sequential (maxConcurrency 1) over the same nodes, `runs` times per size. */
export async function runBench({ sizes = DEFAULT_SIZES, runs = DEFAULT_RUNS } = {}) {
  const entries = [];
  for (const size of sizes) {
    const parallel = [];
    const sequential = [];
    for (let index = 0; index < runs; index += 1) {
      parallel.push(runInChild({ size }));
      sequential.push(runInChild({ size, maxConcurrency: 1 }));
    }
    for (const run of [...parallel, ...sequential]) {
      if (run.status !== "succeeded" || run.modelCalls !== size) {
        throw new Error(`size ${size}: run ended ${run.status} with ${run.modelCalls} model calls`);
      }
    }
    const ratios = parallel.map((run, index) => run.wallMs / sequential[index].wallMs);
    entries.push({ size, parallel: summarizeRuns(parallel), sequential: summarizeRuns(sequential), ratio: summarize(ratios) });
  }
  return {
    label: LABEL,
    generatedAt: new Date().toISOString(),
    node: process.version,
    runs,
    rssSource: "child process resourceUsage().maxRSS",
    note: "Every run is measured in a fresh child process, so wall times include a cold start and no run inherits another run's memory. ratio is parallel wall time / sequential wall time per paired run. Peak RSS is the OS high-water mark (resourceUsage().maxRSS) of the fresh child process; it includes the process's start-up memory, so compare rows by their difference, not their absolute size. Event-loop delay max is the larger of the delay histogram max and the lateness of a 1 ms timer set at run start.",
    sizes: entries
  };
}

function parseArgs(argv) {
  if (argv[0] === "--child") return { child: true, size: Number(argv[1]), maxConcurrency: argv[2] === "--max-concurrency" ? Number(argv[3]) : undefined };
  const options = { sizes: DEFAULT_SIZES, runs: DEFAULT_RUNS, out: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--sizes") {
      options.sizes = String(value).split(",").map(Number);
      index += 1;
    } else if (flag === "--runs") {
      options.runs = Number(value);
      index += 1;
    } else if (flag === "--out") {
      options.out = value;
      index += 1;
    } else {
      throw new Error(`Unknown argument ${flag}. Usage: --sizes 8,100 --runs 5 [--out file.json]`);
    }
  }
  if (!options.sizes.every((size) => Number.isInteger(size) && size > 0)) throw new Error("--sizes must be positive integers.");
  if (!Number.isInteger(options.runs) || options.runs < 1) throw new Error("--runs must be a positive integer.");
  return options;
}

function printReport(report, file) {
  const f = (s, digits = 1) => `${s.median.toFixed(digits)} (${s.min.toFixed(digits)}-${s.max.toFixed(digits)})`;
  console.log(`Fan-out overhead: ${LABEL}`);
  console.log(`runs per size: ${report.runs}; cells are median (min-max)`);
  console.log("size | parallel ms | sequential ms | ratio | parallel max RSS MB (child) | parallel loop delay max ms");
  for (const entry of report.sizes) {
    const mb = { median: entry.parallel.maxRssBytes.median / 1048576, min: entry.parallel.maxRssBytes.min / 1048576, max: entry.parallel.maxRssBytes.max / 1048576 };
    console.log(`${entry.size} | ${f(entry.parallel.wallMs)} | ${f(entry.sequential.wallMs)} | ${f(entry.ratio, 3)} | ${f(mb, 0)} | ${f(entry.parallel.eventLoopDelayMs.max)}`);
  }
  console.log(`wrote ${file}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2));
  if (options.child) {
    const result = await runOnce({ size: options.size, maxConcurrency: options.maxConcurrency });
    if (result.status !== "succeeded" || result.modelCalls !== options.size) throw new Error(`size ${options.size}: run ended ${result.status} with ${result.modelCalls} model calls`);
    process.stdout.write(`${JSON.stringify({ ...result, pid: process.pid, maxRssBytes: process.resourceUsage().maxRSS * 1024 })}\n`);
    process.exit(0);
  }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const file = resolve(options.out ?? `${root}/.omega/bench/fan-out-overhead/${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}.json`);
  const report = await runBench(options);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  printReport(report, file);
}

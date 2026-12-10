import { execFileSync, fork } from "node:child_process";
import { createWriteStream, readFileSync, realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { cpus } from "node:os";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  agent, createAgentFlow, createOmega, validateAgentWorkflow, validateAgainstSchema,
  type AgentWorkflow, type JsonObject, type JsonValue, type ModelProvider, type OmegaAgentFlow
} from "@omega/core";
import { writeOverheadJson } from "./orchestration-overhead-json.js";

export type OverheadSuite = "agentrearrange" | "flat";
export type OverheadShape = "chain" | "fanout" | "diamond" | "layered";
export type OverheadArm = "agent-flow" | "raw-engine" | "app-promise-all";
export type OverheadSemanticMode = "all-history" | "previous-step";
const SHAPES: readonly OverheadShape[] = ["chain", "fanout", "diamond", "layered"];
const INPUT = "Return the fixed benchmark response.";
const STUB_CONTENT = "done";
const PROTOCOL = {
  stubContent: STUB_CONTENT, task: INPUT, stubExecution: "async-timer", warmupAgents: 4,
  memoryRuns: 1, constructionSamples: 1, rearrangeChanges: 4, paperLayerWidth: 8,
  maxConcurrency: null, maxSupersteps: "2*N+4", tracing: "bounded-in-memory", forcedGc: false
} as const;
const MEMORY_LABELS = {
  rssDeltaBytes: "process RSS sampled peak minus baseline (bytes)",
  heapDeltaBytes: "V8 heapUsed sampled peak minus baseline (bytes)"
} as const;

export interface OverheadParameters {
  readonly suite: OverheadSuite;
  readonly scales: readonly number[];
  readonly shapes: readonly OverheadShape[];
  readonly arms: readonly OverheadArm[];
  readonly runs: number;
  readonly delayMs: number;
  readonly sampleMs: number;
  readonly semanticMode: OverheadSemanticMode;
  readonly freshProcess: boolean;
  readonly warmupRuns: 1;
}
export interface OverheadMemory {
  labels: typeof MEMORY_LABELS;
  baselineRssBytes: number;
  peakRssBytes: number;
  rssDeltaBytes: number;
  baselineHeapUsedBytes: number;
  peakHeapUsedBytes: number;
  heapDeltaBytes: number;
  peakThreads: number | null;
  samples: number;
}
export interface OverheadCall {
  agentId: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  input: string;
}
export interface OverheadOutput extends JsonObject { agentId: string; content: string }
interface RunEvidence {
  modelCalls: number;
  callsByAgent: Record<string, number>;
  calls: OverheadCall[];
  outputs: OverheadOutput[];
  finalOutput: JsonValue;
  correctness: { passed: boolean; errors: string[] };
}
const METRICS = ["wallMs", "measuredBaselineMs", "configuredDelayResidualMs", "overheadMs", "overheadPerHopMs"] as const;
type RunTiming = Record<(typeof METRICS)[number], number>;
export type OverheadRun = RunEvidence & (
  { status: "passed" } & RunTiming | { status: "failed"; code: string }
);
export type OverheadSample = OverheadRun & { memory: OverheadMemory };
export interface MeasurementSummary { median: number; p90: number }
export interface RearrangeMeasurement { samplesMs: number[]; summary: MeasurementSummary }
export interface OverheadCell {
  status: "passed" | "failed";
  suite: OverheadSuite;
  shape: OverheadShape;
  arm: OverheadArm;
  processId: number;
  agents: number;
  nodes: number;
  edges: number;
  flow: string;
  layerWidths: number[];
  criticalPathLength: number;
  theoreticalModelMs: number;
  semanticMode: OverheadSemanticMode;
  semanticImplementation: "provider-history-adapter" | "native-previous-step";
  warmupShape: "diamond" | "fanout";
  warmup: OverheadSample;
  memoryRun: OverheadSample;
  memory: OverheadMemory;
  construction: { totalMs: number; agentMs: number; agentPerAgentMs: number; appMs: number; graphMs: number };
  rearrange: RearrangeMeasurement | null;
  rearrangeMethod: "rearrange" | "graph-rebuild" | "not-applicable";
  rearrangeTarget: OverheadShape | null;
  rearrangeError: string | null;
  samples: OverheadSample[];
  summary: Record<(typeof METRICS)[number], MeasurementSummary> | null;
}
export interface OrchestrationOverheadReport {
  schemaVersion: 2;
  benchmark: "omega-orchestration-overhead";
  environment: {
    nodeVersion: string; platform: string; arch: string;
    cpuModel: string; coreCount: number; gitHead: string | null;
  };
  parameters: OverheadParameters;
  protocol: typeof PROTOCOL;
  cells: OverheadCell[];
}

const numberSchema: JsonObject = { type: "number" };
const nonnegative: JsonObject = { type: "number", minimum: 0 };
const integer: JsonObject = { type: "integer", minimum: 0 };
const positiveInteger: JsonObject = { type: "integer", minimum: 1 };
const stringSchema: JsonObject = { type: "string" };
const enumeration = (values: readonly string[]): JsonObject => ({ type: "string", enum: [...values] });
const array = (items: JsonObject, minItems = 0): JsonObject => ({ type: "array", minItems, items });
const objectSchema = (properties: Record<string, JsonObject>): JsonObject => ({
  type: "object", required: Object.keys(properties), properties, additionalProperties: false
});
const nullable = (schema: JsonObject): JsonObject => ({ anyOf: [schema, { type: "null" }] });
const statsSchema = objectSchema({ median: numberSchema, p90: numberSchema });
const memorySchema = objectSchema({
  labels: objectSchema(Object.fromEntries(Object.entries(MEMORY_LABELS).map(([key, value]) => [key, { type: "string", const: value }]))),
  baselineRssBytes: integer, peakRssBytes: integer, rssDeltaBytes: integer,
  baselineHeapUsedBytes: integer, peakHeapUsedBytes: integer, heapDeltaBytes: integer,
  peakThreads: nullable(positiveInteger), samples: positiveInteger
});
const evidenceSchema = {
  modelCalls: integer, callsByAgent: { type: "object", additionalProperties: integer },
  calls: array(objectSchema({ agentId: stringSchema, startMs: nonnegative, endMs: nonnegative, durationMs: nonnegative, input: stringSchema })),
  outputs: array(objectSchema({ agentId: stringSchema, content: stringSchema })),
  finalOutput: {}, memory: memorySchema
};
const sampleSchema: JsonObject = { anyOf: [
  objectSchema({ ...evidenceSchema, status: { const: "passed" },
    correctness: objectSchema({ passed: { const: true }, errors: { ...array(stringSchema), maxItems: 0 } }),
    ...Object.fromEntries(METRICS.map((key) => [key, numberSchema])) }),
  objectSchema({ ...evidenceSchema, status: { const: "failed" }, code: stringSchema,
    correctness: objectSchema({ passed: { const: false }, errors: array(stringSchema, 1) }) })
] };
export const ORCHESTRATION_OVERHEAD_SCHEMA: JsonObject = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  ...objectSchema({
    schemaVersion: { type: "integer", const: 2 }, benchmark: { const: "omega-orchestration-overhead" },
    environment: objectSchema({
      nodeVersion: stringSchema, platform: stringSchema, arch: stringSchema, cpuModel: stringSchema,
      coreCount: positiveInteger, gitHead: nullable({ type: "string", pattern: "^[a-f0-9]{40,64}$" })
    }),
    parameters: objectSchema({
      suite: enumeration(["agentrearrange", "flat"]),
      scales: array({ type: "integer", minimum: 4, maximum: 1000 }, 1),
      shapes: array(enumeration(SHAPES), 1), arms: array(enumeration(["agent-flow", "raw-engine", "app-promise-all"]), 1),
      runs: { type: "integer", minimum: 3 }, delayMs: nonnegative, sampleMs: positiveInteger,
      semanticMode: enumeration(["all-history", "previous-step"]), freshProcess: { type: "boolean" }, warmupRuns: { const: 1 }
    }),
    protocol: objectSchema(Object.fromEntries(Object.entries(PROTOCOL).map(([key, value]) => [key, { const: value }]))),
    cells: array(objectSchema({
      status: enumeration(["passed", "failed"]), suite: enumeration(["agentrearrange", "flat"]), shape: enumeration(SHAPES),
      arm: enumeration(["agent-flow", "raw-engine", "app-promise-all"]), processId: positiveInteger,
      agents: positiveInteger, nodes: positiveInteger, edges: integer, flow: stringSchema,
      layerWidths: array(positiveInteger, 1), criticalPathLength: positiveInteger, theoreticalModelMs: nonnegative,
      semanticMode: enumeration(["all-history", "previous-step"]),
      semanticImplementation: enumeration(["provider-history-adapter", "native-previous-step"]),
      warmupShape: enumeration(["diamond", "fanout"]), warmup: sampleSchema, memoryRun: sampleSchema, memory: memorySchema,
      construction: objectSchema({ totalMs: nonnegative, agentMs: nonnegative, agentPerAgentMs: nonnegative, appMs: nonnegative, graphMs: nonnegative }),
      rearrange: nullable(objectSchema({ samplesMs: { ...array(nonnegative, 4), maxItems: 4 }, summary: statsSchema })),
      rearrangeMethod: enumeration(["rearrange", "graph-rebuild", "not-applicable"]),
      rearrangeTarget: nullable(enumeration(SHAPES)), rearrangeError: nullable(stringSchema),
      samples: array(sampleSchema, 3), summary: nullable(objectSchema(Object.fromEntries(METRICS.map((key) => [key, statsSchema]))))
    }), 1)
  })
};

function parameters(options: Partial<OverheadParameters>): OverheadParameters {
  const suite = options.suite ?? "agentrearrange";
  const result: OverheadParameters = {
    suite, scales: [...(options.scales ?? (suite === "flat" ? [10, 50, 100, 250, 500, 1000] : [8, 32, 128, 512]))],
    shapes: [...(options.shapes ?? (suite === "flat" ? ["fanout"] : SHAPES))],
    arms: [...(options.arms ?? (suite === "flat" ? ["app-promise-all"] : ["agent-flow", "raw-engine"]))],
    runs: options.runs ?? 5, delayMs: options.delayMs ?? (suite === "flat" ? 200 : 10),
    sampleMs: options.sampleMs ?? 5, semanticMode: options.semanticMode ?? (suite === "flat" ? "previous-step" : "all-history"),
    freshProcess: options.freshProcess ?? false, warmupRuns: 1
  };
  if (!["agentrearrange", "flat"].includes(suite)) throw new Error("unknown suite");
  if (!result.scales.length || result.scales.some((n) => !Number.isInteger(n) || n < 4 || n > 1000)
    || new Set(result.scales).size !== result.scales.length) throw new Error("scales must be distinct integers from 4 through 1000");
  if (!result.shapes.length || result.shapes.some((shape) => !SHAPES.includes(shape))
    || new Set(result.shapes).size !== result.shapes.length) throw new Error("shapes must be distinct paper shapes");
  const allowedArms = suite === "flat" ? ["app-promise-all"] : ["agent-flow", "raw-engine"];
  if (!result.arms.length || result.arms.some((arm) => !allowedArms.includes(arm))
    || new Set(result.arms).size !== result.arms.length) throw new Error("arms do not match suite");
  if (suite === "flat" && (result.shapes.length !== 1 || result.shapes[0] !== "fanout")) throw new Error("flat suite requires fanout");
  if (!Number.isSafeInteger(result.runs) || result.runs < 3) throw new Error("repeat/runs must be an integer >= 3");
  if (!Number.isInteger(result.delayMs) || result.delayMs < 0 || result.delayMs > 2_147_483_647) throw new Error("delayMs is outside the Node timer range");
  if (!Number.isInteger(result.sampleMs) || result.sampleMs < 1 || result.sampleMs > 2_147_483_647) throw new Error("sampleMs is outside the Node timer range");
  if (!["all-history", "previous-step"].includes(result.semanticMode)) throw new Error("unknown semantic mode");
  if (typeof result.freshProcess !== "boolean") throw new Error("freshProcess must be boolean");
  return result;
}

function layersFor(shape: OverheadShape, n: number): string[][] {
  if (!SHAPES.includes(shape) || !Number.isInteger(n) || n < 4 || n > 1000) throw new Error("expected a paper shape and 4 through 1000 agents");
  const widths = shape === "chain" ? Array<number>(n).fill(1)
    : shape === "fanout" ? [n] : shape === "diamond" ? [1, n - 2, 1]
      : Array.from({ length: Math.ceil(n / 8) }, (_, index) => Math.min(8, n - index * 8));
  let next = 0;
  return widths.map((width) => Array.from({ length: width }, () => `a${next++}`));
}
const flowString = (layers: readonly string[][]) => layers.map((layer) => layer.join(",")).join(" -> ");
const labelled = (ids: readonly string[]): OverheadOutput[] => ids.map((agentId) => ({ agentId, content: STUB_CONTENT }));
function previousInput(ids: readonly string[]): JsonValue {
  return ids.length === 1 ? `{{nodes.${ids[0]}.content}}`
    : ids.map((agentId) => ({ agentId, content: `{{nodes.${agentId}.content}}` }));
}
function rawWorkflow(layers: string[][], withOutput: boolean): AgentWorkflow {
  const nodes: AgentWorkflow["nodes"][number][] = [];
  const edges: AgentWorkflow["edges"][number][] = [];
  const edge = (source: string, target: string) => edges.push({ id: `edge-${edges.length}`, source, target });
  layers.forEach((layer, index) => {
    for (const id of layer) {
      nodes.push({ id, kind: "agent", config: { agentId: id, input: index === 0 ? INPUT : previousInput(layers[index - 1]!) } });
      for (const source of layers[index - 1] ?? []) edge(source, id);
    }
  });
  if (withOutput) {
    nodes.push({ id: "result", kind: "output", config: { input: previousInput(layers.at(-1)!) } });
    for (const source of layers.at(-1)!) edge(source, "result");
  }
  return { id: "orchestration-overhead", name: "Orchestration overhead", entryNodeIds: layers[0]!, nodes, edges,
    ...(withOutput ? { outputNodeId: "result" } : {}) };
}
/** Paper agent layers; raw-engine execution adds one non-agent output collector. */
export function buildOverheadTopology(shape: OverheadShape, n: number) {
  const layers = layersFor(shape, n);
  return { layers, flow: flowString(layers), criticalPathLength: layers.length, workflow: rawWorkflow(layers, false) };
}

export class ModelCallCountError extends Error {
  readonly code = "ORCHESTRATION_MODEL_CALL_COUNT";
  constructor(readonly agentId: string, readonly expected: number, readonly actual: number) {
    super(`Expected ${expected} model call for ${agentId}; observed ${actual}`);
    this.name = "ModelCallCountError";
  }
}
export interface OverheadHooks {
  /** Fault injection only, in process. The CLI always uses the local timer stub. */
  wrapProvider?: (provider: ModelProvider) => ModelProvider;
}
function countedStub(layers: string[][], params: OverheadParameters, hooks: OverheadHooks) {
  const ids = layers.flat();
  const layerOf = new Map(layers.flatMap((layer, index) => layer.map((id) => [id, index] as const)));
  const counts = new Map<string, number>();
  const answers = new Map<string, string>();
  let calls: OverheadCall[] = [];
  const stub: ModelProvider = {
    id: "orchestration-overhead-stub", supports: ["text"], billing: "free",
    async generate(request) {
      const agentId = request.agent.id;
      const startMs = performance.now();
      const entry: OverheadCall = { agentId, startMs, endMs: startMs, durationMs: 0,
        input: String(request.messages.find((message) => message.role === "user")?.content ?? "") };
      calls.push(entry);
      const count = (counts.get(agentId) ?? 0) + 1;
      counts.set(agentId, count);
      try {
        if (!layerOf.has(agentId) || count !== 1) throw new ModelCallCountError(agentId, layerOf.has(agentId) ? 1 : 0, count);
        await wait(params.delayMs, undefined, request.signal === undefined ? {} : { signal: request.signal });
        return { content: STUB_CONTENT };
      } finally {
        entry.endMs = performance.now();
        entry.durationMs = entry.endMs - entry.startMs;
      }
    }
  };
  const wrapped = hooks.wrapProvider?.(stub) ?? stub;
  // The public flow intentionally has previous-step semantics. This explicit adapter provides the
  // paper's all-earlier-answers semantics at the model boundary, without replacing its scheduler.
  // Rendering is inside wall time but outside the measured sleep, so it counts as overhead.
  const provider: ModelProvider = params.semanticMode === "previous-step" ? wrapped : {
    ...wrapped,
    async generate(request) {
      const prior = layers.slice(0, layerOf.get(request.agent.id) ?? 0).flat();
      const history = JSON.stringify({ task: INPUT, answers: prior.map((agentId) => {
        const content = answers.get(agentId);
        if (content === undefined) throw new Error(`Missing predecessor answer: ${agentId}`);
        return { agentId, content };
      }) });
      const response = await wrapped.generate({ ...request,
        messages: request.messages.map((message) => message.role === "user" ? { ...message, content: history } : message) });
      if (typeof response.content === "string") answers.set(request.agent.id, response.content);
      return response;
    }
  };
  return { provider, get calls() { return calls; }, reset() { calls = []; counts.clear(); answers.clear(); }, ids };
}

/** The paper sorts by start time, partitions by layer width, then sums each layer's fastest call. */
export function measuredBaselineMs(calls: readonly OverheadCall[], widths: readonly number[]): number {
  const sorted = [...calls].sort((a, b) => a.startMs - b.startMs);
  let offset = 0;
  let total = 0;
  for (const width of widths) {
    total += Math.min(...sorted.slice(offset, offset + width).map((call) => call.durationMs));
    offset += width;
  }
  return total;
}
/** Shared by real runs and fake-timing tests. A failed run has evidence, but no timing fields. */
export function evaluateOverheadRun(input: {
  suite: OverheadSuite; layers: string[][]; calls: OverheadCall[]; outputs: OverheadOutput[];
  finalOutput: JsonValue; wallMs: number; delayMs: number; semanticMode?: OverheadSemanticMode; executionError?: string;
}): OverheadRun {
  const { layers, calls, outputs, finalOutput } = input;
  const ids = layers.flat();
  const counts = new Map<string, number>(ids.map((id) => [id, 0]));
  for (const call of calls) counts.set(call.agentId, (counts.get(call.agentId) ?? 0) + 1);
  const errors: string[] = [];
  const countError = calls.length !== ids.length || counts.size !== ids.length || ids.some((id) => counts.get(id) !== 1);
  if (countError) errors.push("Expected exactly N stub calls, every declared agent once");
  for (const call of calls) {
    if (![call.startMs, call.endMs, call.durationMs].every(Number.isFinite) || call.endMs < call.startMs
      || Math.abs(call.durationMs - (call.endMs - call.startMs)) > 1e-6) errors.push(`Invalid call timestamps: ${call.agentId}`);
  }
  for (let index = 1; index < layers.length; index++) {
    const prior = calls.filter((call) => layers[index - 1]!.includes(call.agentId));
    const next = calls.filter((call) => layers[index]!.includes(call.agentId));
    if (prior.length && next.length && Math.min(...next.map((call) => call.startMs)) < Math.max(...prior.map((call) => call.endMs))) {
      errors.push(`Dependency barrier violated before layer ${index}`);
    }
  }
  if (JSON.stringify(outputs) !== JSON.stringify(labelled(ids))) errors.push("Agent outputs differ from declaration order or fixed response");
  const last = layers.at(-1)!;
  const expectedFinal = last.length === 1 ? STUB_CONTENT : labelled(last);
  if (JSON.stringify(finalOutput) !== JSON.stringify(expectedFinal)) errors.push("Final outputs differ from declaration order or fixed response");
  if (input.semanticMode !== undefined) {
    layers.forEach((layer, index) => {
      const prior = layers[index - 1] ?? [];
      const expected = input.semanticMode === "all-history"
        ? JSON.stringify({ task: INPUT, answers: labelled(layers.slice(0, index).flat()) })
        : index === 0 ? INPUT : prior.length === 1 ? STUB_CONTENT : JSON.stringify(labelled(prior));
      for (const call of calls.filter((call) => layer.includes(call.agentId))) {
        if (call.input !== expected) errors.push(`Unexpected ${input.semanticMode} context: ${call.agentId}`);
      }
    });
  }
  if (input.executionError) errors.push(input.executionError);
  const evidence: RunEvidence = { modelCalls: calls.length, callsByAgent: Object.assign(Object.create(null) as Record<string, number>, Object.fromEntries(counts)), calls, outputs, finalOutput,
    correctness: { passed: errors.length === 0, errors } };
  if (errors.length) return { ...evidence, status: "failed", code: countError ? "ORCHESTRATION_MODEL_CALL_COUNT" : "ORCHESTRATION_CORRECTNESS" };
  const baseline = measuredBaselineMs(calls, layers.map((layer) => layer.length));
  const residual = input.wallMs - input.delayMs * layers.length;
  const overheadMs = input.suite === "flat" ? residual : input.wallMs - baseline;
  return { ...evidence, status: "passed", wallMs: input.wallMs, measuredBaselineMs: baseline,
    configuredDelayResidualMs: residual, overheadMs, overheadPerHopMs: overheadMs / layers.length };
}

function threadCount(): number | null {
  if (process.platform !== "linux") return null;
  try {
    const match = /^Threads:\s+(\d+)$/m.exec(readFileSync("/proc/self/status", "utf8"));
    return match ? Number(match[1]) : null;
  } catch { return null; }
}
function memorySampler(intervalMs: number) {
  const baseline = process.memoryUsage();
  const memory: OverheadMemory = {
    labels: MEMORY_LABELS, baselineRssBytes: baseline.rss, peakRssBytes: baseline.rss, rssDeltaBytes: 0,
    baselineHeapUsedBytes: baseline.heapUsed, peakHeapUsedBytes: baseline.heapUsed, heapDeltaBytes: 0,
    peakThreads: null, samples: 0
  };
  const sample = () => {
    const current = process.memoryUsage();
    memory.peakRssBytes = Math.max(memory.peakRssBytes, current.rss);
    memory.peakHeapUsedBytes = Math.max(memory.peakHeapUsedBytes, current.heapUsed);
    memory.rssDeltaBytes = memory.peakRssBytes - baseline.rss;
    memory.heapDeltaBytes = memory.peakHeapUsedBytes - baseline.heapUsed;
    const threads = threadCount();
    if (threads !== null) memory.peakThreads = Math.max(memory.peakThreads ?? 0, threads);
    memory.samples++;
  };
  sample();
  const timer = setInterval(sample, intervalMs);
  let stopped = false;
  return { sample, stop() { if (!stopped) { clearInterval(timer); sample(); stopped = true; } return memory; } };
}
/** Median averages the middle pair; p90 is nearest rank. Negative residuals are not clamped. */
export function summarizeMeasurements(values: readonly number[]): MeasurementSummary {
  if (!values.length || values.some((value) => !Number.isFinite(value))) throw new Error("finite samples required");
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return { median: sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2,
    p90: sorted[Math.ceil(sorted.length * 0.9) - 1]! };
}
/** Construction and flow-string generation happen before this timer. Four changes, not round trips. */
export function measureRearrangement(rearrange: (flow: string) => void, original: string, other: string,
  now: () => number = () => performance.now()): RearrangeMeasurement {
  const samplesMs = [other, original, other, original].map((flow) => {
    const started = now();
    rearrange(flow);
    return now() - started;
  });
  return { samplesMs, summary: summarizeMeasurements(samplesMs) };
}

function buildRunner(shape: OverheadShape, arm: OverheadArm, n: number, params: OverheadParameters, hooks: OverheadHooks) {
  const constructionStart = performance.now();
  const layers = layersFor(shape, n);
  const stub = countedStub(layers, params, hooks);
  let started = performance.now();
  const agents = stub.ids.map((id) => agent({ id, name: id, instructions: INPUT, model: stub.provider.id,
    tools: [], skills: [], memory: false, learning: false, sandbox: "none" }));
  const agentMs = performance.now() - started;
  started = performance.now();
  // No environment-selected trace exporters. Keep the native bounded in-memory trace sink.
  const app = createOmega({ providers: [stub.provider], agents, autoTracing: false });
  const appMs = performance.now() - started;
  started = performance.now();
  const flow = flowString(layers);
  let compiled: OmegaAgentFlow | undefined;
  let workflow: AgentWorkflow | undefined;
  const rebuild = (text: string) => {
    const replacement = rawWorkflow(text.split("->").map((step) => step.split(",").map((id) => id.trim())), true);
    if (validateAgentWorkflow(replacement).some((issue) => issue.severity === "error")) throw new Error("Invalid benchmark graph");
    workflow = replacement;
  };
  if (arm === "agent-flow") compiled = createAgentFlow({ app, flow });
  else if (arm === "raw-engine") rebuild(flow);
  const graphMs = performance.now() - started;
  const graph = compiled?.workflow ?? workflow;
  const construction = { totalMs: performance.now() - constructionStart, agentMs, agentPerAgentMs: agentMs / n, appMs, graphMs };
  return {
    layers, flow, stub, construction, nodes: graph?.nodes.length ?? n, edges: graph?.edges.length ?? 0,
    rearrange: compiled ? (text: string) => compiled!.rearrange(text) : rebuild,
    async run(): Promise<{ outputs: OverheadOutput[]; finalOutput: JsonValue; executionError?: string }> {
      if (arm === "app-promise-all") {
        // allSettled drains siblings on failure and retains declaration order, not completion order.
        const settled = await Promise.allSettled(stub.ids.map((id) => app.run(id, INPUT)));
        const outputs = settled.flatMap((result, index) => result.status === "fulfilled"
          ? [{ agentId: stub.ids[index]!, content: typeof result.value.content === "string" ? result.value.content : "" }] : []);
        return { outputs, finalOutput: outputs,
          ...(settled.some((result) => result.status === "rejected") ? { executionError: "Independent agent run failed" } : {}) };
      }
      const options = { maxSupersteps: 2 * n + 4 }; // include flow input/join/output nodes; no concurrency cap
      const result = compiled ? await compiled.run({ input: INPUT }, options) : await app.runWorkflow(workflow!, INPUT, options);
      const active = compiled?.workflow ?? workflow!;
      const agentByNode = new Map(active.nodes.filter((node) => node.kind === "agent").map((node) => [node.id, String(node.config !== undefined && Object.hasOwn(node.config, "agentId") ? node.config.agentId : undefined)]));
      // Do not sort: correctness checks the order actually returned by the engine.
      const outputs = result.steps.filter((step) => step.kind === "agent").map((step) => ({
        agentId: agentByNode.get(step.nodeId) ?? "unknown",
        content: step.output !== null && typeof step.output === "object" && !Array.isArray(step.output)
          && typeof step.output.content === "string" ? step.output.content : ""
      }));
      return { outputs, finalOutput: result.output as JsonValue,
        ...(result.status !== "succeeded" ? { executionError: `Workflow status: ${result.status}` } : {}) };
    }
  };
}
async function measureRun(runner: ReturnType<typeof buildRunner>, params: OverheadParameters): Promise<OverheadSample> {
  runner.stub.reset();
  const sampler = memorySampler(params.sampleMs);
  let result: Awaited<ReturnType<typeof runner.run>>;
  let wallMs: number;
  try {
    const started = performance.now();
    try { result = await runner.run(); }
    catch (error) { result = { outputs: [], finalOutput: null, executionError: error instanceof Error ? error.message : String(error) }; }
    wallMs = performance.now() - started;
  } finally { sampler.stop(); }
  return { ...evaluateOverheadRun({ suite: params.suite, layers: runner.layers, calls: runner.stub.calls,
    ...result, wallMs, delayMs: params.delayMs, semanticMode: params.semanticMode }), memory: sampler.stop() };
}
async function measureCell(shape: OverheadShape, arm: OverheadArm, n: number, params: OverheadParameters, hooks: OverheadHooks): Promise<OverheadCell> {
  const warmupShape = params.suite === "agentrearrange" ? "diamond" : "fanout";
  const warmup = await measureRun(buildRunner(warmupShape, arm, 4, params, hooks), params);
  const sampler = memorySampler(params.sampleMs);
  let memoryRun: OverheadSample;
  try {
    const memoryRunner = buildRunner(shape, arm, n, params, hooks);
    sampler.sample();
    memoryRun = await measureRun(memoryRunner, params);
  } finally { sampler.stop(); }
  // One separate construction sample, followed by repeated runs on this same app and graph.
  const runner = buildRunner(shape, arm, n, params, hooks);
  const samples: OverheadSample[] = [];
  for (let index = 0; index < params.runs; index++) samples.push(await measureRun(runner, params));
  let rearrange: RearrangeMeasurement | null = null;
  let rearrangeError: string | null = null;
  const rearrangeTarget = params.suite === "flat" ? null : shape === "chain" ? "fanout" : "chain";
  if (rearrangeTarget !== null) {
    try { rearrange = measureRearrangement(runner.rearrange, runner.flow, flowString(layersFor(rearrangeTarget, n))); }
    catch (error) { rearrangeError = error instanceof Error ? error.message : String(error); }
  }
  const passed = samples.filter((sample): sample is OverheadSample & { status: "passed" } => sample.status === "passed");
  const ok = warmup.status === "passed" && memoryRun.status === "passed" && passed.length === params.runs;
  return {
    status: ok ? "passed" : "failed", suite: params.suite, shape, arm, processId: process.pid, agents: n,
    nodes: runner.nodes, edges: runner.edges, flow: runner.flow, layerWidths: runner.layers.map((layer) => layer.length),
    criticalPathLength: runner.layers.length, theoreticalModelMs: params.delayMs * runner.layers.length,
    semanticMode: params.semanticMode,
    semanticImplementation: params.semanticMode === "all-history" ? "provider-history-adapter" : "native-previous-step",
    warmupShape, warmup, memoryRun, memory: sampler.stop(), construction: runner.construction,
    rearrange, rearrangeMethod: arm === "agent-flow" ? "rearrange" : arm === "raw-engine" ? "graph-rebuild" : "not-applicable",
    rearrangeTarget, rearrangeError, samples,
    summary: ok ? Object.fromEntries(METRICS.map((key) => [key, summarizeMeasurements(passed.map((sample) => sample[key]))])) as NonNullable<OverheadCell["summary"]> : null
  };
}

function environment(): OrchestrationOverheadReport["environment"] {
  const processors = cpus();
  let gitHead: string | null = null;
  try {
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" }
    }).trim();
    if (/^[a-f0-9]{40,64}$/.test(head)) gitHead = head;
  } catch { /* Source archives have no git metadata; unknown stays null. */ }
  return { nodeVersion: process.version, platform: process.platform, arch: process.arch,
    cpuModel: processors[0]?.model ?? "unknown", coreCount: processors.length || 1, gitHead };
}
function freshCell(params: OverheadParameters, shape: OverheadShape, arm: OverheadArm, n: number): Promise<OverheadCell> {
  return new Promise((resolveCell, reject) => {
    const child = fork(new URL("../bin/orchestration-overhead.mjs", import.meta.url), ["--internal-cell",
      JSON.stringify({ ...params, freshProcess: false, scales: [n], shapes: [shape], arms: [arm] })],
    { execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let result: OverheadCell | undefined;
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4096); });
    child.on("message", (message) => { result = message as OverheadCell; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0 || result === undefined) reject(new Error(`Cell process failed (${code}): ${stderr}`));
      else resolveCell(result);
    });
  });
}
export async function runOrchestrationBenchmark(options: Partial<OverheadParameters> = {}, hooks: OverheadHooks = {}): Promise<OrchestrationOverheadReport> {
  const params = parameters(options);
  if (params.freshProcess && hooks.wrapProvider) throw new Error("Provider hooks cannot cross process boundaries");
  const report: OrchestrationOverheadReport = {
    schemaVersion: 2, benchmark: "omega-orchestration-overhead", environment: environment(), parameters: params, protocol: PROTOCOL, cells: []
  };
  // Serial cells, including child-process exit: cells never compete with each other.
  for (const n of params.scales) for (const shape of params.shapes) for (const arm of params.arms) {
    report.cells.push(await (params.freshProcess ? freshCell(params, shape, arm, n) : measureCell(shape, arm, n, params, hooks)));
  }
  return report;
}
export function parseOverheadArgs(args: readonly string[]): { out: string; parameters: OverheadParameters } {
  let out: string | undefined;
  let quick = false;
  const options: { -readonly [K in keyof OverheadParameters]?: OverheadParameters[K] } = {};
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]!;
    if (flag === "--quick") { quick = true; continue; }
    if (flag === "--fresh-process") { options.freshProcess = true; continue; }
    if (!["--out", "--suite", "--scales", "--sizes", "--shapes", "--arms", "--runs", "--repeat", "--delay-ms", "--sample-ms", "--semantic-mode"].includes(flag)) throw new Error(`Unknown option: ${flag}`);
    const value = args[++index];
    if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
    if (flag === "--out") out = value;
    else if (flag === "--suite") options.suite = value as OverheadSuite;
    else if (flag === "--scales" || flag === "--sizes") options.scales = value.split(",").map(Number);
    else if (flag === "--shapes") options.shapes = value.split(",") as OverheadShape[];
    else if (flag === "--arms") options.arms = value.split(",") as OverheadArm[];
    else if (flag === "--runs" || flag === "--repeat") options.runs = Number(value);
    else if (flag === "--delay-ms") options.delayMs = Number(value);
    else if (flag === "--sample-ms") options.sampleMs = Number(value);
    else options.semanticMode = value as OverheadSemanticMode;
  }
  if (!out) throw new Error("--out is required");
  if (quick) { options.scales = options.suite === "flat" ? [10, 50] : [8, 32]; options.runs = 3; }
  return { out, parameters: parameters(options) };
}
export async function runOverheadCli(args: readonly string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("omega-orchestration-overhead --out PATH [--suite agentrearrange|flat] [--fresh-process] [--semantic-mode all-history|previous-step] [--scales N,...] [--shapes chain,fanout,diamond,layered] [--arms agent-flow,raw-engine] [--repeat 5 (min 3)] [--delay-ms MS] [--sample-ms 5] [--quick]");
    return;
  }
  const parsed = parseOverheadArgs(args);
  const report = await runOrchestrationBenchmark(parsed.parameters);
  const validation = validateAgainstSchema(report, ORCHESTRATION_OVERHEAD_SCHEMA);
  if (!validation.valid) throw new Error(`Invalid overhead report: ${JSON.stringify(validation.errors)}`);
  const output = resolve(parsed.out);
  await mkdir(dirname(output), { recursive: true });
  await writeOverheadJson(report, createWriteStream(output));
  const lines = ["suite          shape    arm                  N  wall med  overhead med  overhead p90  RSS delta MiB  heapUsed delta MiB"];
  for (const cell of report.cells) {
    const prefix = `${cell.suite.padEnd(14)} ${cell.shape.padEnd(8)} ${cell.arm.padEnd(19)} ${String(cell.agents).padStart(4)}`;
    lines.push(cell.summary === null ? `${prefix}  FAILED (see correctness evidence)`
      : `${prefix} ${cell.summary.wallMs.median.toFixed(2).padStart(9)} ${cell.summary.overheadMs.median.toFixed(2).padStart(13)} `
        + `${cell.summary.overheadMs.p90.toFixed(2).padStart(13)} ${(cell.memory.rssDeltaBytes / 1048576).toFixed(2).padStart(14)} `
        + `${(cell.memory.heapDeltaBytes / 1048576).toFixed(2).padStart(18)}`);
  }
  console.log(`${lines.join("\n")}\nJSON: ${output}`);
  if (report.cells.some((cell) => cell.status === "failed")) throw new Error(`Correctness failed; evidence written to ${output}`);
}

/** The command entry: one non-recursive fresh-process cell (`--internal-cell`, parent IPC) or the public CLI. */
async function main(args: readonly string[]): Promise<void> {
  try {
    if (args[0] === "--internal-cell") {
      if (!process.send) throw new Error("Internal cell mode requires a parent IPC channel");
      const parameters = JSON.parse(args[1] ?? "") as Parameters<typeof runOrchestrationBenchmark>[0] & {
        readonly freshProcess?: unknown; readonly scales?: readonly unknown[]; readonly shapes?: readonly unknown[]; readonly arms?: readonly unknown[];
      };
      if (parameters.freshProcess !== false || parameters.scales?.length !== 1
        || parameters.shapes?.length !== 1 || parameters.arms?.length !== 1) {
        throw new Error("Internal cell mode requires exactly one non-recursive cell");
      }
      const report = await runOrchestrationBenchmark(parameters);
      await new Promise<void>((done, fail) => process.send!(report.cells[0], (error: Error | null) => error ? fail(error) : done()));
    } else {
      await runOverheadCli(args);
    }
  } catch (error) {
    console.error(`Orchestration overhead benchmark failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  } finally {
    if (process.connected) process.disconnect();
  }
}

// Run only as the process entry point (the package bin sets argv[1] to this file; realpath keeps it true through a
// symlinked bin), so importing the module never starts a run.
if (process.argv[1] !== undefined && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) void main(process.argv.slice(2));

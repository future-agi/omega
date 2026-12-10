import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateAgainstSchema } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
// Resolve inside each test so the tests-only commit fails by test name, not during collection.
function benchmark() {
  return vi.importActual<typeof import("./orchestration-overhead.js")>("./orchestration-overhead.js");
}

const shapes = ["chain", "fanout", "diamond", "layered"] as const;
const outputs = (ids: string[]) => ids.map((agentId) => ({ agentId, content: "done" }));
const call = (agentId: string, startMs: number, endMs: number) => ({
  agentId, startMs, endMs, durationMs: endMs - startMs, input: "fixture"
});

describe("orchestration overhead benchmark", () => {
  it("calls the stub exactly once per agent in both arms, warm-up and every measured run", async () => {
    const { runOrchestrationBenchmark } = await benchmark();
    const report = await runOrchestrationBenchmark({ scales: [4, 8], delayMs: 5, runs: 3 });
    expect(report.cells).toHaveLength(16);
    for (const cell of report.cells) {
      expect(cell.status).toBe("passed");
      expect(cell.samples).toHaveLength(3);
      expect(cell.warmup.modelCalls).toBe(4); // fixed four-agent diamond, not the measured shape
      expect(cell.memoryRun.modelCalls).toBe(cell.agents);
      for (const sample of [cell.warmup, cell.memoryRun, ...cell.samples]) {
        expect(sample.status).toBe("passed");
        const n = sample === cell.warmup ? 4 : cell.agents;
        expect(sample.modelCalls).toBe(n);
        expect(Object.keys(sample.callsByAgent)).toHaveLength(n);
        expect(Object.values(sample.callsByAgent)).toEqual(Array(n).fill(1));
        expect(sample.outputs.map((output) => output.agentId))
          .toEqual(Array.from({ length: n }, (_, index) => `a${index}`));
        expect(sample.outputs.every((output) => output.content === "done")).toBe(true);
      }
    }
    expect(new Set(report.cells.map((cell) => cell.shape))).toEqual(new Set(shapes));
    expect(new Set(report.cells.map((cell) => cell.arm))).toEqual(new Set(["agent-flow", "raw-engine"]));
  }, 60_000);

  it("subtracts measured layer minima and reports the configured-delay residual separately", async () => {
    const { evaluateOverheadRun } = await benchmark();
    const layers = [["a0"], ["a1", "a2"], ["a3"]];
    // Deliberately shuffled completion order. Baseline = 6 + min(9, 7) + 8 = 21.
    const calls = [call("a2", 7, 14), call("a0", 0, 6), call("a3", 17, 25), call("a1", 6, 15)];
    const result = evaluateOverheadRun({ suite: "agentrearrange", layers, calls,
      outputs: outputs(layers.flat()), finalOutput: "done", wallMs: 30, delayMs: 5 });
    expect(result).toMatchObject({ status: "passed", measuredBaselineMs: 21,
      overheadMs: 9, configuredDelayResidualMs: 15, overheadPerHopMs: 3 });
  });

  it("builds exact-size DAGs with joins, deterministic edges and no lost remainder agents", async () => {
    const { buildOverheadTopology } = await benchmark();
    for (const n of [4, 8, 20, 32, 128, 512, 1000]) {
      for (const shape of shapes) {
        const topology = buildOverheadTopology(shape, n);
        expect(topology.workflow.nodes).toHaveLength(n);
        expect(topology.layers.flat()).toEqual(Array.from({ length: n }, (_, index) => `a${index}`));
        expect(topology.flow).toBe(topology.layers.map((layer) => layer.join(",")).join(" -> "));
        expect(topology.criticalPathLength).toBe(topology.layers.length);
        const depth = new Map(topology.layers.flatMap((layer, index) => layer.map((id) => [id, index] as const)));
        for (const edge of topology.workflow.edges) expect(depth.get(edge.target)).toBe(depth.get(edge.source)! + 1);
        expect(buildOverheadTopology(shape, n)).toEqual(topology);
      }
    }
  });

  it.each([
    ["chain", 8, [1, 1, 1, 1, 1, 1, 1, 1]],
    ["fanout", 8, [8]],
    ["diamond", 4, [1, 2, 1]],
    ["diamond", 8, [1, 6, 1]],
    ["layered", 20, [8, 8, 4]],
    ["layered", 8, [8]]
  ] as const)("matches paper shape %s N=%i exactly", async (shape, n, widths) => {
    const { buildOverheadTopology } = await benchmark();
    expect(buildOverheadTopology(shape, n).layers.map((layer) => layer.length)).toEqual(widths);
  });

  it("reports a barrier violation as failed without timing fields", async () => {
    const { evaluateOverheadRun } = await benchmark();
    const result = evaluateOverheadRun({ suite: "agentrearrange", layers: [["a0", "a1"], ["a2"]],
      calls: [call("a0", 0, 5), call("a1", 0, 9), call("a2", 6, 11)],
      outputs: outputs(["a0", "a1", "a2"]), finalOutput: "done", wallMs: 20, delayMs: 5 });
    expect(result.status).toBe("failed");
    expect(result.correctness.errors.join(" ")).toContain("barrier");
    expect(result).not.toHaveProperty("overheadMs");
    expect(result).not.toHaveProperty("wallMs");
  });

  it("rejects missing calls, duplicate calls and out-of-order final outputs", async () => {
    const { evaluateOverheadRun } = await benchmark();
    const layers = [["a0", "a1"]];
    const valid = { suite: "flat" as const, layers, calls: [call("a0", 0, 5), call("a1", 0, 5)],
      outputs: outputs(layers.flat()), finalOutput: outputs(layers.flat()), wallMs: 8, delayMs: 5 };
    for (const patch of [
      { calls: valid.calls.slice(1) }, { calls: [...valid.calls, call("a0", 1, 6)] },
      { outputs: outputs(["a1", "a0"]) }, { finalOutput: outputs(["a1", "a0"]) }
    ]) expect(evaluateOverheadRun({ ...valid, ...patch }).status).toBe("failed");
  });

  it("flat suite subtracts the configured delay, not the measured stub duration", async () => {
    const { runOrchestrationBenchmark, evaluateOverheadRun, parseOverheadArgs } = await benchmark();
    const layers = [["a0", "a1"]];
    expect(evaluateOverheadRun({ suite: "flat", layers, calls: [call("a0", 0, 7), call("a1", 0, 8)],
      outputs: outputs(layers.flat()), finalOutput: outputs(layers.flat()), wallMs: 12, delayMs: 5 }))
      .toMatchObject({ status: "passed", overheadMs: 7, measuredBaselineMs: 7, configuredDelayResidualMs: 7 });
    expect(parseOverheadArgs(["--suite", "flat", "--out", "x"]).parameters)
      .toMatchObject({ scales: [10, 50, 100, 250, 500, 1000], delayMs: 200, runs: 5, shapes: ["fanout"], arms: ["app-promise-all"] });
    const report = await runOrchestrationBenchmark({ suite: "flat", scales: [4], delayMs: 5, runs: 3 });
    expect(report.cells).toHaveLength(1);
    const cell = report.cells[0]!;
    expect(cell.status).toBe("passed");
    expect(cell.layerWidths).toEqual([4]);
    expect(cell.summary!.overheadMs.median).toBeCloseTo(cell.summary!.wallMs.median - 5, 8);
  }, 60_000);

  it("times only four individual rearrange calls on an already constructed flow", async () => {
    const { measureRearrangement } = await benchmark();
    let clock = 100;
    const construct = vi.fn(() => { clock += 1000; return { rearrange: vi.fn((_flow: string) => { clock += 2; }) }; });
    const built = construct();
    const result = measureRearrangement(built.rearrange, "a0 -> a1", "a0,a1", () => clock);
    expect(construct).toHaveBeenCalledTimes(1);
    expect(built.rearrange.mock.calls).toHaveLength(4);
    expect(built.rearrange.mock.calls.map((args) => args[0])).toEqual(["a0,a1", "a0 -> a1", "a0,a1", "a0 -> a1"]);
    expect(result).toEqual({ samplesMs: [2, 2, 2, 2], summary: { median: 2, p90: 2 } });
  });

  it.each(["all-history", "previous-step"] as const)("delivers %s context without parallel sibling answers in both arms", async (semanticMode) => {
    const { runOrchestrationBenchmark } = await benchmark();
    const report = await runOrchestrationBenchmark({ scales: [4], shapes: ["chain", "diamond"], delayMs: 5, runs: 3, semanticMode });
    for (const cell of report.cells) {
      expect(cell.status).toBe("passed");
      for (const sample of cell.samples) {
        const last = sample.calls.find((entry) => entry.agentId === "a3")!;
        const input = semanticMode === "all-history" ? JSON.parse(last.input) : last.input;
        if (semanticMode === "all-history") expect(input.answers).toEqual(outputs(["a0", "a1", "a2"]));
        else if (cell.shape === "chain") expect(input).toBe("done");
        else expect(JSON.parse(input)).toEqual(outputs(["a1", "a2"]));
        if (cell.shape === "diamond" && semanticMode === "all-history") {
          for (const id of ["a1", "a2"]) {
            expect(JSON.parse(sample.calls.find((entry) => entry.agentId === id)!.input).answers).toEqual(outputs(["a0"]));
          }
        }
      }
    }
  }, 60_000);

  it("serializes one schema-valid document with semantic mode and separately labelled memory", async () => {
    const { runOrchestrationBenchmark, ORCHESTRATION_OVERHEAD_SCHEMA, summarizeMeasurements } = await benchmark();
    const report = await runOrchestrationBenchmark({ scales: [4], shapes: ["diamond"], delayMs: 5, runs: 3, semanticMode: "all-history" });
    const json = JSON.parse(JSON.stringify(report));
    expect(validateAgainstSchema(json, ORCHESTRATION_OVERHEAD_SCHEMA)).toMatchObject({ valid: true });
    expect(json.schemaVersion).toBe(2);
    expect(json.environment.nodeVersion).toBe(process.version);
    expect(typeof json.environment.cpuModel).toBe("string");
    expect(json.environment.coreCount).toBeGreaterThan(0);
    expect(json.environment.gitHead === null || /^[a-f0-9]{40,64}$/.test(json.environment.gitHead)).toBe(true);
    expect(json.parameters).toMatchObject({ scales: [4], delayMs: 5, runs: 3, warmupRuns: 1, semanticMode: "all-history", freshProcess: false });
    for (const cell of report.cells) {
      expect(cell.semanticMode).toBe("all-history");
      expect(cell.semanticImplementation).toBe("provider-history-adapter");
      for (const memory of [cell.memory, ...cell.samples.map((sample) => sample.memory)]) {
        expect(memory.labels).toEqual({ rssDeltaBytes: "process RSS sampled peak minus baseline (bytes)",
          heapDeltaBytes: "V8 heapUsed sampled peak minus baseline (bytes)" });
        expect(memory.rssDeltaBytes).toBe(memory.peakRssBytes - memory.baselineRssBytes);
        expect(memory.heapDeltaBytes).toBe(memory.peakHeapUsedBytes - memory.baselineHeapUsedBytes);
        expect(memory.samples).toBeGreaterThanOrEqual(2);
      }
      expect(cell.summary!.wallMs).toEqual(summarizeMeasurements(cell.samples.map((sample) => {
        if (sample.status !== "passed") throw new Error("unexpected failed fixture");
        return sample.wallMs;
      })));
      expect(cell.rearrange!.samplesMs).toHaveLength(4);
    }
    delete json.parameters.semanticMode;
    expect(validateAgainstSchema(json, ORCHESTRATION_OVERHEAD_SCHEMA).valid).toBe(false);
  }, 60_000);

  it("--quick fixes scales to 8,32 and K=3 regardless of flag order", async () => {
    const { parseOverheadArgs } = await benchmark();
    for (const args of [["--quick", "--scales", "512,1000", "--runs", "9"], ["--scales", "512,1000", "--repeat", "9", "--quick"]]) {
      expect(parseOverheadArgs([...args, "--out", "result.json"]).parameters)
        .toMatchObject({ scales: [8, 32], runs: 3, delayMs: 10 });
    }
    expect(parseOverheadArgs(["--out", "x"]).parameters)
      .toMatchObject({ suite: "agentrearrange", scales: [8, 32, 128, 512], runs: 5, delayMs: 10, semanticMode: "all-history" });
    expect(parseOverheadArgs(["--out", "x", "--fresh-process", "--semantic-mode", "previous-step"]).parameters)
      .toMatchObject({ freshProcess: true, semanticMode: "previous-step" });
  });

  it("reports duplicate-stub runs as failed with the typed call-count code and no timing summary", async () => {
    const { runOrchestrationBenchmark } = await benchmark();
    const report = await runOrchestrationBenchmark({ scales: [4], shapes: ["fanout"], delayMs: 5, runs: 3 }, {
      wrapProvider(provider) {
        return { ...provider, async generate(request) { await provider.generate(request); return provider.generate(request); } };
      }
    });
    for (const cell of report.cells) {
      expect(cell.status).toBe("failed");
      expect(cell.summary).toBeNull();
      for (const sample of cell.samples) {
        expect(sample).toMatchObject({ status: "failed", code: "ORCHESTRATION_MODEL_CALL_COUNT" });
        expect(sample).not.toHaveProperty("wallMs");
      }
    }
    expect(validateAgainstSchema(report, (await benchmark()).ORCHESTRATION_OVERHEAD_SCHEMA).valid).toBe(true);
  }, 60_000);

  it("uses median and nearest-rank p90 without mutating samples or clamping negative overhead", async () => {
    const { summarizeMeasurements } = await benchmark();
    const samples = [9, -1, 5, 1];
    expect(summarizeMeasurements(samples)).toEqual({ median: 3, p90: 9 });
    expect(samples).toEqual([9, -1, 5, 1]);
  });

  it("rejects malformed arguments and fewer than three repeats before constructing agents", async () => {
    const { parseOverheadArgs } = await benchmark();
    for (const args of [[], ["--out"], ["--out", "x", "--runs", "0"], ["--out", "x", "--repeat", "2"],
      ["--out", "x", "--scales", "3"], ["--out", "x", "--delay-ms", "NaN"],
      ["--out", "x", "--sample-ms", "0"], ["--out", "x", "--unknown"],
      ["--out", "x", "--semantic-mode", "constant"], ["--out", "x", "--suite", "mixed"],
      ["--out", "x", "--suite", "flat", "--shapes", "chain"]]) expect(() => parseOverheadArgs(args)).toThrow();
  });

  it("fresh-process runs each cell in a distinct child Node process", async () => {
    const { runOrchestrationBenchmark } = await benchmark();
    // Cloud proof must build bench first: the child uses the shipped bin/dist, not a test-only loader.
    const report = await runOrchestrationBenchmark({ scales: [4], shapes: ["fanout", "diamond"], arms: ["agent-flow"],
      delayMs: 5, runs: 3, freshProcess: true });
    expect(report.parameters.freshProcess).toBe(true);
    expect(report.cells).toHaveLength(2);
    expect(new Set(report.cells.map((cell) => cell.processId)).size).toBe(2);
    for (const cell of report.cells) {
      expect(cell.processId).not.toBe(process.pid);
      expect(cell.status).toBe("passed");
      expect(cell.samples).toHaveLength(3);
    }
  }, 60_000);

  it("writes --out JSON and prints a compact table without a real model or network", async () => {
    const { runOverheadCli, ORCHESTRATION_OVERHEAD_SCHEMA } = await benchmark();
    const directory = await mkdtemp(join(tmpdir(), "omega-overhead-"));
    const output = join(directory, "nested", "report.json");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network is forbidden"));
    try {
      await runOverheadCli(["--out", output, "--scales", "4", "--repeat", "3", "--delay-ms", "5"]);
      const report = JSON.parse(await readFile(output, "utf8"));
      expect(validateAgainstSchema(report, ORCHESTRATION_OVERHEAD_SCHEMA).valid).toBe(true);
      expect(report.cells).toHaveLength(8);
      expect(log.mock.calls.flat().join("\n")).toContain("overhead p90");
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore(); log.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  }, 60_000);
});

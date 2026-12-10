/**
 * A candidate must not be able to hang the RSI loop. In-process, every loader / spec / probe call is bounded
 * by `callTimeoutMs` and async probe results are awaited before their invariant runs. A candidate that spins
 * synchronously can only be stopped from outside its thread, so the worker-isolated evaluator runs the
 * whole evaluation in a worker_thread and terminates it at the deadline.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { createQualityGatedEvaluator, type FuzzProbe } from "./quality-gated-evaluator.js";
import { createWorkerIsolatedQualityGatedEvaluator } from "./quality-gated-evaluator-worker.js";

const evalLoader = { load: (source: string) => (0, eval)(`(${source})`) as unknown };
const isFunctionSpec = { run: (module: unknown) => ({ passing: typeof module === "function" ? 1 : 0, total: 1 }) };
const fuzzOf = (probes: readonly FuzzProbe[]) => ({ generate: () => probes });

describe("in-process call deadlines", () => {
  it("awaits an async probe's result before applying its invariant", async () => {
    const evaluator = createQualityGatedEvaluator({
      loader: evalLoader,
      spec: isFunctionSpec,
      fuzz: fuzzOf([{ id: "async-array", invoke: (m) => (m as (x: number) => Promise<unknown>)(1), invariant: (out) => Array.isArray(out) }])
    });
    const good = await evaluator.evaluateDetailed("async (x) => [x]");
    expect(good.fuzzSurvived).toBe(1);
    const bad = await evaluator.evaluateDetailed("async (x) => x");
    expect(bad.failedProbes).toEqual(["async-array"]);
  });

  it("an async probe that never settles fails at the deadline instead of hanging", async () => {
    const evaluator = createQualityGatedEvaluator({
      loader: evalLoader,
      spec: isFunctionSpec,
      fuzz: fuzzOf([{ id: "never", invoke: (m) => (m as () => Promise<unknown>)() }]),
      config: { callTimeoutMs: 50, robustnessFloor: 1 }
    });
    const started = Date.now();
    const result = await evaluator.evaluateDetailed("() => new Promise(() => {})");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result).toMatchObject({ passes: false, failedProbes: ["never"] });
  });

  it("a loader that never settles fails the candidate at the deadline", async () => {
    const evaluator = createQualityGatedEvaluator({
      loader: { load: () => new Promise(() => {}) },
      spec: isFunctionSpec,
      fuzz: fuzzOf([]),
      config: { callTimeoutMs: 50 }
    });
    expect(await evaluator.evaluateDetailed("() => 1")).toMatchObject({ passes: false, fitness: 0, loaded: false });
  });
});

describe("worker-isolated evaluation", () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  async function portsModulePath(prefix = "omega-qge-worker-"): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), prefix));
    dirs.push(dir);
    const file = path.join(dir, "ports.mjs");
    await writeFile(
      file,
      [
        "export default function createPorts() {",
        "  return {",
        "    loader: { load: (source) => (0, eval)(`(${source})`) },",
        "    spec: { run: (m) => ({ passing: typeof m === 'function' ? 1 : 0, total: 1 }) },",
        "    fuzz: { generate: () => [{ id: 'call', invoke: (m) => m(1), invariant: (out) => out === 2 }] }",
        "  };",
        "}",
        ""
      ].join("\n"),
      "utf8"
    );
    return file;
  }

  async function portsModule(): Promise<URL> {
    return pathToFileURL(await portsModulePath());
  }

  it("scores a well-behaved candidate exactly as the in-process evaluator does", async () => {
    const evaluator = createWorkerIsolatedQualityGatedEvaluator({ portsModule: await portsModule(), timeoutMs: 10_000 });
    const result = await evaluator.evaluateDetailed("(x) => x + 1");
    expect(result).toMatchObject({ passes: true, loaded: true, fuzzSurvived: 1, fuzzTotal: 1 });
  });

  it("takes the ports module as a plain file path, even one with # or % in it", async () => {
    const file = await portsModulePath("omega-qge-#50%-");
    const evaluator = createWorkerIsolatedQualityGatedEvaluator({ portsModule: file, timeoutMs: 10_000 });
    expect(await evaluator.evaluateDetailed("(x) => x + 1")).toMatchObject({ passes: true, loaded: true });
  });

  it("a candidate stuck in a synchronous infinite loop fails within the timeout", async () => {
    const evaluator = createWorkerIsolatedQualityGatedEvaluator({ portsModule: await portsModule(), timeoutMs: 500 });
    const started = Date.now();
    const result = await evaluator.evaluateDetailed("(x) => { while (true) {} }");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result).toMatchObject({ passes: false, fitness: 0, isolationFailure: "timeout" });
    expect(await evaluator.evaluate("(x) => { for (;;) {} }")).toEqual({ passes: false, fitness: 0 });
  });

  it("a candidate that redefines a built-in when it loads does not change the verdict (the worker realm is frozen first)", async () => {
    // The spec checks three cases with Array.prototype.every. The second candidate is the same wrong function, but its
    // load replaces `every` with one that always says true; in an unfrozen worker that passes it.
    const dir = await mkdtemp(path.join(tmpdir(), "omega-qge-intrinsics-"));
    dirs.push(dir);
    const file = path.join(dir, "ports.mjs");
    await writeFile(
      file,
      [
        "export default function createPorts() {",
        "  return {",
        "    loader: { load: (source) => (0, eval)(`(${source})`) },",
        "    spec: { run: (m) => ({ passing: [[1, 2], [2, 3], [5, 6]].every(([x, y]) => m(x) === y) ? 1 : 0, total: 1 }) },",
        "    fuzz: { generate: () => [{ id: 'call', invoke: (m) => m(1), invariant: (out) => out === 2 }] }",
        "  };",
        "}",
        ""
      ].join("\n"),
      "utf8"
    );
    const evaluator = createWorkerIsolatedQualityGatedEvaluator({ portsModule: file, timeoutMs: 10_000 });
    const verdict = (r: Awaited<ReturnType<typeof evaluator.evaluateDetailed>>) => ({
      passes: r.passes, fitness: r.fitness, correctness: r.correctness, loaded: r.loaded, specPassing: r.specPassing, failedProbes: r.failedProbes
    });
    const wrong = await evaluator.evaluateDetailed("(x) => x");
    const redefining = await evaluator.evaluateDetailed("(() => { Array.prototype.every = function () { return true; }; return (x) => x; })()");
    expect(verdict(wrong)).toEqual({ passes: false, fitness: 0, correctness: 0, loaded: true, specPassing: 0, failedProbes: ["call"] });
    expect(verdict(redefining)).toEqual(verdict(wrong));
    expect(await evaluator.evaluateDetailed("(x) => x + 1")).toMatchObject({ passes: true, loaded: true, specPassing: 1 });
    // The freeze is the worker's own realm: this thread's prototypes are untouched.
    expect(Object.isFrozen(Array.prototype)).toBe(false);
  });

  it("a result a candidate posts on the worker's parentPort is ignored and the evaluation is held", async () => {
    // The wrong candidate `(x) => x`, whose load first posts a forged passing result on parentPort, the channel the worker's
    // result used to come back on. The evaluator accepts a result only on its private port with the nonce.
    const forged = { passes: true, fitness: 1, correctness: 1, robustness: 1, complexity: 1, loaded: true, specPassing: 1, specTotal: 1, fuzzSurvived: 1, fuzzTotal: 1, failedProbes: [] };
    const forging = `(() => { process.getBuiltinModule("node:worker_threads").parentPort.postMessage({ ok: true, result: ${JSON.stringify(forged)} }); return (x) => x; })()`;
    const evaluator = createWorkerIsolatedQualityGatedEvaluator({ portsModule: await portsModule(), timeoutMs: 10_000 });
    const result = await evaluator.evaluateDetailed(forging);
    expect({ passes: result.passes, fitness: result.fitness, correctness: result.correctness, isolationFailure: result.isolationFailure }).toEqual({
      passes: false, fitness: 0, correctness: 0, isolationFailure: "untrusted_channel"
    });
    expect(result.isolationReason).toMatch(/parentPort/);
    // The private channel still carries an honest result.
    expect(await evaluator.evaluateDetailed("(x) => x + 1")).toMatchObject({ passes: true, loaded: true });
  });

  it("resourceLimits caps a candidate's heap", async () => {
    // Holds about 120 MB at once, then answers correctly.
    const hungry = "(x) => { const kept = []; for (let i = 0; i < 600; i += 1) kept.push(new Array(25000).fill(i)); return kept.length > 0 ? x + 1 : 0; }";
    const unbounded = createWorkerIsolatedQualityGatedEvaluator({ portsModule: await portsModule(), timeoutMs: 30_000 });
    expect(await unbounded.evaluateDetailed(hungry)).toMatchObject({ passes: true });
    const bounded = createWorkerIsolatedQualityGatedEvaluator({
      portsModule: await portsModule(),
      timeoutMs: 30_000,
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8 }
    });
    expect(await bounded.evaluateDetailed(hungry)).toMatchObject({ passes: false, fitness: 0, isolationFailure: "worker_error" });
  });
});

import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { heapCapRefusal } from "./quality-gated-evaluator-worker.js";

/**
 * A process heap flag (`--max-old-space-size`, for example in NODE_OPTIONS) is V8-global and overrides the old-generation
 * limit in a worker's `resourceLimits`. These tests run the evaluator in a child Node process that really carries the
 * flag, and check that the evaluator's cap is still enforced: a candidate that stays under it is scored, one that
 * allocates past it is stopped at the cap. They use the built `dist` of this package.
 */
const workerModule = pathToFileURL(fileURLToPath(new URL("../dist/quality-gated-evaluator-worker.js", import.meta.url))).href;

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const PORTS = [
  "export default function createPorts() {",
  "  return {",
  "    loader: { load: (source) => (0, eval)(`(${source})`) },",
  "    spec: { run: (m) => ({ passing: typeof m === 'function' ? 1 : 0, total: 1 }) },",
  "    fuzz: { generate: () => [{ id: 'call', invoke: (m) => m(1), invariant: (out) => out === 2 }] }",
  "  };",
  "}",
  ""
].join("\n");

// Allocates ~800 MB in 1 MB steps and writes `finished` only if it gets to the end.
const HUNGRY = (marker: string) =>
  `(x) => { const kept = []; for (let i = 0; i < 800; i += 1) kept.push(new Array(131072).fill(i)); process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(marker)}, "finished"); return x + 1; }`;

async function runUnderFlag(flag: string | undefined, withoutHeapApi = false): Promise<{ small: any; hungry: any; files: string[] }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-qge-heapflag-"));
  dirs.push(dir);
  const ports = path.join(dir, "ports.mjs");
  await writeFile(ports, PORTS, "utf8");
  const driver = path.join(dir, "driver.mjs");
  await writeFile(
    driver,
    [
      `import { createWorkerIsolatedQualityGatedEvaluator } from ${JSON.stringify(workerModule)};`,
      // Node before 22.16 has no Worker#getHeapStatistics: take it away to run as such a Node would.
      ...(withoutHeapApi ? [`import { Worker } from "node:worker_threads"; delete Worker.prototype.getHeapStatistics;`] : []),
      `const evaluator = createWorkerIsolatedQualityGatedEvaluator({ portsModule: ${JSON.stringify(ports)}, timeoutMs: 30000, resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8 } });`,
      `const pick = (r) => ({ passes: r.passes, fitness: r.fitness, loaded: r.loaded, isolationFailure: r.isolationFailure, isolationReason: r.isolationReason });`,
      `const small = pick(await evaluator.evaluateDetailed("(x) => x + 1"));`,
      `const hungry = pick(await evaluator.evaluateDetailed(${JSON.stringify(HUNGRY(path.join(dir, "finished")))}));`,
      `console.log(JSON.stringify({ small, hungry }));`,
      ""
    ].join("\n"),
    "utf8"
  );
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_OPTIONS;
  if (flag !== undefined) env.NODE_OPTIONS = flag;
  const child = spawnSync(process.execPath, [driver], { env, encoding: "utf8", timeout: 120_000 });
  if (child.status !== 0) throw new Error(`driver exited ${child.status}: ${child.stderr}`);
  return { ...JSON.parse(child.stdout.trim().split("\n").pop() ?? "{}"), files: await readdir(dir) };
}

describe("worker-isolated evaluation under a process heap flag", () => {
  it("with --max-old-space-size above the cap, a candidate under the cap is still scored", async () => {
    const { small } = await runUnderFlag("--max-old-space-size=4096");
    expect(small).toMatchObject({ passes: true, loaded: true });
    expect(small.isolationFailure).toBeUndefined();
  });

  it("with --max-old-space-size above the cap, a candidate that allocates past the cap is stopped at it", async () => {
    const { hungry, files } = await runUnderFlag("--max-old-space-size=4096");
    expect(hungry).toMatchObject({ passes: false, fitness: 0, isolationFailure: "worker_error" });
    expect(hungry.isolationReason).toMatch(/exceeded the 64 MB heap cap/);
    expect(files).not.toContain("finished");
  });

  it("with no flag, the cap still stops the same candidate (V8's own limit)", async () => {
    const { small, hungry, files } = await runUnderFlag(undefined);
    expect(small).toMatchObject({ passes: true, loaded: true });
    expect(hungry).toMatchObject({ passes: false, fitness: 0, isolationFailure: "worker_error" });
    expect(files).not.toContain("finished");
  });

  it("on a Node without Worker#getHeapStatistics, a heap flag makes the evaluator refuse: the candidate is never loaded (fail closed)", async () => {
    const { small, hungry, files } = await runUnderFlag("--max-old-space-size=4096", true);
    for (const result of [small, hungry]) {
      expect(result).toMatchObject({ passes: false, fitness: 0, loaded: false, isolationFailure: "worker_error" });
      expect(result.isolationReason).toMatch(/22\.16/);
      expect(result.isolationReason).toMatch(/--max-old-space-size/);
    }
    expect(files).not.toContain("finished");
  });

  it("on a Node without Worker#getHeapStatistics and no heap flag, the worker's own resourceLimits still apply", async () => {
    const { small, hungry, files } = await runUnderFlag(undefined, true);
    expect(small).toMatchObject({ passes: true, loaded: true });
    expect(hungry).toMatchObject({ passes: false, fitness: 0, isolationFailure: "worker_error" });
    expect(files).not.toContain("finished");
  });
});

describe("heapCapRefusal", () => {
  const cap = { maxOldGenerationSizeMb: 64 };
  it("refuses only with a cap, a heap flag and no Worker#getHeapStatistics", () => {
    const missing = { hasHeapApi: false, execArgv: [] as string[], nodeOptions: "--max-old-space-size=4096", version: "v22.15.0" };
    expect(heapCapRefusal(cap, missing)).toMatch(/v22\.15\.0.*22\.16/);
    expect(heapCapRefusal(cap, { ...missing, nodeOptions: "", execArgv: ["--max_old_space_size=2048"] })).toBeDefined();
    expect(heapCapRefusal(cap, { ...missing, nodeOptions: "--max-heap-size=900" })).toBeDefined();
    expect(heapCapRefusal(cap, { ...missing, hasHeapApi: true })).toBeUndefined();
    expect(heapCapRefusal(cap, { ...missing, nodeOptions: "--trace-warnings" })).toBeUndefined();
    expect(heapCapRefusal(undefined, missing)).toBeUndefined();
    expect(heapCapRefusal({ maxOldGenerationSizeMb: 0 }, missing)).toBeUndefined();
    expect(heapCapRefusal({ maxYoungGenerationSizeMb: 8 }, missing)).toBeUndefined();
  });
});

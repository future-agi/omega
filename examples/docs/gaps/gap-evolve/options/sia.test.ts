// Options of the SIA manifest, inspection, import and gate: keyless and model-free; the printed lines
// pin each option's effect on the committed task and run fixtures.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "./sia.ts";

export const EXPECTED = [
  "defaults:    sia --task gpqa --max_gen 5 --run_id 1 --backend claude",
  "all options: /opt/sia/bin/sia --task lawbench --max_gen 3 --run_id nightly --backend openhands " +
    "--meta_model claude-sonnet-4-6 --task_model gpt-4o-mini --seed 3",
  "  cwd sia-work, env ANTHROPIC_API_KEY, source https://github.com/your-org/sia@abc1234",
  "refused: SIA reference manifest requires exactly one of task or taskDir.",
  "refused: maxGenerations must be a positive integer.",
  "inspect triage-qa: ready true, findings none",
  "inspect triage-v2: ready true, findings missing optional shared sample_agent_execution.json",
  "inspect invoice-task: ready false, findings missing required file taskMd; " +
    "missing required file referenceTargetAgent; missing required file sampleTaskDescriptions; " +
    "missing optional evaluate.py; missing optional shared sample_agent_execution.json; " +
    "data/public has no files; data/private is missing",
  "import {}: accuracy higher-is-better, best 0.8 at gen 1",
  "import {\"primaryMetric\":\"errors\"}: errors lower-is-better, best 1 at gen 1",
  "import {\"primaryMetric\":\"errors\",\"metricDirection\":\"higher-is-better\"}: " +
    "errors higher-is-better, best 3 at gen 0",
  "defaults                   pass",
  "minEvaluatedGenerations 4  fail: evaluated generations 3 is below required 4",
  "maxPrimaryMetric 0.7       fail: best accuracy 0.8000 exceeds allowed 0.7000",
  "primaryMetric errors       fail: primary metric accuracy does not match required errors",
  "requireImprovement         pass",
  "metricDirection higher     fail: improvement delta -1.0000 does not improve in " +
    "higher-is-better direction",
  "eval result: sia-reference-7, \"Triage SIA gate\", score 0.8"
];

test("each manifest, inspection, import and gate option changes what the printed line says", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});

test("the gate refuses a non-positive generation count and a non-finite metric bound", async () => {
  const { createSiaReferenceGateResult, importSiaReferenceRunEvidence } = await import("@omega/bench");
  const runDir = fileURLToPath(new URL("../fixtures/sia/run_7/", import.meta.url));
  const evidence = await importSiaReferenceRunEvidence({ runDir });
  assert.throws(() => createSiaReferenceGateResult(evidence, { minGenerations: 0 }),
    /minGenerations must be a positive integer/);
  assert.throws(() => createSiaReferenceGateResult(evidence, { minPrimaryMetric: Number.NaN }),
    /minPrimaryMetric must be finite/);
  await assert.rejects(importSiaReferenceRunEvidence({ runDir: `${runDir}missing` }),
    /Unable to read SIA run directory/);
});

test("with none of the known metric names, the import tracks the first key alphabetically", async () => {
  const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { importSiaReferenceRunEvidence } = await import("@omega/bench");
  const runDir = join(await mkdtemp(join(tmpdir(), "sia-")), "run_1");
  await mkdir(join(runDir, "gen_0"), { recursive: true });
  await writeFile(join(runDir, "gen_0", "results.json"), JSON.stringify({ zeta: 1, beta: 2, note: "x" }));
  const { summary } = await importSiaReferenceRunEvidence({ runDir });
  assert.equal(summary.primaryMetric, "beta");
  assert.equal(summary.metricDirection, "higher-is-better");
  assert.equal(summary.statusCounts.evaluated, 1);
});

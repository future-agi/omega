import assert from "node:assert/strict";
import { after, test } from "node:test";

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";
import {
  DIVERSE_AGENTIC_FAMILIES,
  buildDiverseAgenticTasks,
  summarizeDiverseAgenticTasks,
} from "./diverse-agentic-corpus.mjs";

const fixtureRoot = mkdtempSync(join(tmpdir(), "omega-diverse-agentic-"));
after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

const appworldRoot = join(fixtureRoot, "appworld");
const appworldTaskId = "abcdef0_1";
mkdirSync(join(appworldRoot, "data", "datasets"), { recursive: true });
mkdirSync(join(appworldRoot, "data", "tasks", appworldTaskId), { recursive: true });
writeFileSync(join(appworldRoot, "data", "datasets", "dev.txt"), `${appworldTaskId}\n`);
writeFileSync(join(appworldRoot, "data", "tasks", appworldTaskId, "specs.json"), JSON.stringify({
  instruction: "Create a calendar entry for the synthetic fixture.",
  supervisor: { first_name: "Test", last_name: "Supervisor" },
}));

const spider2Root = join(fixtureRoot, "spider2-lite");
mkdirSync(join(spider2Root, "evaluation_suite", "gold"), { recursive: true });
mkdirSync(join(spider2Root, "resource", "databases", "spider2-localdb"), { recursive: true });
writeFileSync(join(spider2Root, "spider2-lite.jsonl"), [
  JSON.stringify({ instance_id: "local001", db: "demo", question: "Count the rows." }),
  JSON.stringify({ instance_id: "bq001", db: "analytics", question: "Count the events." }),
].join("\n") + "\n");
writeFileSync(join(spider2Root, "evaluation_suite", "gold", "spider2lite_eval.jsonl"), [
  JSON.stringify({ instance_id: "local001", condition_cols: null, ignore_order: false }),
  JSON.stringify({ instance_id: "bq001", condition_cols: null, ignore_order: false }),
].join("\n") + "\n");
writeFileSync(join(spider2Root, "resource", "databases", "spider2-localdb", "demo.sqlite"), "fixture");

const assistantbenchDir = join(fixtureRoot, "assistantbench");
mkdirSync(assistantbenchDir, { recursive: true });
writeFileSync(join(assistantbenchDir, "validation-rows.json"), JSON.stringify([{
  id: "fixture-question-1",
  task: "What is two plus two?",
  answer: "4",
  set: "validation",
}]));

const records = await buildDiverseAgenticTasks({ appworldRoot, spider2Root, assistantbenchDir });

function assistantBenchRawQuestions() {
  const rowsPath = resolve(homedir(), ".cache", "omega", "tui-real-simulation", "assistantbench", "validation-rows.json");
  if (!existsSync(rowsPath)) return new Map();
  const rows = JSON.parse(readFileSync(rowsPath, "utf8"));
  return new Map(rows.map((r) => [String(r.id).slice(0, 16), String(r.task ?? "")]));
}

test("builds a non-empty corpus across the three sub-benches", () => {
  assert.ok(records.length > 0);
  const families = new Set(records.map((r) => r.family));
  for (const family of DIVERSE_AGENTIC_FAMILIES) assert.ok(families.has(family), `missing family ${family}`);
});

test("every record has the required normalized shape", () => {
  for (const r of records) {
    assert.ok(DIVERSE_AGENTIC_FAMILIES.includes(r.family), `unexpected family ${r.family}`);
    assert.equal(r.id.startsWith(`${familyPrefix(r.family)}-`), true, `id must be <subbench>-<id>: ${r.id}`);
    assert.ok(Array.isArray(r.turns) && r.turns.length === 1 && r.turns[0].length > 0);
    assert.equal(r.sourcePrompt, r.turns[0]);
    assert.ok(r.evaluator && typeof r.evaluator.kind === "string");
    assert.ok(r.oracle && typeof r.oracle === "object");
    assert.equal(typeof r.classification.runnable, "boolean");
    if (r.classification.runnable === false) assert.ok(r.classification.reason, `runnable:false needs a reason: ${r.id}`);
  }
});

function familyPrefix(family) {
  return family; // families are named for their prefix (appworld/spider2/assistantbench)
}

test("ids are unique and material fingerprints are all distinct", () => {
  const ids = new Set(records.map((r) => r.id));
  assert.equal(ids.size, records.length);
  const fps = new Set(records.map((r) => materialTaskFingerprint(r)));
  assert.equal(fps.size, records.length, "material collisions would manufacture false diversity");
});

test("the builder never injects gold into model-visible turn text", () => {
  // The prompt is a verbatim wrapper of the source question. If a gold answer
  // appears in the prompt, it must originate from the source question itself
  // (a dataset property), never from anything the builder adds from oracle.
  const rawById = assistantBenchRawQuestions();
  for (const r of records) {
    if (r.family !== "assistantbench") continue;
    const gold = r.oracle.goldAnswer;
    assert.ok(typeof gold === "string" && gold.length > 0);
    if (!r.turns[0].includes(gold)) continue;
    const rawQuestion = rawById.get(r.id.replace(/^assistantbench-/, ""));
    assert.ok(rawQuestion !== undefined, `expected raw question for ${r.id}`);
    assert.equal(rawQuestion.includes(gold), true, `gold in prompt for ${r.id} is not dataset-origin`);
  }
});

test("feasibility classification is honest per sub-bench", () => {
  const summary = summarizeDiverseAgenticTasks(records);
  // AppWorld: deterministic grader present but no agent-drive interface -> none runnable.
  if (summary.appworld) assert.equal(summary.appworld.runnable, 0);
  // AssistantBench: deterministic offline scorer -> all runnable.
  if (summary.assistantbench) assert.equal(summary.assistantbench.runnable, summary.assistantbench.total);
  // Spider2: only local-sqlite instances runnable, and strictly fewer than total (bq/sf excluded).
  if (summary.spider2) {
    assert.ok(summary.spider2.runnable > 0);
    assert.ok(summary.spider2.runnable < summary.spider2.total);
    for (const r of records.filter((x) => x.family === "spider2" && x.classification.runnable)) {
      assert.equal(r.evaluator.engine, "local-sqlite");
    }
  }
});

test("spider2 records carry execution config in the operator-side oracle only", () => {
  for (const r of records.filter((x) => x.family === "spider2")) {
    assert.equal(typeof r.oracle.instanceId, "string");
    assert.equal(typeof r.oracle.db, "string");
    assert.ok(r.oracle.conditionCols === null || Array.isArray(r.oracle.conditionCols));
    assert.equal(typeof r.oracle.ignoreOrder, "boolean");
  }
});

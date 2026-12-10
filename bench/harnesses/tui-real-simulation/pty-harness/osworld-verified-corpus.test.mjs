import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";

import {
  OSWORLD_VERIFIED_BLOCKED_REASON,
  OSWORLD_VERIFIED_FAMILY,
  OSWORLD_VERIFIED_ORACLE_KIND,
  OSWORLD_VERIFIED_RECORDS,
  buildOsworldTasks,
  defaultOsworldVerifiedLockPath,
  osworldVerifiedTask,
  validateOsworldVerifiedLock,
} from "./osworld-verified-corpus.mjs";

const SOURCE = {
  dataset: "xlang-ai/OSWorld (OSWorld-Verified)",
  repository: "https://github.com/xlang-ai/OSWorld.git",
  commit: "7a17d3abc86d524420ea4ec96752f84d245fea74",
};

function officialTaskFixture(overrides = {}) {
  return {
    id: "11111111-2222-3333-4444-555555555555",
    snapshot: "chrome",
    instruction: "Enable the Do Not Track feature in the browser settings.",
    config: [{ type: "launch", parameters: { command: ["google-chrome"] } }],
    related_apps: ["chrome"],
    evaluator: {
      func: "exact_match",
      result: { type: "enable_do_not_track" },
      expected: { type: "rule", rules: { expected: "secret-reference-value-1234" } },
    },
    ...overrides,
  };
}

function entryFor(raw) {
  return { domain: "chrome", taskId: raw.id, raw };
}

test("osworldVerifiedTask normalizes an official task into a blocked record", () => {
  const raw = officialTaskFixture();
  const record = osworldVerifiedTask(entryFor(raw), SOURCE);
  assert.equal(record.id, `osworld-verified-${raw.id}`);
  assert.equal(record.family, OSWORLD_VERIFIED_FAMILY);
  assert.equal(record.category, "gui-desktop");
  assert.equal(record.runnable, false);
  assert.equal(record.runnableReason, OSWORLD_VERIFIED_BLOCKED_REASON);
  assert.equal(record.turns.length, 1);
  assert.ok(record.turns[0].endsWith(raw.instruction), "turn must end with the exact official instruction");
  assert.equal(record.sourcePrompt, raw.instruction);
  assert.deepEqual(record.osworld.evaluator, raw.evaluator);
  assert.equal(record.osworld.infeasible, false);
  assert.equal(record.oracle.kind, OSWORLD_VERIFIED_ORACLE_KIND);
  assert.equal(record.oracle.operatorSide, true);
  assert.equal(record.oracle.redacted, true);
  assert.equal(record.oracle.grader, "evaluateOsworldStateCheck");
  assert.deepEqual(record.oracle.referenceFields, ["osworld.evaluator"]);
  assert.equal(record.source.revision, SOURCE.commit);
});

test("reference values never leak into model-visible turn text", () => {
  const raw = officialTaskFixture();
  const record = osworldVerifiedTask(entryFor(raw), SOURCE);
  const visible = JSON.stringify({ turns: record.turns, sourcePrompt: record.sourcePrompt });
  assert.ok(!visible.includes("secret-reference-value-1234"));
  assert.ok(!visible.includes("enable_do_not_track"));
  assert.ok(!visible.includes("exact_match"));
});

test("publicMaterialSha256 excludes the evaluator, officialTaskSha256 includes it", () => {
  const rawA = officialTaskFixture();
  const rawB = officialTaskFixture({
    evaluator: { func: "exact_match", result: { type: "enable_do_not_track" }, expected: { type: "rule", rules: { expected: "different" } } },
  });
  const recordA = osworldVerifiedTask(entryFor(rawA), SOURCE);
  const recordB = osworldVerifiedTask(entryFor(rawB), SOURCE);
  assert.equal(recordA.publicMaterialSha256, recordB.publicMaterialSha256);
  assert.notEqual(recordA.osworld.officialTaskSha256, recordB.osworld.officialTaskSha256);
});

test("infeasible tasks are flagged operator-side without leaking into the turn", () => {
  const raw = officialTaskFixture({ evaluator: { func: "infeasible" } });
  const record = osworldVerifiedTask(entryFor(raw), SOURCE);
  assert.equal(record.osworld.infeasible, true);
  assert.ok(!record.turns[0].toLowerCase().includes("infeasible"));
});

test("lock validation rejects tampered locks", () => {
  const lock = JSON.parse(readFileSync(defaultOsworldVerifiedLockPath(), "utf8"));
  assert.ok(validateOsworldVerifiedLock(lock));
  const badRecords = JSON.parse(JSON.stringify(lock));
  badRecords.source.taskSet.records = 368;
  assert.throws(() => validateOsworldVerifiedLock(badRecords), /exactly 369/u);
  const badSha = JSON.parse(JSON.stringify(lock));
  badSha.source.taskFiles.manifestSha256 = "nope";
  assert.throws(() => validateOsworldVerifiedLock(badSha), /manifestSha256/u);
  const badFamily = JSON.parse(JSON.stringify(lock));
  badFamily.source.family = "osworld";
  assert.throws(() => validateOsworldVerifiedLock(badFamily), /family/u);
});

test("buildOsworldTasks fails loud when the pinned checkout is absent", async () => {
  const emptyRoot = mkdtempSync(resolve(tmpdir(), "osworld-missing-"));
  await assert.rejects(
    buildOsworldTasks({ checkoutRoot: emptyRoot }),
    /task set not found/u,
  );
});

test("buildOsworldTasks fails loud when test_all.json drifts from the lock", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "osworld-drift-"));
  mkdirSync(resolve(root, "evaluation_examples"), { recursive: true });
  writeFileSync(resolve(root, "evaluation_examples", "test_all.json"), JSON.stringify({ chrome: [] }));
  await assert.rejects(
    buildOsworldTasks({ checkoutRoot: root }),
    /drifted from the lock/u,
  );
});

test("buildOsworldTasks produces all 369 pinned records, every one blocked honestly", async (t) => {
  let records;
  try {
    records = await buildOsworldTasks();
  } catch (error) {
    // The pinned checkout is a documented prerequisite; skip (never fake) when absent.
    t.skip(`pinned OSWorld checkout unavailable: ${error.message}`);
    return;
  }
  assert.equal(records.length, OSWORLD_VERIFIED_RECORDS);
  const ids = new Set(records.map((task) => task.id));
  assert.equal(ids.size, OSWORLD_VERIFIED_RECORDS);
  const fingerprints = new Set(records.map((task) => task.publicMaterialSha256));
  assert.equal(fingerprints.size, OSWORLD_VERIFIED_RECORDS, "public material fingerprints must be unique");
  for (const task of records) {
    assert.equal(task.family, OSWORLD_VERIFIED_FAMILY);
    assert.equal(task.runnable, false);
    assert.equal(task.runnableReason, OSWORLD_VERIFIED_BLOCKED_REASON);
    assert.ok(task.id.startsWith("osworld-verified-"));
    assert.ok(task.osworld.evaluator !== undefined);
    assert.equal(task.oracle.operatorSide, true);
    assert.equal(task.oracle.redacted, true);
    assert.ok(task.turns[0].endsWith(task.sourcePrompt));
  }
  const infeasible = records.filter((task) => task.osworld.infeasible).length;
  assert.equal(infeasible, 27, "OSWorld-Verified ships 27 official infeasible tasks");
});

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_ANNOTATION_QUARANTINE_PATH,
  annotationQuarantineIdSet,
  isTaskAnnotationQuarantined,
  loadAnnotationQuarantine,
  markAnnotationQuarantinedRecords,
} from "./annotation-quarantine.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const selectBatch = resolve(here, "select-batch.mjs");

// The three proven defective-gold cases the list ships with.
const SEED_IDS = [
  "bigcodebench-BigCodeBench-378",
  "browsecomp-150",
  "evalplus-mbpp-559",
];

test("shipped quarantine list loads, is answer-free, and contains the proven seeds", () => {
  const quarantine = loadAnnotationQuarantine();
  for (const id of SEED_IDS) {
    assert.equal(quarantine.ids.has(id), true, `expected ${id} on the quarantine list`);
    const entry = quarantine.entries.get(id);
    assert.ok(entry.reason.length > 0, "reason must be prose");
    assert.ok(entry.evidence.length > 0, "evidence must point operator-side");
    assert.ok(entry.source.length > 0, "source must be a provenance pointer");
    // Answer-baking guard: only the allowed keys are ever present.
    for (const key of Object.keys(entry)) {
      assert.ok(
        ["reason", "evidence", "source", "category"].includes(key),
        `unexpected key ${key} on entry ${id}`,
      );
    }
  }
});

test("raw JSON file carries no answer/gold-bearing keys", () => {
  const parsed = JSON.parse(readFileSync(DEFAULT_ANNOTATION_QUARANTINE_PATH, "utf8"));
  const forbidden = /\b(answer|gold|want|expected|solution|canonical|golden)\b/iu;
  for (const [id, entry] of Object.entries(parsed.entries)) {
    for (const key of Object.keys(entry)) {
      assert.equal(
        ["reason", "evidence", "source", "category"].includes(key),
        true,
        `entry ${id} has disallowed key ${key}`,
      );
      // A field VALUE may mention "gold" descriptively (e.g. "the gold is
      // defective"), but never as a key that could carry a value. Keys are the
      // smuggling surface, so we assert on keys, not prose.
    }
    assert.equal(forbidden.test(id), false, `id ${id} looks like it encodes an answer`);
  }
});

test("loader rejects an entry with a disallowed (answer-bearing) key", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-quarantine-reject-"));
  try {
    const path = resolve(dir, "q.json");
    writeFileSync(path, JSON.stringify({
      schemaVersion: 1,
      entries: {
        "some-task-1": {
          reason: "defective gold",
          evidence: "operator-side",
          source: "lock",
          answer: "42",
        },
      },
    }));
    assert.throws(() => loadAnnotationQuarantine(path), /disallowed key "answer"/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing list is a safe no-op (empty set)", () => {
  const set = annotationQuarantineIdSet(resolve(tmpdir(), "definitely-missing-quarantine.json"));
  assert.equal(set.size, 0);
});

test("markAnnotationQuarantinedRecords marks listed records only, leaving others untouched", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-quarantine-mark-"));
  try {
    const path = resolve(dir, "q.json");
    writeFileSync(path, JSON.stringify({
      schemaVersion: 1,
      entries: {
        "task-defective": {
          category: "unstated-edge-convention",
          reason: "grader enforces an edge case not derivable from the spec",
          evidence: "operator-side notes",
          source: "some-lock",
        },
      },
    }));
    const records = [
      { id: "task-defective", family: "evalplus" },
      { id: "task-normal", family: "evalplus" },
    ];
    const summary = markAnnotationQuarantinedRecords(records, path);

    assert.equal(records[0].quarantined, true);
    assert.equal(records[0].runnable, false);
    assert.equal(records[0].quarantineReason, "grader enforces an edge case not derivable from the spec");
    assert.equal(records[0].quarantineCategory, "unstated-edge-convention");
    // No gold value was attached.
    assert.equal(records[0].answer, undefined);
    assert.equal(records[0].gold, undefined);

    // A normal task is completely unaffected.
    assert.equal(records[1].quarantined, undefined);
    assert.equal(records[1].runnable, undefined);

    assert.equal(summary.quarantinedCount, 1);
    assert.deepEqual(summary.quarantinedIds, ["task-defective"]);
    assert.deepEqual(summary.missingIds, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isTaskAnnotationQuarantined honours both persisted mark and id membership", () => {
  const ids = new Set(["listed-task"]);
  assert.equal(isTaskAnnotationQuarantined({ id: "listed-task" }, ids), true);
  assert.equal(isTaskAnnotationQuarantined({ id: "other" }, ids), false);
  // Persisted mark alone (id not on the current list) still quarantines.
  assert.equal(isTaskAnnotationQuarantined({ id: "other", quarantined: true }, ids), true);
});

test("select-batch --runnable EXCLUDES a quarantined task and KEEPS a normal one", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-quarantine-select-"));
  try {
    const corpus = resolve(dir, "corpus.json");
    const listPath = resolve(dir, "q.json");
    // Two coding-bench records that are both otherwise runnable (embedded test).
    writeFileSync(corpus, JSON.stringify([
      {
        id: "evalplus-defective-1",
        family: "evalplus",
        category: "coding",
        sourcePrompt: "Write f().",
        codingBench: { subbench: "evalplus", test: "assert f() == f()" },
      },
      {
        id: "evalplus-clean-1",
        family: "evalplus",
        category: "coding",
        sourcePrompt: "Write g().",
        codingBench: { subbench: "evalplus", test: "assert g() == g()" },
      },
    ]));
    writeFileSync(listPath, JSON.stringify({
      schemaVersion: 1,
      entries: {
        "evalplus-defective-1": {
          reason: "canonical contradicts the problem statement",
          evidence: "operator-side",
          source: "test-lock",
        },
      },
    }));

    const run = spawnSync(process.execPath, [
      selectBatch,
      "7",
      "10",
      corpus,
      "--runnable",
    ], {
      encoding: "utf8",
      env: { ...process.env, TUI_SIM_ANNOTATION_QUARANTINE: listPath },
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const ids = run.stdout.trim().split("\n").filter(Boolean).map((line) => line.split("\t")[0]);
    assert.equal(ids.includes("evalplus-clean-1"), true, "normal task must remain selectable");
    assert.equal(ids.includes("evalplus-defective-1"), false, "quarantined task must be excluded");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("select-batch WITHOUT --runnable does not apply the quarantine filter", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-quarantine-select-off-"));
  try {
    const corpus = resolve(dir, "corpus.json");
    const listPath = resolve(dir, "q.json");
    writeFileSync(corpus, JSON.stringify([
      { id: "evalplus-defective-2", family: "evalplus", category: "coding", sourcePrompt: "Write f()." },
    ]));
    writeFileSync(listPath, JSON.stringify({
      schemaVersion: 1,
      entries: {
        "evalplus-defective-2": { reason: "defective gold", evidence: "operator-side", source: "lock" },
      },
    }));
    const run = spawnSync(process.execPath, [selectBatch, "1", "5", corpus], {
      encoding: "utf8",
      env: { ...process.env, TUI_SIM_ANNOTATION_QUARANTINE: listPath },
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const ids = run.stdout.trim().split("\n").filter(Boolean).map((line) => line.split("\t")[0]);
    assert.equal(ids.includes("evalplus-defective-2"), true, "unscored selection is unaffected by quarantine");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

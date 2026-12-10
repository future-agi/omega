// Tests for the BrowseComp corpus builder. Fully offline and synthetic: a
// temp lock + temp cached CSV (encrypted in-test with the official scheme)
// stand in for the pinned upstream file, so no real gold answers or network
// access appear here.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  browseCompCacheFileName,
  browseCompCorpusRecord,
  buildBrowseCompTasks,
  BROWSECOMP_RECORDS,
  defaultBrowseCompLockPath,
  loadBrowseCompLock,
  parseBrowseCompCsv,
  validateBrowseCompLock,
} from "./browsecomp-corpus.mjs";
import {
  decodeBrowseCompGold,
  encryptBrowseCompPlaintext,
  normalizeBrowseCompAnswer,
  sha256Hex,
} from "./browsecomp-evaluator.mjs";
import { materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";

const CANARY = "synthetic canary corpus-test only";

const SYNTHETIC_ROWS = [
  { question: "Which synthetic archive holds the missing ledger of 1907?", answer: "Larkspur Repository", topic: "History" },
  { question: "How many synthetic satellites were retired between 1990 and 1994?", answer: "17", topic: "Science & technology" },
];

function syntheticCsv(rows = SYNTHETIC_ROWS) {
  const lines = ["problem,answer,problem_topic,canary"];
  for (const row of rows) {
    lines.push([
      encryptBrowseCompPlaintext(row.question, CANARY),
      encryptBrowseCompPlaintext(row.answer, CANARY),
      row.topic,
      CANARY,
    ].join(","));
  }
  return `${lines.join("\n")}\n`;
}

function syntheticFixture(rows = SYNTHETIC_ROWS) {
  const dir = mkdtempSync(join(tmpdir(), "browsecomp-corpus-test-"));
  const csv = syntheticCsv(rows);
  const source = {
    family: "browsecomp",
    dataset: "synthetic/browsecomp-fixture",
    subset: "synthetic.csv",
    datasetUrl: "https://invalid.example/synthetic.csv",
    csvSha256: sha256Hex(csv),
    records: rows.length,
  };
  const lockPath = join(dir, "browsecomp.lock.json");
  writeFileSync(lockPath, JSON.stringify({ schemaVersion: 1, source }, null, 2));
  writeFileSync(join(dir, browseCompCacheFileName(source)), csv);
  return { dir, lockPath, cacheDir: dir, source, csv };
}

test("lock validation enforces schema, family, digest, and count", () => {
  const { lockPath, dir } = syntheticFixture();
  const lock = JSON.parse(JSON.stringify({ schemaVersion: 1, source: loadBrowseCompLock(lockPath) }));
  assert.equal(validateBrowseCompLock(lock).family, "browsecomp");
  assert.throws(() => validateBrowseCompLock({ ...lock, schemaVersion: 2 }), /schemaVersion/u);
  assert.throws(() => validateBrowseCompLock({ schemaVersion: 1, source: { ...lock.source, family: "gaia" } }), /family/u);
  assert.throws(() => validateBrowseCompLock({ schemaVersion: 1, source: { ...lock.source, csvSha256: "beef" } }), /sha256/u);
  assert.throws(() => validateBrowseCompLock({ schemaVersion: 1, source: { ...lock.source, records: 0 } }), /records/u);
  rmSync(dir, { recursive: true, force: true });
});

test("the committed source lock pins the official 1266-row release", () => {
  const source = loadBrowseCompLock(defaultBrowseCompLockPath());
  assert.equal(source.records, BROWSECOMP_RECORDS);
  assert.equal(source.datasetUrl, "https://openaipublic.blob.core.windows.net/simple-evals/browse_comp_test_set.csv");
  assert.match(source.csvSha256, /^[a-f0-9]{64}$/u);
  assert.equal(source.evalReference.repository, "https://github.com/openai/simple-evals.git");
});

test("csv parser is strict about header, field count, and base64", () => {
  assert.throws(() => parseBrowseCompCsv("nope,header\nrow"), /header/u);
  assert.throws(() => parseBrowseCompCsv("problem,answer,problem_topic,canary\nonly,three,fields"), /fields/u);
  assert.throws(() => parseBrowseCompCsv("problem,answer,problem_topic,canary\n@@,@@ ,Topic,c"), /base64/u);
  const rows = parseBrowseCompCsv(syntheticCsv());
  assert.equal(rows.length, 2);
  assert.equal(rows[0].rowIndex, 0);
  assert.equal(rows[1].topic, "Science & technology");
});

test("builder produces normalized records with operator-side encrypted gold", async () => {
  const { lockPath, cacheDir, dir } = syntheticFixture();
  const records = await buildBrowseCompTasks({ lockPath, cacheDir, offline: true });
  assert.equal(records.length, 2);
  assert.deepEqual(records.map((record) => record.id), ["browsecomp-0", "browsecomp-1"]);
  for (const [index, record] of records.entries()) {
    assert.equal(record.family, "browsecomp");
    assert.equal(record.category, "research");
    assert.equal(record.longRunning, true);
    assert.equal(record.timeout, 230000);
    assert.equal(record.runtime, "browsecomp-task-runtime/v1");
    assert.equal(Array.isArray(record.turns) && record.turns.length === 1, true);
    assert.equal(record.turns[0].includes(SYNTHETIC_ROWS[index].question), true);
    assert.equal(record.sourcePrompt, SYNTHETIC_ROWS[index].question);
    // Gold never appears in model-visible or plaintext form. The whole-record
    // scan only applies to the distinctive string answer: short numeric golds
    // ("17") collide with unrelated hex digests by coincidence, not by leak.
    assert.equal(record.turns[0].includes(SYNTHETIC_ROWS[index].answer), false);
    if (index === 0) {
      assert.equal(JSON.stringify(record).includes(SYNTHETIC_ROWS[index].answer), false);
      assert.equal(JSON.stringify(record).toLowerCase().includes(SYNTHETIC_ROWS[index].answer.toLowerCase()), false);
    }
    // Operator-side encrypted material decodes to the expected gold.
    assert.equal(decodeBrowseCompGold(record), SYNTHETIC_ROWS[index].answer);
    assert.equal(record.oracle.redacted, true);
    assert.equal(record.oracle.operatorSide, true);
    assert.equal(record.oracle.deterministicSubstitution, true);
    assert.equal(record.evaluator.kind, "browsecomp-exact-match/v1");
    assert.equal(record.evaluator.answerEncrypted, record.browsecomp.answerEncrypted);
    assert.match(record.browsecomp.goldSha256, /^[a-f0-9]{64}$/u);
    assert.equal(record.source.sourceTaskId, index);
  }
  // Material fingerprints must be distinct and cover grading material.
  const fingerprints = records.map((record) => materialTaskFingerprint(record));
  assert.equal(new Set(fingerprints).size, records.length);
  const tampered = JSON.parse(JSON.stringify(records[0]));
  tampered.evaluator.answerEncrypted = records[1].evaluator.answerEncrypted;
  assert.notEqual(materialTaskFingerprint(tampered), fingerprints[0]);
  rmSync(dir, { recursive: true, force: true });
});

test("builder fails loud on digest drift and row-count drift", async () => {
  const drifted = syntheticFixture();
  writeFileSync(join(drifted.cacheDir, browseCompCacheFileName(drifted.source)), `${drifted.csv}\n `);
  await assert.rejects(
    () => buildBrowseCompTasks({ lockPath: drifted.lockPath, cacheDir: drifted.cacheDir, offline: true }),
    /sha256 mismatch/u,
  );
  rmSync(drifted.dir, { recursive: true, force: true });

  const shortRows = syntheticFixture();
  const lock = JSON.parse(JSON.stringify({ schemaVersion: 1, source: { ...shortRows.source, records: 3 } }));
  writeFileSync(shortRows.lockPath, JSON.stringify(lock));
  await assert.rejects(
    () => buildBrowseCompTasks({ lockPath: shortRows.lockPath, cacheDir: shortRows.cacheDir, offline: true }),
    /2\/3 locked rows/u,
  );
  rmSync(shortRows.dir, { recursive: true, force: true });
});

test("builder refuses to fetch when offline and cache is missing", async () => {
  const { lockPath, dir } = syntheticFixture();
  const emptyCache = mkdtempSync(join(tmpdir(), "browsecomp-empty-cache-"));
  await assert.rejects(
    () => buildBrowseCompTasks({ lockPath, cacheDir: emptyCache, offline: true }),
    /not cached/u,
  );
  rmSync(dir, { recursive: true, force: true });
  rmSync(emptyCache, { recursive: true, force: true });
});

test("record normalization rejects empty questions and empty golds", () => {
  const source = { dataset: "synthetic", subset: "s.csv", csvSha256: "0".repeat(64) };
  assert.throws(() => browseCompCorpusRecord({
    rowIndex: 0,
    problemEncrypted: encryptBrowseCompPlaintext("   ", CANARY),
    answerEncrypted: encryptBrowseCompPlaintext("fine", CANARY),
    topic: "T",
    canary: CANARY,
  }, source), /empty question/u);
  assert.throws(() => browseCompCorpusRecord({
    rowIndex: 0,
    problemEncrypted: encryptBrowseCompPlaintext("Question?", CANARY),
    answerEncrypted: encryptBrowseCompPlaintext("...", CANARY),
    topic: "T",
    canary: CANARY,
  }, source), /normalized to empty/u);
  void normalizeBrowseCompAnswer;
});

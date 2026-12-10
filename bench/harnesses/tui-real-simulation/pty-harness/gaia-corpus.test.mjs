// Tests for the GAIA validation corpus builder. Synthetic staging exercises
// the full lock/staging/record pipeline with made-up questions and golds; the
// real-dataset suite (skipped when the operator-side staged cache is absent)
// verifies counts, level distribution, and answer-material discipline without
// ever copying a real gold into this file.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";
import { GAIA_SCORER_SOURCE } from "./gaia-evaluator.mjs";
import {
  buildGaiaTasks,
  defaultGaiaCacheDir,
  defaultGaiaLockPath,
  GAIA_FAMILY,
  GAIA_ORACLE_KIND,
  GAIA_RECORDS,
  GAIA_RUNTIME,
  GAIA_TIMEOUT_MS,
  GAIA_WORKSPACE_ATTACHMENT_DIR,
  gaiaAnswerProtocol,
  gaiaTask,
  gaiaTaskIsRunnable,
  loadGaiaSourceLock,
  resolveGaiaAttachment,
  validateGaiaSourceLock,
} from "./gaia-corpus.mjs";

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

const SYNTHETIC_GOLD_PLAIN = "synthetic-gold-answer-alpha";
const SYNTHETIC_GOLD_NUMBER = "7";
const SYNTHETIC_ATTACHMENT = "synthetic attachment bytes\n";

function syntheticRows() {
  return [
    {
      task_id: "11111111-1111-4111-8111-111111111111",
      Question: "Synthetic question one: what is the alpha value?",
      Level: "1",
      "Final answer": SYNTHETIC_GOLD_PLAIN,
      file_name: "",
      file_path: "",
      "Annotator Metadata": { Steps: "never copied" },
    },
    {
      task_id: "22222222-2222-4222-8222-222222222222",
      Question: "Synthetic question two: how many widgets are in the attached file?",
      Level: "2",
      "Final answer": SYNTHETIC_GOLD_NUMBER,
      file_name: "22222222-2222-4222-8222-222222222222.txt",
      file_path: "2023/validation/22222222-2222-4222-8222-222222222222.txt",
      "Annotator Metadata": { Steps: "never copied" },
    },
  ];
}

function stageSynthetic(cacheDir) {
  const rows = syntheticRows();
  const stagedDir = "gaia-validation-synthetic";
  const attachmentName = rows[1].file_name;
  mkdirSync(join(cacheDir, stagedDir, "attachments"), { recursive: true });
  const metadataBytes = Buffer.from(JSON.stringify(rows), "utf8");
  writeFileSync(join(cacheDir, stagedDir, "metadata.json"), metadataBytes);
  writeFileSync(join(cacheDir, stagedDir, "attachments", attachmentName), SYNTHETIC_ATTACHMENT);
  const lock = {
    schemaVersion: 1,
    source: {
      family: GAIA_FAMILY,
      dataset: "synthetic/GAIA",
      revision: "0000000000000000000000000000000000000000",
      split: "validation",
      records: rows.length,
      staged: {
        dir: stagedDir,
        metadataPath: `${stagedDir}/metadata.json`,
        metadataSha256: sha256Hex(metadataBytes),
        attachmentsDir: `${stagedDir}/attachments`,
        attachmentCount: 1,
      },
      attachments: { [attachmentName]: sha256Hex(SYNTHETIC_ATTACHMENT) },
      scorer: {
        spaceRevision: GAIA_SCORER_SOURCE.revision,
        scorerPySha256: GAIA_SCORER_SOURCE.sha256,
      },
    },
  };
  return { rows, lock, attachmentName };
}

test("validateGaiaSourceLock enforces family, hashes, counts, and the scorer pin", () => {
  const { lock } = stageSynthetic(mkdtempSync(join(tmpdir(), "gaia-lock-")));
  assert.equal(validateGaiaSourceLock(lock).dataset, "synthetic/GAIA");
  assert.throws(() => validateGaiaSourceLock({ ...lock, schemaVersion: 2 }), /schemaVersion/u);
  assert.throws(
    () => validateGaiaSourceLock({ ...lock, source: { ...lock.source, family: "webarena" } }),
    /family/u,
  );
  assert.throws(
    () => validateGaiaSourceLock({
      ...lock,
      source: { ...lock.source, staged: { ...lock.source.staged, metadataSha256: "nope" } },
    }),
    /metadataSha256/u,
  );
  assert.throws(
    () => validateGaiaSourceLock({
      ...lock,
      source: { ...lock.source, staged: { ...lock.source.staged, attachmentCount: 5 } },
    }),
    /attachmentCount/u,
  );
  assert.throws(
    () => validateGaiaSourceLock({
      ...lock,
      source: { ...lock.source, scorer: { ...lock.source.scorer, scorerPySha256: sha256Hex("drift") } },
    }),
    /scorer pin/u,
  );
});

test("gaiaTask normalizes a row and keeps the gold ONLY in the redacted oracle", () => {
  const { rows, lock } = stageSynthetic(mkdtempSync(join(tmpdir(), "gaia-task-")));
  const source = validateGaiaSourceLock(lock);
  const plain = gaiaTask(rows[0], source, null);
  assert.equal(plain.id, "gaia-validation-11111111-1111-4111-8111-111111111111");
  assert.equal(plain.family, GAIA_FAMILY);
  assert.equal(plain.category, "browser");
  assert.equal(plain.runtime, GAIA_RUNTIME);
  assert.equal(plain.timeout, GAIA_TIMEOUT_MS);
  assert.equal(plain.longRunning, true);
  assert.equal(plain.turns.length, 1);
  assert.ok(plain.turns[0].includes(rows[0].Question));
  assert.ok(plain.turns[0].includes("FINAL ANSWER:"));
  assert.ok(!plain.turns[0].includes(SYNTHETIC_GOLD_PLAIN), "gold leaked into turn text");
  assert.ok(!JSON.stringify(plain.gaia).includes(SYNTHETIC_GOLD_PLAIN), "gold leaked into gaia metadata");
  assert.ok(!JSON.stringify(plain.evaluator).includes(SYNTHETIC_GOLD_PLAIN), "gold leaked into evaluator");
  assert.ok(!JSON.stringify(plain).includes("never copied"), "annotator walkthrough leaked into the record");
  assert.deepEqual(
    { kind: plain.oracle.kind, operatorSide: plain.oracle.operatorSide, redacted: plain.oracle.redacted },
    { kind: GAIA_ORACLE_KIND, operatorSide: true, redacted: true },
  );
  assert.equal(plain.oracle.finalAnswer, SYNTHETIC_GOLD_PLAIN);
  assert.equal(plain.gaia.fileName, null);
  assert.equal(plain.source.split, "validation");

  const attachmentSha = sha256Hex(SYNTHETIC_ATTACHMENT);
  const withFile = gaiaTask(rows[1], source, attachmentSha);
  assert.equal(withFile.gaia.fileWorkspacePath, `${GAIA_WORKSPACE_ATTACHMENT_DIR}/${rows[1].file_name}`);
  assert.equal(withFile.gaia.fileSha256, attachmentSha);
  assert.ok(withFile.turns[0].includes(withFile.gaia.fileWorkspacePath));
  assert.notEqual(materialTaskFingerprint(plain), materialTaskFingerprint(withFile));

  assert.throws(() => gaiaTask(rows[1], source, null), /locked sha256/u);
  assert.throws(() => gaiaTask({ ...rows[0], "Final answer": " ? " }, source, null), /placeholder gold/u);
  assert.throws(() => gaiaTask({ ...rows[0], Level: "9" }, source, null), /invalid Level/u);
  assert.throws(() => gaiaTask({ ...rows[0], task_id: "not-a-uuid" }, source, null), /UUID/u);
});

test("buildGaiaTasks builds from synthetic staging and fails loud on drift", async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "gaia-build-"));
  try {
    const { lock, attachmentName } = stageSynthetic(cacheDir);
    const records = await buildGaiaTasks({ lock, cacheDir });
    assert.equal(records.length, 2);
    assert.deepEqual(records.map((task) => task.gaia.level), [1, 2]);
    assert.equal(new Set(records.map((task) => materialTaskFingerprint(task))).size, 2);

    // attachment content drift must fail the build
    writeFileSync(join(cacheDir, "gaia-validation-synthetic", "attachments", attachmentName), "tampered");
    await assert.rejects(buildGaiaTasks({ lock, cacheDir }), /locked sha256/u);
    writeFileSync(join(cacheDir, "gaia-validation-synthetic", "attachments", attachmentName), SYNTHETIC_ATTACHMENT);

    // metadata drift must fail the build
    writeFileSync(join(cacheDir, "gaia-validation-synthetic", "metadata.json"), JSON.stringify(syntheticRows()).replace("alpha", "beta"));
    await assert.rejects(buildGaiaTasks({ lock, cacheDir }), /drifted from its locked sha256/u);

    // missing staging reports the exact re-staging requirement
    await assert.rejects(
      buildGaiaTasks({ lock, cacheDir: mkdtempSync(join(tmpdir(), "gaia-empty-")) }),
      /Re-stage from the pinned gated snapshot/u,
    );
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("gaiaTaskIsRunnable requires a gold and a staged, hash-matching attachment", async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "gaia-runnable-"));
  try {
    const { lock } = stageSynthetic(cacheDir);
    const records = await buildGaiaTasks({ lock, cacheDir });
    const source = validateGaiaSourceLock(lock);
    assert.equal(gaiaTaskIsRunnable(records[0], { source, cacheDir }), true);
    assert.equal(gaiaTaskIsRunnable(records[1], { source, cacheDir }), true);
    assert.equal(gaiaTaskIsRunnable({ family: "webarena" }, { source, cacheDir }), true);
    assert.equal(gaiaTaskIsRunnable({ ...records[0], runnable: false }, { source, cacheDir }), false);
    assert.equal(
      gaiaTaskIsRunnable({ ...records[0], oracle: { ...records[0].oracle, finalAnswer: "" } }, { source, cacheDir }),
      false,
    );
    // attachment task with an empty cache: not runnable
    const emptyCache = mkdtempSync(join(tmpdir(), "gaia-runnable-empty-"));
    assert.equal(gaiaTaskIsRunnable(records[1], { source, cacheDir: emptyCache }), false);
    assert.equal(gaiaTaskIsRunnable(records[0], { source, cacheDir: emptyCache }), true);

    const resolved = resolveGaiaAttachment(records[1], { source, cacheDir });
    assert.equal(resolved.workspacePath, records[1].gaia.fileWorkspacePath);
    assert.equal(resolved.sha256, records[1].gaia.fileSha256);
    assert.equal(resolveGaiaAttachment(records[0], { source, cacheDir }), null);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("gaiaAnswerProtocol states the official three-format contract without any answers", () => {
  const protocol = gaiaAnswerProtocol();
  assert.ok(protocol.includes("FINAL ANSWER:"));
  assert.ok(protocol.includes("comma separated list"));
  assert.ok(!protocol.includes(SYNTHETIC_GOLD_PLAIN));
});

// ---- real pinned dataset (skipped when the operator-side staging is absent) ----

function realStagingAvailable() {
  try {
    const source = loadGaiaSourceLock(defaultGaiaLockPath());
    return existsSync(resolve(defaultGaiaCacheDir(), source.staged.metadataPath));
  } catch {
    return false;
  }
}

test("real GAIA validation staging builds exactly the locked 165 records", async (t) => {
  if (!realStagingAvailable()) {
    t.skip("GAIA staged cache is not present in the current environment");
    return;
  }
  const records = await buildGaiaTasks();
  assert.equal(records.length, GAIA_RECORDS);
  const byLevel = {};
  const fingerprints = new Set();
  let withAttachment = 0;
  for (const task of records) {
    byLevel[task.gaia.level] = (byLevel[task.gaia.level] ?? 0) + 1;
    fingerprints.add(materialTaskFingerprint(task));
    if (task.gaia.fileName !== null) withAttachment += 1;
    assert.equal(task.family, GAIA_FAMILY);
    assert.match(task.id, /^gaia-validation-[0-9a-f-]{36}$/u);
    assert.equal(task.turns.length, 1);
    assert.equal(typeof task.oracle.finalAnswer, "string");
    assert.ok(task.oracle.finalAnswer.length > 0);
    assert.equal(task.oracle.redacted, true);
    // Answer-material discipline: the turn is the source question wrapped in a
    // FIXED scaffold (identical for all 165 tasks) plus, when present, an
    // attachment pointer. The fixed scaffold is constant text, so a gold that
    // coincides with a generic scaffold word (e.g. "research", which sits in
    // "Answer this GAIA research question exactly.") is shared noise present on
    // every task, not per-task leakage. The ONLY variable non-question content
    // that could smuggle this task's answer is the attachment file name, which
    // the builder guards against carrying the gold — assert that guard held.
    assert.ok(task.turns[0].startsWith("Answer this GAIA research question exactly."));
    assert.ok(task.turns[0].includes(task.sourcePrompt));
    assert.ok(task.turns[0].endsWith(gaiaAnswerProtocol()));
    if (task.gaia.fileName !== null && task.oracle.finalAnswer.trim().length >= 4) {
      assert.ok(
        !task.gaia.fileName.includes(task.oracle.finalAnswer),
        `${task.id}: attachment file name would carry the gold`,
      );
    }
  }
  assert.deepEqual(byLevel, { 1: 53, 2: 86, 3: 26 });
  assert.equal(withAttachment, 38);
  assert.equal(fingerprints.size, GAIA_RECORDS);
});

test("real staged attachments all resolve with their locked hashes", (t) => {
  if (!realStagingAvailable()) {
    t.skip("GAIA staged cache is not present in the current environment");
    return;
  }
  const source = loadGaiaSourceLock(defaultGaiaLockPath());
  assert.equal(Object.keys(source.attachments).length, 38);
  for (const fileName of Object.keys(source.attachments)) {
    const task = {
      family: GAIA_FAMILY,
      gaia: { fileName, fileSha256: source.attachments[fileName] },
    };
    const resolved = resolveGaiaAttachment(task, { source });
    assert.equal(resolved.sha256, source.attachments[fileName]);
  }
});

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  WEBVOYAGER_RECORDS,
  WEBVOYAGER_TIMEOUT_MS,
  buildWebVoyagerTasks,
  defaultWebVoyagerLockPath,
  resolveWebVoyagerCheckout,
  summarizeWebVoyagerTasks,
  validateWebVoyagerLock,
  webVoyagerSiteSlug,
} from "./webvoyager-corpus.mjs";
import {
  normalizeWebVoyagerText,
  runWebVoyagerGoldCheck,
  webVoyagerEvaluatorSupport,
} from "./webvoyager-evaluator.mjs";
import { readFileSync } from "node:fs";

// Pinned classification counts for the locked dataset revision
// (5a7896738c10bfb8b9edccce6bb0e0411f8ae569): 643 tasks, 143 golden-labelled
// references, 115 of which parse into deterministic, self-consistent
// checkable fact tokens.
const EXPECTED_RUNNABLE = 115;
const EXPECTED_GOLDEN = 143;
const webVoyagerCheckout = resolveWebVoyagerCheckout();
const webVoyagerIntegrationSkip = existsSync(join(webVoyagerCheckout, ".git"))
  ? false
  : `requires pinned WebVoyager checkout at ${webVoyagerCheckout}; set TUI_SIM_WEBVOYAGER_ROOT or run npm run test:integrations after cloning it`;

if (process.env.TUI_SIM_REQUIRE_PINNED_INTEGRATIONS === "1" && webVoyagerIntegrationSkip) {
  throw new Error(`WebVoyager pinned integration prerequisite unavailable: ${webVoyagerIntegrationSkip}`);
}

const records = webVoyagerIntegrationSkip ? undefined : await buildWebVoyagerTasks();

test("builds all 643 records with unique well-formed ids", { skip: webVoyagerIntegrationSkip }, () => {
  assert.equal(records.length, WEBVOYAGER_RECORDS);
  const ids = new Set(records.map((task) => task.id));
  assert.equal(ids.size, WEBVOYAGER_RECORDS);
  for (const task of records) {
    assert.match(task.id, /^webvoyager-[a-z0-9-]+-\d+$/u);
    assert.equal(task.family, "webvoyager");
    assert.equal(task.category, "browser");
    assert.equal(task.longRunning, true);
    assert.equal(task.timeout, WEBVOYAGER_TIMEOUT_MS);
    assert.equal(Array.isArray(task.turns) && task.turns.length === 1, true);
    assert.equal(typeof task.sourcePrompt, "string");
    assert.equal(task.source.revision, "5a7896738c10bfb8b9edccce6bb0e0411f8ae569");
  }
});

test("classification is honest: exactly the checkable golden subset is runnable", { skip: webVoyagerIntegrationSkip }, () => {
  const stats = summarizeWebVoyagerTasks(records);
  assert.equal(stats.runnable, EXPECTED_RUNNABLE);
  assert.equal(stats.notRunnable, WEBVOYAGER_RECORDS - EXPECTED_RUNNABLE);
  const golden = records.filter((task) => task.webvoyager.reference?.type === "golden");
  assert.equal(golden.length, EXPECTED_GOLDEN);
  for (const task of records) {
    if (task.runnable === true) {
      assert.equal(task.webvoyager.reference.type, "golden");
      assert.equal(Array.isArray(task.webvoyager.matchTokens) && task.webvoyager.matchTokens.length > 0, true);
      assert.equal(task.oracle.deterministic, true);
      assert.equal(webVoyagerEvaluatorSupport(task).supported, true);
    } else {
      assert.equal(typeof task.runnableReason, "string");
      assert.match(task.runnableReason, /needs multimodal judge \/ open-ended$/u);
      assert.equal(task.webvoyager.matchTokens, undefined);
      assert.equal(task.oracle.deterministic, false);
      assert.equal(webVoyagerEvaluatorSupport(task).supported, false);
    }
    assert.equal(task.oracle.operatorSide, true);
    assert.equal(task.oracle.redacted, true);
  }
});

test("Google Flights has zero runnable tasks (no golden references)", { skip: webVoyagerIntegrationSkip }, () => {
  const flights = records.filter((task) => task.webvoyager.siteName === "Google Flights");
  assert.equal(flights.length, 42);
  assert.equal(flights.filter((task) => task.runnable === true).length, 0);
});

test("builder never introduces reference answers into model-visible turn text", { skip: webVoyagerIntegrationSkip }, () => {
  for (const task of records) {
    const reference = task.webvoyager.reference;
    if (reference === undefined) continue;
    const normalizedAns = normalizeWebVoyagerText(reference.ans);
    if (normalizedAns.length < 12) continue;
    // A handful of official questions natively echo their reference phrasing
    // (e.g. yes/no checks); that is dataset-inherent, not builder leakage.
    if (normalizeWebVoyagerText(task.sourcePrompt).includes(normalizedAns)) continue;
    const normalizedTurns = normalizeWebVoyagerText(task.turns.join("\n"));
    assert.equal(
      normalizedTurns.includes(normalizedAns),
      false,
      `builder leaked the reference into turns for ${task.id}`,
    );
  }
});

test("turn text carries the live-web start URL and the task question", { skip: webVoyagerIntegrationSkip }, () => {
  for (const task of records) {
    assert.equal(task.turns[0].includes(task.webvoyager.startUrl), true);
    assert.equal(task.turns[0].includes(task.sourcePrompt), true);
  }
});

test("GOLD SMOKE: every runnable task passes its own golden reference and fails a negative control", { skip: webVoyagerIntegrationSkip }, () => {
  const runnable = records.filter((task) => task.runnable === true);
  assert.equal(runnable.length, EXPECTED_RUNNABLE);
  let goldenPasses = 0;
  let negativeFails = 0;
  for (const task of runnable) {
    const receipt = runWebVoyagerGoldCheck(task, { confirmGold: true });
    if (receipt.goldenPass) goldenPasses += 1;
    if (!receipt.negativeControlPass) negativeFails += 1;
    assert.equal(receipt.pass, true, `gold self-check failed for ${task.id}`);
  }
  assert.equal(goldenPasses, EXPECTED_RUNNABLE);
  assert.equal(negativeFails, EXPECTED_RUNNABLE);
});

test("gold self-check is flag-gated for corpus validation only", { skip: webVoyagerIntegrationSkip }, () => {
  const task = records.find((item) => item.runnable === true);
  assert.throws(() => runWebVoyagerGoldCheck(task, { env: {} }), /gated/u);
});

test("webVoyagerSiteSlug produces stable slugs", () => {
  assert.equal(webVoyagerSiteSlug("BBC News"), "bbc-news");
  assert.equal(webVoyagerSiteSlug("Wolfram Alpha"), "wolfram-alpha");
  assert.equal(webVoyagerSiteSlug("Allrecipes"), "allrecipes");
});

test("builder fails loud when the dataset drifts from the lock", { skip: webVoyagerIntegrationSkip }, async () => {
  const lock = JSON.parse(readFileSync(defaultWebVoyagerLockPath(), "utf8"));
  lock.source.files.tasks.sha256 = "0".repeat(64);
  const dir = mkdtempSync(join(tmpdir(), "webvoyager-lock-"));
  const tamperedLock = join(dir, "webvoyager.lock.json");
  writeFileSync(tamperedLock, JSON.stringify(lock));
  await assert.rejects(buildWebVoyagerTasks({ lockPath: tamperedLock }), /sha256 mismatch/u);
});

test("validateWebVoyagerLock rejects malformed locks", () => {
  assert.throws(() => validateWebVoyagerLock({}), /schemaVersion/u);
  assert.throws(() => validateWebVoyagerLock({ schemaVersion: 1, source: { family: "other" } }), /family/u);
  const good = JSON.parse(readFileSync(defaultWebVoyagerLockPath(), "utf8"));
  const source = validateWebVoyagerLock(good);
  assert.equal(source.records, WEBVOYAGER_RECORDS);
});

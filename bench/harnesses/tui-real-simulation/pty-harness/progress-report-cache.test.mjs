import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const progressReport = resolve(here, "progress-report.mjs");

function runProgress(runsDir, corpusPath) {
  const run = spawnSync(process.execPath, [
    progressReport,
    "--json",
    "--runs-dir",
    runsDir,
    "--corpus",
    corpusPath,
    "--seed",
    "1",
    "--count",
    "1",
  ], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}

test("progress reporting caches current diagnoser results by immutable raw evidence", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-progress-cache-"));
  try {
    const runsDir = resolve(root, "runs");
    const runDir = resolve(runsDir, "one");
    const raw = resolve(runDir, "task-1.raw");
    const corpusPath = resolve(root, "corpus.json");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(`${raw}.txt`, "▌ you\n  Say ready\n\n▌ omega\n  ready\n");
    const task = { id: "task-1", category: "research", family: "fixture", turns: ["Say ready"] };
    writeFileSync(corpusPath, `${JSON.stringify([task])}\n`);
    writeFileSync(resolve(runDir, "result.json"), `${JSON.stringify({
      selected: [task],
      results: [{
        ...task,
        verdict: { out: raw, ok: true },
        diag: {},
        summary: { uiOk: true, taskOk: true, reason: "pass" },
      }],
    })}\n`);

    const first = runProgress(runsDir, corpusPath);
    assert.equal(first.diagnoseCache.misses, 1);
    assert.equal(first.diagnoseCache.hits, 0);
    const second = runProgress(runsDir, corpusPath);
    assert.equal(second.diagnoseCache.misses, 0);
    assert.equal(second.diagnoseCache.hits, 1);
    assert.equal(second.diagnoseCache.entries, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

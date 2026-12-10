import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const rescorePath = join(here, "rescore-run.mjs");

test("rescoring uses a prompt-scrolled final answer for private WebArena string matching", () => {
  const runDir = mkdtempSync(join(tmpdir(), "omega-rescore-run-"));
  const privateDir = join(runDir, ".private");
  const out = join(runDir, "webarena-fixture.raw");
  mkdirSync(privateDir, { recursive: true });

  const publicTask = { id: "webarena-fixture", category: "browser", family: "webarena" };
  const privateTask = {
    ...publicTask,
    eval: {
      eval_types: ["string_match"],
      reference_answers: { must_include: ["first result", "second result"] },
    },
  };
  writeFileSync(join(runDir, "selected-batch.json"), `${JSON.stringify([publicTask])}\n`);
  writeFileSync(join(privateDir, "selected-batch.json"), `${JSON.stringify([privateTask])}\n`);
  writeFileSync(`${out}.txt`, [
    "▌ you",
    "  List the requested values.",
    "",
    // A real WebArena session navigates before it reads. browser_snapshot is a
    // "trusted" tool that runs without a navigation check and returns an empty
    // page when nothing is open, so a snapshot card alone is not proof of a page
    // load — the capability gate requires the navigation card below.
    "✓ Browser: open http://localhost:7770/ · done",
    "✓ Browser: snapshot report · done",
    "",
    "▌ omega",
    "  The requested values are:",
    "  1. first result",
    "  2. second result",
    "",
    "│ ›  type a task, or /help  │",
  ].join("\n"));
  writeFileSync(join(runDir, "result.json"), `${JSON.stringify({
    status: "completed",
    results: [{
      ...publicTask,
      verdict: { ok: true, typed: true, settled: true, submitEchoed: true, out },
      diag: {},
      oracle: { kind: "webarena-official-evaluation/v1", required: true, pass: false },
      summary: { uiOk: true, taskOk: false, reason: "oracle-fail" },
    }],
  })}\n`);

  try {
    const run = spawnSync(process.execPath, [rescorePath, runDir], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const artifact = JSON.parse(readFileSync(join(runDir, "result.json"), "utf8"));
    assert.equal(artifact.results[0].oracle.pass, true);
    assert.deepEqual(artifact.results[0].oracle.checks.map((check) => check.pass), [true, true]);
    assert.equal(artifact.results[0].summary.taskOk, true);
    assert.equal(artifact.results[0].timeline.summary.counts.assistant_output, 1);
    assert.equal(artifact.rescore.oracleScope, "official-webarena-string-match");
    // The rescore path must re-run the capability gate, not drop it.
    assert.equal(artifact.results[0].capabilityEvidence.required, true);
    assert.equal(artifact.results[0].capabilityEvidence.ok, true);
    assert.equal(artifact.results[0].summary.capabilityEvidenceOk, true);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("rescoring cannot promote a browser task that never loaded a page", () => {
  // Same passing official string_match oracle as above, but the session only
  // ever produced a browser_snapshot — which succeeds on an empty page. The
  // answer would then be graded on the model's parametric knowledge, so the
  // capability gate must veto the pass even though the oracle passed.
  const runDir = mkdtempSync(join(tmpdir(), "omega-rescore-nopage-"));
  const privateDir = join(runDir, ".private");
  const out = join(runDir, "webarena-nopage.raw");
  mkdirSync(privateDir, { recursive: true });

  const publicTask = { id: "webarena-nopage", category: "browser", family: "webarena" };
  const privateTask = {
    ...publicTask,
    eval: {
      eval_types: ["string_match"],
      reference_answers: { must_include: ["first result", "second result"] },
    },
  };
  writeFileSync(join(runDir, "selected-batch.json"), `${JSON.stringify([publicTask])}\n`);
  writeFileSync(join(privateDir, "selected-batch.json"), `${JSON.stringify([privateTask])}\n`);
  writeFileSync(`${out}.txt`, [
    "▌ you",
    "  List the requested values.",
    "",
    "✓ Browser: snapshot report · done",
    "",
    "▌ omega",
    "  The requested values are:",
    "  1. first result",
    "  2. second result",
    "",
    "│ ›  type a task, or /help  │",
  ].join("\n"));
  writeFileSync(join(runDir, "result.json"), `${JSON.stringify({
    status: "completed",
    results: [{
      ...publicTask,
      verdict: { ok: true, typed: true, settled: true, submitEchoed: true, out },
      diag: {},
      oracle: { kind: "webarena-official-evaluation/v1", required: true, pass: false },
      summary: { uiOk: true, taskOk: false, reason: "oracle-fail" },
    }],
  })}\n`);

  try {
    const run = spawnSync(process.execPath, [rescorePath, runDir], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const artifact = JSON.parse(readFileSync(join(runDir, "result.json"), "utf8"));
    // The oracle still passes — the answer text really does match.
    assert.equal(artifact.results[0].oracle.pass, true);
    // But without a page load the task does not.
    assert.equal(artifact.results[0].capabilityEvidence.ok, false);
    assert.equal(artifact.results[0].capabilityEvidence.missReason, "browser-attempted-but-no-completed-navigation");
    assert.equal(artifact.results[0].summary.taskOk, false);
    assert.equal(artifact.results[0].summary.reason, "capability-evidence-missing:browser-navigation");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

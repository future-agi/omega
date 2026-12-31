import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  FRAMEWORKS_INDEX_PATH,
  formatMatrix,
  MATRIX_RESULTS_PATH,
  matrixProblems,
  runUpdateDeployMatrix,
} from "./update-deploy-matrix.mjs";

test("frameworks/index.md matches committed matrix-results.json under --check", () => {
  const res = runUpdateDeployMatrix(["--check"]);
  assert.equal(res.ok, true, res.message);
  const indexText = readFileSync(FRAMEWORKS_INDEX_PATH, "utf8");
  assert.ok(indexText.includes("## Runnable deploy starters"));
  for (const starterId of [
    "omega-ts",
    "langgraph-python",
    "mastra-ts",
    "crewai-python",
    "openai-agents-python",
    "adk-python",
    "claude-agent-sdk",
    "pydantic-ai",
    "autogen",
    "langgraph-js",
    "strands",
    "vercel-ai",
  ]) {
    assert.ok(indexText.includes(`\`${starterId}\``), `index.md missing starter ${starterId}`);
  }
});

test("--check fails if the Deployment-verified (live) column or starters table drifts from matrix-results.json", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "deploy-matrix-docs-"));
  try {
    const matrixCopy = path.join(dir, "matrix.json");
    const indexCopy = path.join(dir, "index.md");
    const matrix = JSON.parse(readFileSync(MATRIX_RESULTS_PATH, "utf8"));
    for (const row of [...matrix.frameworks, ...matrix.starters]) {
      row.liveStatus = "Not yet";
      row.liveVerified = false;
    }
    writeFileSync(matrixCopy, JSON.stringify(matrix));
    writeFileSync(
      indexCopy,
      [
        "# Framework adapters",
        "| Framework | Verification status | State tier | Deployment-verified (live) | Verified scope |",
        "| --- | --- | --- | --- | --- |",
        "| Google ADK | Runtime-child verified | `native` | Verified (live) | Scope |",
        "",
        "## Runnable deploy starters",
        "| Starter | Framework | Directory | Secret forwarded | Starter harness | Deployment-verified (live) |",
        "| --- | --- | --- | --- | --- | --- |",
        "| `omega-ts` | Omega TypeScript | `examples/deploy-matrix/omega-ts` | `--secret OPENAI_API_KEY` | Verified (mock HTTP provider) | Verified (live) |",
      ].join("\n"),
    );
    const drift = runUpdateDeployMatrix(["--check"], {
      matrixPath: matrixCopy,
      indexPath: indexCopy,
    });
    assert.equal(drift.ok, false);
    const sync = runUpdateDeployMatrix([], { matrixPath: matrixCopy, indexPath: indexCopy });
    assert.equal(sync.ok, true);
    const updated = readFileSync(indexCopy, "utf8");
    assert.ok(
      updated.includes("| Google ADK | Runtime-child verified | `native` | Not yet | Scope |"),
    );
    assert.ok(
      updated.includes(
        "| `omega-ts` | Omega TypeScript | `examples/deploy-matrix/omega-ts` | `--secret OPENAI_API_KEY` | Verified (mock HTTP provider) | Not yet |",
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a live claim without its run, a dry run's plan and a file without a run are refused, and nothing is written", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "deploy-matrix-refused-"));
  try {
    const matrixPath = path.join(dir, "matrix.json");
    const indexPath = path.join(dir, "index.md");
    const from = path.join(dir, "results.json");
    const committed = readFileSync(MATRIX_RESULTS_PATH, "utf8");
    assert.equal(
      formatMatrix(JSON.parse(committed)),
      committed,
      "recording a run changes no other line",
    );
    writeFileSync(matrixPath, committed);
    writeFileSync(indexPath, readFileSync(FRAMEWORKS_INDEX_PATH, "utf8"));
    const live = (change) => {
      const matrix = JSON.parse(committed);
      const row = matrix.frameworks.find((fw) => fw.id === "mastra");
      const starter = matrix.starters.find((s) => s.id === "mastra-ts");
      for (const item of [row, starter]) {
        Object.assign(item, { liveVerified: true, liveStatus: "Verified (live)" });
      }
      const liveRun = {
        at: "2026-01-02T03:04:05.000Z",
        commit: "a".repeat(40),
        providerHost: "api.openai.com",
      };
      Object.assign(row, { modelCalls: 1, liveRun });
      change({ matrix, row, starter });
      return matrix;
    };
    assert.deepEqual(matrixProblems(live(() => {})), []);
    for (const [change, reason] of [
      [({ row }) => delete row.liveRun, /mastra: verified live without its run/u],
      [({ row }) => (row.liveRun.commit = "main"), /mastra: verified live without its run/u],
      [({ row }) => (row.modelCalls = 0), /mastra: verified live without a model call/u],
      [({ row }) => (row.starterDir = null), /mastra: verified live without a starter/u],
      [({ row }) => (row.liveVerified = false), /mastra: liveVerified false does not match/u],
      [
        ({ starter }) => (starter.liveStatus = "Failed"),
        /starter mastra-ts: "Failed", but mastra/u,
      ],
      [({ matrix }) => (matrix.dryRun = true), /dry run's plan/u],
    ]) {
      const matrix = live(change);
      assert.match(matrixProblems(matrix).join("\n"), reason);
      writeFileSync(from, JSON.stringify(matrix));
      const refused = runUpdateDeployMatrix(["--from", from], { matrixPath, indexPath });
      assert.equal(refused.ok, false);
      assert.match(refused.message, reason);
    }
    const record = (results) => {
      writeFileSync(from, JSON.stringify({ ...JSON.parse(committed), runResults: results }));
      return () => runUpdateDeployMatrix(["--from", from], { matrixPath, indexPath });
    };
    assert.throws(record(undefined), /holds no run/u);
    assert.throws(record([{ id: "gone", liveStatus: "Failed" }]), /no framework gone/u);
    const claimed = record([
      { id: "mastra", liveStatus: "Verified (live)", liveVerified: true, modelCalls: 3 },
    ])();
    assert.equal(claimed.ok, false, "clean tables do not cover for a run row without its run");
    assert.match(claimed.message, /mastra: verified live without its run/u);
    assert.equal(runUpdateDeployMatrix(["--from"], { matrixPath, indexPath }).ok, false);
    assert.equal(readFileSync(matrixPath, "utf8"), committed);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

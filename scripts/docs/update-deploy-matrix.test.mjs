import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MATRIX_RESULTS_PATH, runUpdateDeployMatrix } from "./update-deploy-matrix.mjs";

test("frameworks/index.md matches committed matrix-results.json under --check", () => {
  const res = runUpdateDeployMatrix(["--check"]);
  assert.equal(res.ok, true, res.message);
});

test("--check fails if the Deployment-verified (live) column drifts from matrix-results.json", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "deploy-matrix-docs-"));
  try {
    const matrixCopy = path.join(dir, "matrix.json");
    const indexCopy = path.join(dir, "index.md");
    const matrix = JSON.parse(readFileSync(MATRIX_RESULTS_PATH, "utf8"));
    writeFileSync(matrixCopy, JSON.stringify(matrix));
    writeFileSync(
      indexCopy,
      [
        "# Framework adapters",
        "| Framework | Verification status | State tier | Deployment-verified (live) | Verified scope |",
        "| --- | --- | --- | --- | --- |",
        "| Google ADK | Runtime-child verified | `native` | Verified (live) | Scope |",
      ].join("\n"),
    );
    const drift = runUpdateDeployMatrix(["--check"], {
      matrixPath: matrixCopy,
      indexPath: indexCopy,
    });
    assert.equal(drift.ok, false);
    const sync = runUpdateDeployMatrix([], { matrixPath: matrixCopy, indexPath: indexCopy });
    assert.equal(sync.ok, true);
    assert.ok(
      readFileSync(indexCopy, "utf8").includes(
        "| Google ADK | Runtime-child verified | `native` | Not yet | Scope |",
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

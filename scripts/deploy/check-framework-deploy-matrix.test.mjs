import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  DEFAULT_MATRIX_PATH,
  loadMatrixSpec,
  runMatrixCli,
} from "./check-framework-deploy-matrix.mjs";

test("deploy-matrix spec lists every documented framework and refuses unverified live runs", async () => {
  const spec = loadMatrixSpec(DEFAULT_MATRIX_PATH);
  assert.ok(Array.isArray(spec.frameworks) && spec.frameworks.length >= 9);

  const outDir = mkdtempSync(path.join(tmpdir(), "deploy-matrix-out-"));
  const resultsPath = path.join(outDir, "results.json");
  try {
    let stdout = "";
    let stderr = "";
    const code = await runMatrixCli(["--dry-run", "--json", "--out", resultsPath], {
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
    });
    assert.equal(code, 0, stderr);
    const written = JSON.parse(readFileSync(resultsPath, "utf8"));
    assert.equal(written.dryRun, true);
    assert.equal(written.frameworks.length, spec.frameworks.length);
    assert.ok(JSON.parse(stdout).frameworks.some((fw) => fw.id === "langgraph"));
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("live mode fails closed (exit 1) when a framework has no established live deployment proof", async () => {
  const outDir = mkdtempSync(path.join(tmpdir(), "deploy-matrix-live-"));
  try {
    const code = await runMatrixCli(["--framework", "crewai", "--json"], {
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(code, 1);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

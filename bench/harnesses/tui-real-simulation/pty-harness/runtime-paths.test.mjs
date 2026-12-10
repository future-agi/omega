import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  TUI_SIM_PROGRAM_DIR,
  TUI_SIM_REPOSITORY_ROOT,
  tuiSimulationArtifactPath,
  tuiSimulationOutputRoot,
  tuiSimulationRunsDir,
  tuiSimulationWorkspaceDir,
} from "./runtime-paths.mjs";

test("runtime output defaults outside the source tree", () => {
  const root = resolve(TUI_SIM_REPOSITORY_ROOT, ".omega", "experiments", "tui-real-simulation");

  assert.equal(tuiSimulationOutputRoot({}), root);
  assert.equal(tuiSimulationRunsDir({}), resolve(root, "runs"));
  assert.equal(tuiSimulationWorkspaceDir({}), resolve(root, "workspaces"));
  assert.equal(tuiSimulationArtifactPath("report.html", {}), resolve(root, "report.html"));
});

test("runtime output root remains configurable", () => {
  const root = resolve("custom-tui-output");
  const env = { TUI_SIM_OUTPUT_ROOT: root };

  assert.equal(tuiSimulationOutputRoot(env), root);
  assert.equal(tuiSimulationRunsDir(env), resolve(root, "runs"));
  assert.equal(tuiSimulationWorkspaceDir(env), resolve(root, "workspaces"));
});

test("production harness entrypoints do not restore source-tree output defaults", () => {
  const harnessDir = resolve(TUI_SIM_PROGRAM_DIR, "pty-harness");
  const sources = readdirSync(harnessDir).filter(
    (name) => (name.endsWith(".mjs") || name.endsWith(".sh")) && !name.endsWith(".test.mjs"),
  );

  for (const name of sources) {
    const source = readFileSync(resolve(harnessDir, name), "utf8");
    assert.doesNotMatch(source, /resolve\(programDir, ["'](?:runs|workspaces)["']\)/u, name);
    assert.doesNotMatch(source, /--runs-dir\s+runs(?:\s|$)/u, name);
    assert.doesNotMatch(source, /CAMPAIGN_RUNS_DIR:-runs/u, name);
  }
});

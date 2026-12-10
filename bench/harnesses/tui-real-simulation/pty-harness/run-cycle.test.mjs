import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const runCycle = resolve(import.meta.dirname, "run-cycle.mjs");

function cycleFixture(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const corpusPath = resolve(root, "corpus.json");
  const specPath = resolve(root, "spec.json");
  const tasks = Array.from({ length: 4 }, (_, index) => ({
    id: `cycle-fixture-task-${index}`,
    family: "fixture",
    category: "research",
    prompt: `Return public cycle fixture observation ${index}.`,
  }));
  writeFileSync(corpusPath, `${JSON.stringify(tasks, null, 2)}\n`);
  writeFileSync(specPath, `${JSON.stringify(tasks, null, 2)}\n`);
  return { root, corpusPath, specPath };
}

function writeFakeNode(root, source) {
  const binDir = resolve(root, "bin");
  const nodePath = resolve(binDir, "node");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(nodePath, source);
  chmodSync(nodePath, 0o755);
  return binDir;
}

function baseArgs(fixture, label) {
  return [
    runCycle,
    "--corpus",
    fixture.corpusPath,
    "--label",
    label,
    "--backend",
    "codex",
    "--no-readiness",
    "--no-preflight",
  ];
}

test("cycle lock contention does not mutate the requested run directory", () => {
  const fixture = cycleFixture("omega-cycle-lock-order-");
  try {
    const runDir = resolve(fixture.root, "runs", "blocked");
    const lockDir = resolve(fixture.root, "active.lock");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(resolve(lockDir, "owner.json"), `${JSON.stringify({
      token: "active-owner",
      pid: process.pid,
      runDir: resolve(fixture.root, "other-run"),
      startedAt: new Date().toISOString(),
    })}\n`);

    const run = spawnSync(process.execPath, [
      ...baseArgs(fixture, "blocked"),
      "--spec",
      fixture.specPath,
      "--lock-path",
      lockDir,
    ], {
      encoding: "utf8",
      env: {
        ...process.env,
        OMEGA_BIN: "/usr/bin/true",
        TUI_SIM_RUN_DIR: runDir,
      },
    });

    assert.equal(run.status, 1, run.stderr || run.stdout);
    assert.equal(JSON.parse(run.stdout).status, "blocked-concurrent-run");
    assert.equal(existsSync(runDir), false);
    assert.equal(existsSync(lockDir), true);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("runs-dir controls the run location, campaign ledger, and batch environment", () => {
  const fixture = cycleFixture("omega-cycle-runs-dir-");
  try {
    const historyDir = resolve(fixture.root, "campaign-runs");
    const callsPath = resolve(fixture.root, "node-calls.tsv");
    const fakeBin = writeFakeNode(fixture.root, [
      "#!/bin/sh",
      "set -eu",
      "{",
      "  printf 'call'",
      "  for arg in \"$@\"; do printf '\\t%s' \"$arg\"; done",
      "  printf '\\n'",
      "} >> \"$FAKE_NODE_CALLS\"",
      "case \"$1\" in",
      "  *batch-drive.mjs)",
      "    printf 'env\\t%s\\t%s\\n' \"$TUI_SIM_RUN_DIR\" \"$TUI_SIM_RUNS_DIR\" >> \"$FAKE_NODE_CALLS\"",
      "    printf '%s\\n' '{\"status\":\"deferred\",\"results\":[]}'",
      "    ;;",
      "  *) exit 90 ;;",
      "esac",
    ].join("\n"));

    const run = spawnSync(process.execPath, [
      ...baseArgs(fixture, "same-history"),
      "--runs-dir",
      historyDir,
      "--skip-attempted",
    ], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        FAKE_NODE_CALLS: callsPath,
        OMEGA_BIN: "/usr/bin/true",
      },
    });

    assert.equal(run.status, 1, run.stderr || run.stdout);
    const cycle = JSON.parse(readFileSync(resolve(historyDir, "same-history", "cycle.json"), "utf8"));
    const lines = readFileSync(callsPath, "utf8").trim().split("\n");
    const batchEnvironment = lines.find((line) => line.startsWith("env\t"));

    assert.equal(cycle.runDir, resolve(historyDir, "same-history"));
    assert.equal(cycle.runsDir, historyDir);
    assert.equal(cycle.status, "deferred");
    assert.equal(cycle.selected.length, 4);
    assert.equal(cycle.campaignLedger.exactBatchSize, 4);
    assert.equal(lines.some((line) => line.includes("select-batch.mjs")), false);
    assert.equal(existsSync(resolve(historyDir, ".private", "campaign.sqlite")), true);
    assert.equal(batchEnvironment, `env\t${cycle.runDir}\t${historyDir}`);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("cycle release preserves a lock whose ownership changed", () => {
  const fixture = cycleFixture("omega-cycle-lock-owner-");
  try {
    const runDir = resolve(fixture.root, "runs", "ownership");
    const lockDir = resolve(fixture.root, "ownership.lock");
    const fakeBin = writeFakeNode(fixture.root, [
      "#!/bin/sh",
      "set -eu",
      "printf '%s\\n' '{\"token\":\"replacement-owner\",\"pid\":1,\"startedAt\":\"replacement\"}' > \"$CYCLE_LOCK_PATH/owner.json\"",
      "printf '%s\\n' '{\"status\":\"completed\",\"results\":[]}'",
    ].join("\n"));

    const run = spawnSync(process.execPath, [
      ...baseArgs(fixture, "ownership"),
      "--spec",
      fixture.specPath,
      "--lock-path",
      lockDir,
    ], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        CYCLE_LOCK_PATH: lockDir,
        OMEGA_BIN: "/usr/bin/true",
        TUI_SIM_RUN_DIR: runDir,
      },
    });

    assert.notEqual(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stderr, /lock release refused/u);
    assert.equal(existsSync(lockDir), true);
    assert.equal(JSON.parse(readFileSync(resolve(lockDir, "owner.json"), "utf8")).token, "replacement-owner");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a nonzero batch child makes the cycle fail instead of reporting completed", () => {
  const fixture = cycleFixture("omega-cycle-child-failure-");
  try {
    const runDir = resolve(fixture.root, "runs", "child-failure");
    const fakeBin = writeFakeNode(fixture.root, [
      "#!/bin/sh",
      "printf '%s\\n' '{\"status\":\"completed\",\"results\":[]}'",
      "exit 7",
    ].join("\n"));

    const run = spawnSync(process.execPath, [
      ...baseArgs(fixture, "child-failure"),
      "--spec",
      fixture.specPath,
      "--allow-concurrent",
    ], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        OMEGA_BIN: "/usr/bin/true",
        TUI_SIM_RUN_DIR: runDir,
      },
    });

    assert.equal(run.status, 1, run.stderr || run.stdout);
    const cycle = JSON.parse(readFileSync(resolve(runDir, "cycle.json"), "utf8"));
    assert.equal(cycle.status, "batch-failed");
    assert.equal(cycle.batchExecution.status, 7);
    assert.notEqual(cycle.status, "completed");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("force may continue after a nonzero preflight child but cannot mark the cycle completed", () => {
  const fixture = cycleFixture("omega-cycle-preflight-failure-");
  try {
    const runDir = resolve(fixture.root, "runs", "preflight-failure");
    const fakeBin = writeFakeNode(fixture.root, [
      "#!/bin/sh",
      "case \"$1\" in",
      "  *preflight-backend.mjs)",
      "    printf '%s\\n' '{\"ok\":true}'",
      "    exit 7",
      "    ;;",
      "  *batch-drive.mjs)",
      "    printf '%s\\n' '{\"status\":\"completed\",\"results\":[]}'",
      "    ;;",
      "  *) exit 90 ;;",
      "esac",
    ].join("\n"));

    const run = spawnSync(process.execPath, [
      runCycle,
      "--corpus",
      fixture.corpusPath,
      "--spec",
      fixture.specPath,
      "--label",
      "preflight-failure",
      "--backend",
      "codex",
      "--no-readiness",
      "--force",
      "--allow-concurrent",
    ], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        OMEGA_BIN: "/usr/bin/true",
        TUI_SIM_RUN_DIR: runDir,
      },
    });

    assert.equal(run.status, 1, run.stderr || run.stdout);
    const cycle = JSON.parse(readFileSync(resolve(runDir, "cycle.json"), "utf8"));
    assert.equal(cycle.status, "preflight-failed-after-force");
    assert.equal(cycle.preflightExecution.status, 7);
    assert.equal(cycle.campaign.preflight_failed, true);
    assert.equal(cycle.campaign.accepted, false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

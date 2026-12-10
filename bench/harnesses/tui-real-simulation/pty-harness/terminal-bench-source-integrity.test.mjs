import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  REAL_TEN_TRIAL_CANDIDATE_IDS,
  TERMINAL_BENCH_CANONICAL_LOCK_SHA256,
  TERMINAL_BENCH_CANONICAL_RECORD_COUNT,
  TERMINAL_BENCH_SOURCE_INTEGRITY_HELP,
  loadCanonicalTerminalBenchSourceLock,
  parseTerminalBenchSourceIntegrityCli,
  verifyTerminalBenchSourceIntegrity,
  writeTerminalBenchSourceIntegrityReceipt,
} from "./terminal-bench-source-integrity.mjs";

const here = new URL(".", import.meta.url).pathname;
const PINNED_LOCK_PATH = resolve(here, "source-locks", "terminal-bench-2-1.lock.json");
const LOCAL_DATASET_ROOT = resolve(here, "..", "..", "..", "..", "..", "terminal-bench-2-1");
const CURRENT_QUARANTINE = ["install-windows-3.11"];

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function materialHash(taskDir) {
  const files = ["instruction.md", "task.toml", "tests/test.sh"];
  return sha256(files.map((file) => `${file}\n${sha256(readFileSync(join(taskDir, file)))}\n`).join(""));
}

function makeTask(root, id, marker = id) {
  const taskDir = join(root, id);
  mkdirSync(join(taskDir, "tests"), { recursive: true });
  writeFileSync(join(taskDir, "instruction.md"), `PRIVATE PROMPT ${marker}\n`);
  writeFileSync(join(taskDir, "task.toml"), `[verifier]\ntimeout_sec = 30\n[agent]\ntimeout_sec = 30\n[environment]\ndocker_image = "example/${id}:latest"\n`);
  writeFileSync(join(taskDir, "tests", "test.sh"), "#!/bin/sh\nexit 0\n");
  mkdirSync(join(taskDir, "solution"));
  writeFileSync(join(taskDir, "solution", "solve.sh"), `PRIVATE SOLUTION ${marker}\n`);
  return taskDir;
}

function makeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "tb21-integrity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const datasetRoot = join(root, "dataset");
  mkdirSync(datasetRoot);
  const hashes = {};
  for (const id of REAL_TEN_TRIAL_CANDIDATE_IDS) {
    const taskDir = makeTask(datasetRoot, id);
    hashes[id] = materialHash(taskDir);
  }
  const mismatched = makeTask(datasetRoot, "install-windows-3.11", "before-drift");
  hashes["install-windows-3.11"] = materialHash(mismatched);
  writeFileSync(join(mismatched, "tests", "test.sh"), "#!/bin/sh\necho drift\n");
  const lockPath = join(root, "terminal-bench-2-1.lock.json");
  writeFileSync(lockPath, `${JSON.stringify({
    dataset: "fixture/terminal-bench",
    version: "2.1",
    path: "dataset",
    records: Object.keys(hashes).length,
    tasks: hashes,
  }, null, 2)}\n`);
  return { datasetRoot, lockPath, hashes };
}

test("fails closed unless every source mismatch is exactly quarantined", (t) => {
  const fixture = makeFixture(t);
  assert.throws(
    () => verifyTerminalBenchSourceIntegrity({ lockPath: fixture.lockPath, datasetRoot: fixture.datasetRoot }),
    /unquarantined-mismatch=install-windows-3\.11/u,
  );
  assert.throws(
    () => verifyTerminalBenchSourceIntegrity({
      lockPath: fixture.lockPath,
      datasetRoot: fixture.datasetRoot,
      quarantineIds: ["cobol-modernization"],
    }),
    /lock-matched=cobol-modernization/u,
  );
  assert.throws(
    () => verifyTerminalBenchSourceIntegrity({
      lockPath: fixture.lockPath,
      datasetRoot: fixture.datasetRoot,
      quarantineIds: ["not-a-task", "install-windows-3.11"],
    }),
    /nonexistent=not-a-task/u,
  );
});

test("writes a deterministic, content-safe source-evidence receipt for the real ten-trial shape", (t) => {
  const fixture = makeFixture(t);
  const receipt = verifyTerminalBenchSourceIntegrity({
    lockPath: fixture.lockPath,
    datasetRoot: fixture.datasetRoot,
    quarantineIds: ["install-windows-3.11"],
    selectedTaskIds: REAL_TEN_TRIAL_CANDIDATE_IDS,
  });
  assert.equal(receipt.verifiedCount, 10);
  assert.deepEqual(receipt.selectedTaskIds, REAL_TEN_TRIAL_CANDIDATE_IDS);
  assert.deepEqual(
    receipt.selectedTasks,
    REAL_TEN_TRIAL_CANDIDATE_IDS.map((id) => ({ id, contentSha256: fixture.hashes[id] })),
  );
  assert.equal(receipt.lock.file, "terminal-bench-2-1.lock.json");
  assert.ok(!JSON.stringify(receipt).includes(fixture.lockPath));
  assert.deepEqual(receipt.quarantined.map((entry) => entry.id), ["install-windows-3.11"]);
  assert.equal(receipt.quarantined[0].reason, "content-hash-mismatch");
  assert.equal(receipt.quarantined[0].expectedHash, fixture.hashes["install-windows-3.11"]);
  assert.notEqual(receipt.quarantined[0].actualHash, fixture.hashes["install-windows-3.11"]);
  assert.ok(!JSON.stringify(receipt).includes("PRIVATE PROMPT"));
  assert.ok(!JSON.stringify(receipt).includes("PRIVATE SOLUTION"));

  const outputPath = join(resolve(fixture.lockPath, ".."), "receipt.json");
  writeTerminalBenchSourceIntegrityReceipt(receipt, outputPath);
  assert.equal(readFileSync(outputPath, "utf8"), `${JSON.stringify(receipt, null, 2)}\n`);
  assert.throws(
    () => verifyTerminalBenchSourceIntegrity({
      lockPath: fixture.lockPath,
      datasetRoot: fixture.datasetRoot,
      quarantineIds: ["install-windows-3.11"],
      selectedTaskIds: [...REAL_TEN_TRIAL_CANDIDATE_IDS.slice(0, 9), "install-windows-3.11"],
    }),
    /must be lock-verified and not quarantined/u,
  );
});

test("the canonical pinned lock remains bound to the expected source records", () => {
  const canonical = loadCanonicalTerminalBenchSourceLock();
  assert.equal(canonical.sha256, TERMINAL_BENCH_CANONICAL_LOCK_SHA256);
  assert.equal(canonical.lock.records, TERMINAL_BENCH_CANONICAL_RECORD_COUNT);
  assert.equal(Object.keys(canonical.lock.tasks).length, TERMINAL_BENCH_CANONICAL_RECORD_COUNT);
  assert.equal(REAL_TEN_TRIAL_CANDIDATE_IDS.length, 10);
  assert.ok(REAL_TEN_TRIAL_CANDIDATE_IDS.every((id) => /^[a-f0-9]{64}$/u.test(canonical.lock.tasks[id] ?? "")));
});

test("the local Terminal-Bench checkout records the current explicit 88/89 quarantine case", {
  skip: !existsSync(LOCAL_DATASET_ROOT),
}, () => {
  assert.throws(
    () => verifyTerminalBenchSourceIntegrity({ lockPath: PINNED_LOCK_PATH, datasetRoot: LOCAL_DATASET_ROOT }),
    /unquarantined-mismatch=install-windows-3\.11/u,
  );
  const receipt = verifyTerminalBenchSourceIntegrity({
    lockPath: PINNED_LOCK_PATH,
    datasetRoot: LOCAL_DATASET_ROOT,
    quarantineIds: CURRENT_QUARANTINE,
    selectedTaskIds: REAL_TEN_TRIAL_CANDIDATE_IDS,
  });
  assert.equal(receipt.verifiedCount, 88);
  assert.deepEqual(receipt.quarantined.map(({ id }) => id), CURRENT_QUARANTINE);
  assert.deepEqual(receipt.selectedTaskIds, REAL_TEN_TRIAL_CANDIDATE_IDS);
  assert.equal(receipt.selectedTasks.length, 10);
  assert.ok(receipt.selectedTasks.every(({ contentSha256 }) => /^[a-f0-9]{64}$/u.test(contentSha256)));
});

test("release source preflight rejects lock and dataset-root overrides", () => {
  assert.throws(
    () => parseTerminalBenchSourceIntegrityCli(["--release", "--lock", "/tmp/lock.json"]),
    /release mode rejects --lock overrides/u,
  );
  assert.throws(
    () => parseTerminalBenchSourceIntegrityCli(["--release", "--dataset-root", "/tmp/tasks"]),
    /release mode rejects --dataset-root overrides/u,
  );
  assert.throws(
    () => verifyTerminalBenchSourceIntegrity({
      release: true,
      env: { TUI_SIM_TERMINAL_BENCH_ROOT: "/tmp/tasks" },
    }),
    /release mode rejects TUI_SIM_TERMINAL_BENCH_ROOT overrides/u,
  );
});

test("CLI help documents the source-evidence boundary and exact quarantine", () => {
  assert.match(TERMINAL_BENCH_SOURCE_INTEGRITY_HELP, /source-integrity evidence only/u);
  assert.match(TERMINAL_BENCH_SOURCE_INTEGRITY_HELP, /--quarantine/u);
  const run = spawnSync(process.execPath, ["terminal-bench-source-integrity.mjs", "--help"], {
    cwd: here,
    encoding: "utf8",
  });
  assert.equal(run.status, 0);
  assert.match(run.stdout, /exact comma-separated mismatch task IDs/iu);
});

test("CLI and environment accept only the explicit current quarantine", (t) => {
  const fixture = makeFixture(t);
  const selected = REAL_TEN_TRIAL_CANDIDATE_IDS.join(",");
  const fromEnvironment = verifyTerminalBenchSourceIntegrity({
    lockPath: fixture.lockPath,
    datasetRoot: fixture.datasetRoot,
    env: {
      TUI_SIM_TERMINAL_BENCH_QUARANTINE: "install-windows-3.11",
      TUI_SIM_TERMINAL_BENCH_SELECTED_TASKS: selected,
    },
  });
  assert.equal(fromEnvironment.verifiedCount, 10);

  const environmentRun = spawnSync(process.execPath, [
    "terminal-bench-source-integrity.mjs",
    "--lock", fixture.lockPath,
    "--dataset-root", fixture.datasetRoot,
  ], {
    cwd: here,
    encoding: "utf8",
    env: {
      ...process.env,
      TUI_SIM_TERMINAL_BENCH_QUARANTINE: "install-windows-3.11",
      TUI_SIM_TERMINAL_BENCH_SELECTED_TASKS: selected,
    },
  });
  assert.equal(environmentRun.status, 0, environmentRun.stderr);
  assert.deepEqual(JSON.parse(environmentRun.stdout).selectedTaskIds, REAL_TEN_TRIAL_CANDIDATE_IDS);

  const outputPath = join(resolve(fixture.lockPath, ".."), "cli-receipt.json");
  const run = spawnSync(process.execPath, [
    "terminal-bench-source-integrity.mjs",
    "--lock", fixture.lockPath,
    "--dataset-root", fixture.datasetRoot,
    "--quarantine", "install-windows-3.11",
    "--selected", selected,
    "--out", outputPath,
  ], { cwd: here, encoding: "utf8", env: { ...process.env } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).selectedTaskIds, REAL_TEN_TRIAL_CANDIDATE_IDS);
  assert.equal(JSON.parse(readFileSync(outputPath, "utf8")).verifiedCount, 10);
});

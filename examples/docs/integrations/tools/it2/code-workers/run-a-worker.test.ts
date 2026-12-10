// A coding CLI run as a worker: the manifest's defaults become the profile, the task arrives on
// stdin, the worker edits the repository inside the sandbox root, and a variable in the parent's
// environment does not reach it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "./run-a-worker.ts";

test("the worker fixes the file and sees none of the parent's environment", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  process.env.UPSTREAM_TOKEN = "placeholder-token";
  t.after(() => {
    delete process.env.UPSTREAM_TOKEN;
  });
  const { manifest, profile, result } = await main();

  assert.equal(result.status, "succeeded");
  assert.equal(manifest.runtimeKind, "code_worker");
  assert.equal(manifest.taskDelivery, "stdin");
  assert.equal(profile.command, "/bin/sh");
  assert.equal(profile.timeoutMs, 60_000);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "status: succeeded, exit code 0",
    "worker got: Fix the typo in greet.sh.\nworker: fixed the typo in greet.sh\nworker: UPSTREAM_TOKEN is not visible",
    'greet.sh now: echo "Hello, $1"'
  ]);
});

const CLI = fileURLToPath(new URL("../../../../../../packages/code-worker-adapter/dist/cli.js", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./typo-fixer.manifest.json", import.meta.url));
const EVIDENCE = [
  "--delegated-work-record-id", "dw-trial-1",
  "--worker-pool-record-id", "pool-1",
  "--worker-pool-status", "ready",
  "--worker-pool-eval-record-id", "pool-eval-1",
  "--worker-pool-eval-status", "passed"
];
const kit = (args: string[], cwd?: string) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", ...(cwd ? { cwd } : {}) });
const withoutTime = (manifest: Record<string, unknown>) => {
  const { createdAt: _createdAt, fingerprint: _fingerprint, ...rest } = manifest;
  return rest;
};

test("the kit's manifest command saves the manifest the page's run commands score", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "omega-kit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const saved = kit(
    ["manifest", "--adapter-id", "typo-fixer", "--name", "Typo fixer", "--command", "/bin/sh",
      "--arg", "typo-worker.sh", "--out", "typo-fixer.manifest.json"],
    dir
  );
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(saved.stdout, "Code worker adapter manifest: typo-fixer\nmanifest: typo-fixer.manifest.json\n");
  const written = JSON.parse(await readFile(join(dir, "typo-fixer.manifest.json"), "utf8"));
  const fixture = JSON.parse(await readFile(FIXTURE, "utf8"));
  assert.deepEqual(withoutTime(written), withoutTime(fixture), "the fixture is what the command saves");
  assert.equal(written.runtimeKind, "code_worker");
  assert.equal(written.timeoutMs, undefined, "the manifest command has no timeout flag");

  const failed = kit(["run", "typo-fixer.manifest.json"], dir);
  assert.equal(failed.status, 1, "no evidence: exit 1");
  assert.equal(failed.stdout, "Code worker adapter kit: failed\nAdapter: typo-fixer\nReady: no\n");
  const passed = kit(["run", "typo-fixer.manifest.json", ...EVIDENCE], dir);
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(passed.stdout, "Code worker adapter kit: passed\nAdapter: typo-fixer\nReady: yes\n");
});

test("without evidence the three evidence gates fail; --allow-failed only changes the exit code", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "omega-kit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const allowed = kit(["run", FIXTURE, "--allow-failed", "--out", "kit.json"], dir);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout, "Code worker adapter kit: failed\nAdapter: typo-fixer\nReady: no\nresult: kit.json\n");
  const result = JSON.parse(await readFile(join(dir, "kit.json"), "utf8"));
  const failedGates = result.gates.filter((gate: { status: string }) => gate.status === "failed");
  assert.deepEqual(failedGates.map((gate: { id: string }) => gate.id), [
    "delegated_work_execution", "worker_pool_receipt", "worker_pool_eval"
  ]);
  // No subcommand name means run.
  const bare = kit([FIXTURE, ...EVIDENCE]);
  assert.equal(bare.status, 0, bare.stderr);
  assert.match(bare.stdout, /^Code worker adapter kit: passed\n/);
});

test("the kit's terminal-profile command prints repeatable ids for a fixed --generated-at", () => {
  const run = () =>
    spawnSync(
      process.execPath,
      [
        "packages/code-worker-adapter/dist/cli.js",
        "terminal-profile",
        "--command", "my-coding-cli",
        "--arg", "--interactive",
        "--generated-at", "2026-09-01T00:00:00.000Z"
      ],
      { encoding: "utf8" }
    );
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^Terminal worker profile: terminal-worker-profile-[0-9a-f]{16}\nRuntime: worker-runtime-[0-9a-f]{16}\nAdapter: worker-adapter-[0-9a-f]{16}\n$/);
  assert.equal(run().stdout, first.stdout);
});

// "Admit delegated workers": the page's commands (admit-delegated-workers.sh) against the built CLI.
// A working worker passes all seven gates, is given the real task, and leaves a captured patch. A
// worker that exits non-zero fails two gates, and the guard never starts the work run. The CLI fills
// in the code-worker defaults of a short manifest, and refuses a manifest carrying a redaction secret.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createProject, main as check, runCommands } from "./admit-delegated-workers-check.ts";
import { readStoreFileSync } from "../../../../../scripts/lib/store-text.mjs";

const GATES = [
  "manifest",
  "lane_policy",
  "redaction",
  "delegated_work_execution",
  "worker_pool_receipt",
  "worker_pool_eval",
  "no_forbidden_substrings"
];

test("steps 1 to 4: an admitted worker passes seven gates and then gets the real task", (t) => {
  const dir = createProject();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = runCommands(dir);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /^Code worker adapter admission: passed adapter=\S+ pool=ready eval=passed$/m);
  assert.deepEqual(result.kit.gates.map((gate) => gate.id), GATES);
  assert.ok(result.kit.gates.every((gate) => gate.status === "passed"));
  assert.equal(result.kit.ready, true);
  assert.ok(result.stdout.includes(GATES.map((id) => `${id} passed`).join("\n")), "step 3 prints each gate");

  const kinds = result.records.map((record) => record.kind);
  assert.deepEqual(kinds, [
    "delegated_work_session",
    "worker_supervisor_pool_receipt",
    "worker_supervisor_pool_eval",
    "delegated_work_session",
    "worker_patch_capture"
  ]);
  const patch = result.records.at(-1)!;
  assert.deepEqual(patch.artifact.files?.map((f) => [f.path, f.insertions, f.deletions]), [["greet.sh", 1, 1]]);
  assert.equal(result.greet, 'echo "Hello, $1"');

  const sessions = readStoreFileSync(join(dir, ".omega", "subagent-sessions.json"));
  assert.ok(sessions.includes("Admission trial: say hello and change nothing."), "the trial task reached the worker");
  assert.ok(sessions.includes("worker got: Fix the typo in greet.sh"), "the real task went to the worker's stdin");
});

test("step 1: the CLI fills in the code-worker defaults of a short manifest", (t) => {
  const dir = createProject();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { kit } = runCommands(dir);
  const manifest = (kit as unknown as { manifest: Record<string, unknown> }).manifest;
  assert.equal(manifest.protocol, "omega-delegated-worker-adapter-manifest/v0");
  assert.equal(manifest.runtimeKind, "code_worker");
  assert.equal(manifest.mode, "single_command");
  assert.equal(manifest.taskDelivery, "stdin");
  assert.deepEqual(manifest.roles, ["implementer"]);
  assert.deepEqual(manifest.capabilityRefs, ["code_edit", "shell"]);
  assert.equal(typeof manifest.adapterId, "string");
});

test("a worker that exits non-zero fails admission, and the guard never starts the work run", (t) => {
  const dir = createProject();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = runCommands(dir, { WORKER_EXIT: "3" });
  assert.equal(result.exitCode, 1);
  assert.match(result.stdout, /^Code worker adapter admission: failed /m);
  assert.deepEqual(
    result.kit.gates.filter((gate) => gate.status !== "passed").map((gate) => [gate.id, gate.status]),
    [["worker_pool_receipt", "failed"], ["worker_pool_eval", "failed"]]
  );
  assert.equal(result.kit.ready, false);
  assert.ok(!result.records.some((record) => record.kind === "worker_patch_capture"), "no work run");
  assert.ok(!result.stdout.includes("Delegated-work artifact:"), "delegated-work run never started");
  assert.equal(result.greet, 'echo "Helo, $1"');
});

test("variation: --redaction-secret refuses a manifest that carries the secret, and saves nothing", (t) => {
  const dir = createProject();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const leaky = { name: "leaky", command: "/bin/sh", args: ["../worker.sh", "--token", "sk-docs-example"] };
  writeFileSync(join(dir, "leaky.manifest.json"), JSON.stringify(leaky));
  const cli = join(dir, "bin", "omega");
  const run = spawnSync(cli, [
    "delegated-work", "code-worker-admit", "leaky.manifest.json",
    "--task", "Admission trial: say hello and change nothing.",
    "--cwd", "repo", "--redaction-secret", "sk-docs-example", "--out", "kit.json"
  ], { cwd: dir, env: { ...process.env, HOME: join(dir, ".home"), OMEGA_NO_UPDATE_CHECK: "1" }, encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Adapter manifest contains a redaction secret; nothing was saved/);
  assert.ok(!run.stderr.includes("sk-docs-example"), "the error never repeats the secret");
  assert.equal(existsSync(join(dir, "kit.json")), false);
  assert.equal(existsSync(join(dir, ".omega", "delegated-worker-adapters.json")), false);
});

test("variation: the trial worker sees a host variable only when --pass-env names it", (t) => {
  const admit = (extra: string[]) => {
    const dir = createProject();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const run = spawnSync(join(dir, "bin", "omega"), [
      "delegated-work", "code-worker-admit", "worker.manifest.json",
      "--task", "Admission trial: say hello and change nothing.",
      "--cwd", "repo", "--out", "kit.json", ...extra
    ], { cwd: dir, env: { ...process.env, HOME: join(dir, ".home"), OMEGA_NO_UPDATE_CHECK: "1", WORKER_EXIT: "3" }, encoding: "utf8" });
    return { status: run.status, ready: (JSON.parse(readFileSync(join(dir, "kit.json"), "utf8")) as { ready: boolean }).ready };
  };
  assert.deepEqual(admit([]), { status: 0, ready: true }, "WORKER_EXIT stays on the host by default");
  assert.deepEqual(admit(["--pass-env", "WORKER_EXIT"]), { status: 1, ready: false }, "--pass-env hands it to the worker");
});

test("check that it works: the page's output", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await check();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "a worker that works",
    "  admission: passed, ready: true",
    "  gates not passed: none",
    "  work run: patch greet.sh +1 -1",
    '  repo/greet.sh: echo "Hello, $1"',
    "a worker that exits 3",
    "  admission: failed, ready: false",
    "  gates not passed: worker_pool_receipt (failed), worker_pool_eval (failed)",
    "  work run: not started",
    '  repo/greet.sh: echo "Helo, $1"'
  ]);
});

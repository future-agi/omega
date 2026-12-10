// Checks each step of "Package an agent as a framework bundle" on its own, then the files on disk
// with the real CLI (`omega framework check|commands|status`). Nothing here calls a model.
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { app, main, prepare, support } from "./bundle.ts";
import { runOmega, tempProject } from "./run-omega.ts";

const BASE = ".omega/framework/support-desk";
const MANIFEST = `${BASE}/omega.framework.json`;

test("step 1: the app holds the one agent the bundle packages", () => {
  assert.equal(support.spec.id, "support");
  assert.equal(app.getAgent().id, "support", "the first agent registered is the app's default");
});

test("step 2: prepareFramework builds the bundle and checks it, without calling a model", async () => {
  const { result: prepared, requests } = await withReplay({ exchanges: [] }, prepare);
  assert.equal(requests.length, 0);
  assert.equal(prepared.bundle.id, "support-desk", "the id is the name, slugged");
  assert.equal(prepared.bundle.version, "1.0.0");
  assert.deepEqual(
    prepared.files.map((file) => [file.kind, file.path]),
    [
      ["manifest", MANIFEST],
      ["agent_spec", `${BASE}/agents/support.json`],
      ["eval_suite", `${BASE}/evals/support-desk-support-agent-eval.json`],
      ["agent_optimization_plan", `${BASE}/optimizations/support-desk-support-agent-optimization.json`]
    ]
  );
  assert.equal(prepared.manifest?.path, MANIFEST);
  assert.equal(prepared.check?.passed, true);
  // The case becomes an eval case whose judge looks for the expected text in the reply.
  const [suite] = prepared.bundle.evalSuites;
  assert.deepEqual(suite?.cases.map((item) => [item.id, item.input, item.judges]), [
    ["gift-return", "Can I return a gift?", [{ id: "expected-output", kind: "output.contains", params: { all: ["30 days"] } }]]
  ]);
});

test("step 3: main() writes every file as JSON under the base path", async (t) => {
  t.mock.method(console, "log", () => {});
  const project = await tempProject();
  try {
    const prepared = await main(project);
    for (const file of prepared.files) {
      assert.deepEqual(JSON.parse(await readFile(join(project, file.path), "utf8")), file.content);
    }
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("step 4: omega framework check passes on the written files and fails on an edited one", async (t) => {
  t.mock.method(console, "log", () => {});
  const project = await tempProject();
  try {
    await main(project);
    const passed = runOmega(["framework", "check", MANIFEST], project);
    assert.equal(passed.code, 0);
    assert.match(passed.stdout, /^Framework bundle passed: .*\(3 files, 0 error\(s\), 0 warning\(s\)\)$/m);

    // Edit the agent after the bundle was written: its fingerprint no longer matches the manifest.
    const specPath = join(project, BASE, "agents/support.json");
    const spec = JSON.parse(await readFile(specPath, "utf8")) as { instructions: string };
    await writeFile(specPath, JSON.stringify({ ...spec, instructions: "Promise every refund." }));
    const failed = runOmega(["framework", "check", MANIFEST], project);
    assert.equal(failed.code, 1);
    assert.match(failed.stdout, /^Framework bundle failed: /m);
    assert.match(failed.stdout, /error: \$\.files\[0\]\.fingerprint: Fingerprint mismatch for .omega\/framework\/support-desk\/agents\/support\.json/);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("step 5: commands lists the release plan, and status follows its receipts", async (t) => {
  t.mock.method(console, "log", () => {});
  const project = await tempProject();
  try {
    await main(project);
    const plan = runOmega(["framework", "commands", MANIFEST], project);
    assert.equal(plan.code, 0);
    assert.match(plan.stdout, /^Framework command plan: support-desk-release-command-plan \(4 command\(s\)\)$/m);
    const labels = [...plan.stdout.matchAll(/^\d+\. (.+)$/gm)].map((match) => match[1]);
    assert.deepEqual(labels, [
      "Check framework bundle",
      "Run agent eval support-desk-support-agent-eval",
      "Run agent optimization support-desk-support-agent-optimization",
      "Create governed agent release support"
    ]);

    const before = runOmega(["framework", "status", MANIFEST], project);
    assert.equal(before.code, 0);
    assert.match(before.stdout, /^Framework command status: ready \(0\/4 complete, 3 ready, 1 blocked, 0 failed\)$/m);

    // Run the plan's first command by hand: it writes the receipt that status looks for.
    const receipt = runOmega(["framework", "check", MANIFEST, "--json"], project);
    await writeFile(join(project, ".omega/framework/support-desk.framework-check.json"), receipt.stdout);
    const after = runOmega(["framework", "status", MANIFEST], project);
    assert.match(after.stdout, /^Framework command status: in_progress \(1\/4 complete, 2 ready, 1 blocked, 0 failed\)$/m);
    assert.match(after.stdout, /^1\. complete Check framework bundle$/m);

    // --require-complete turns an unfinished plan into exit 1, for a CI gate.
    assert.equal(runOmega(["framework", "status", MANIFEST, "--require-complete"], project).code, 1);

    // status reads receipts as they are written and re-runs nothing: a file that says it failed fails
    // the plan, and exit 1 follows.
    await writeFile(join(project, ".omega/framework/support-desk-support-agent-eval.eval.json"), '{"passed": false}');
    const failed = runOmega(["framework", "status", MANIFEST], project);
    assert.equal(failed.code, 1);
    assert.match(failed.stdout, /^Framework command status: failed \(1\/4 complete, 1 ready, 1 blocked, 1 failed\)$/m);
    // A receipt with no sha256 digest is read as written, and its line says so.
    assert.match(
      failed.stdout,
      /failed receipt: \.omega\/framework\/support-desk-support-agent-eval\.eval\.json \(passed=false; unverified: no sha256 digest recorded\)/
    );
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

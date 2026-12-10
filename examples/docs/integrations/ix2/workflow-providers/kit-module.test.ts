// The kit CLI runs a module's export and exits 0 only when the kit is ready; `omega runtime-adapter
// admit` stores the kit's result as runtime-adapter records.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import invoiceBatch, { failing } from "./kit-module.ts";

const run = promisify(execFile);
const MODULE = "./examples/docs/integrations/ix2/workflow-providers/kit-module.ts";
const KIT_CLI = "packages/workflow-runtime-adapter/dist/cli.js";

async function node(args: string[]) {
  try {
    const { stdout } = await run(process.execPath, args, { timeout: 60_000 });
    return { exit: 0, stdout };
  } catch (error) {
    const failed = error as { code: number; stdout: string };
    return { exit: failed.code, stdout: failed.stdout };
  }
}

test("the module's exports are kit results", async () => {
  assert.equal((await invoiceBatch()).ready, true);
  const bad = await failing();
  assert.equal(bad.ready, false);
  assert.equal(bad.report.gates.find((gate) => gate.id === "invocation_succeeded")?.status, "failed");
});

test("the CLI exits 1 for a kit that is not ready, and admit stores a ready one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-workflow-kit-"));
  try {
    const ok = await node(["--import", "tsx", KIT_CLI, "run", MODULE, "--out", join(dir, "kit.json")]);
    assert.equal(ok.exit, 0);
    assert.match(ok.stdout, /^Ready: yes$/m);
    const bad = await node(["--import", "tsx", KIT_CLI, "run", MODULE, "--export", "failing"]);
    assert.equal(bad.exit, 1);
    assert.match(bad.stdout, /^Workflow runtime provider kit: failed$/m);
    const allowed = await node(["--import", "tsx", KIT_CLI, "run", MODULE, "--export", "failing", "--allow-failed"]);
    assert.equal(allowed.exit, 0);

    const store = join(dir, "runtime-adapters.json");
    const admit = await node(["packages/cli/dist/index.js", "runtime-adapter", "admit", join(dir, "kit.json"), "--store", store]);
    assert.equal(admit.exit, 0, admit.stdout);
    assert.match(admit.stdout, /^Runtime adapter admission saved: invoice-batch$/m);
    const records = JSON.parse(await readFile(store, "utf8"));
    assert.equal(records.lifecycle[0].status, "promoted");
    assert.equal(records.invocations.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

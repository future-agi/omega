// The store kept by start.ts holds two waiting approvals that the CLI, in another process, lists and decides.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { omega, tempDir } from "../plumbing.ts";
import { main } from "./start.ts";

test("start.ts leaves two waiting approvals for the CLI", async () => {
  const dir = tempDir("omega-howto-approval-start-");
  try {
    const lines = await main(join(dir, ".omega/workflow-runs.json"));
    assert.equal(lines.length, 2);
    assert.match(lines[0]!, /^2\.4\.0: workflow_run_[\w-]+ waiting$/);
    const listed = omega(dir, ["workflow", "approvals"]);
    assert.equal(listed.status, 0);
    assert.match(listed.stdout, /Approvals: 2/);
    const id = /workflow_run_[\w-]+/.exec(lines[0]!)![0];
    const approved = omega(dir, ["workflow", "approve", id, "--reason", "ok"]);
    assert.equal(approved.status, 0);
    assert.match(approved.stdout, /Status: succeeded/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

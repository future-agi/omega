// The helper gives each example its own root with a repo folder, and a sandbox that runs Node there.
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { node, workspace } from "./workspace.ts";

test("a workspace and a node worker", async (t) => {
  const { root, sandbox } = workspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.ok(existsSync(join(root, "repo")));
  const run = await sandbox.run({ ...node("process.stdout.write('ok')"), cwd: "." });
  assert.equal(run.stdout, "ok");
});

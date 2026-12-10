// SandboxWorkspaceSpec: baseDir, prefix, label and files shape the new workspace, and ownershipScope
// decides who may adopt it later. A different scope is refused; with no scope, the local provider
// records "local".
import assert from "node:assert/strict";
import { access, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { SandboxError, createLocalSandboxProvider, supportsWorkspaceAdoption } from "@omega/core";
import { main } from "./ownership-scope.ts";

test("the spec places, names and seeds the workspace, and the scope gates adoption", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { workspace, refusal, adopted, notes } = await main();
  assert.equal(workspace.label, "ticket-7");
  assert.match(basename(workspace.rootDir), /^ticket-/);
  assert.equal(basename(dirname(workspace.rootDir)), "tenant-a", "created under baseDir");
  assert.equal(refusal, "workspace_recovery_refused");
  assert.equal(adopted.rootDir, workspace.rootDir);
  assert.equal(notes.stdout, "Refund approved.");
  await assert.rejects(access(workspace.rootDir), "destroyWorkspace removed it");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "created:  ticket-7, ticket-..., in tenant-a/",
    "tenant-b: workspace_recovery_refused",
    'tenant-a: adopted, notes.md says "Refund approved."'
  ]);
});

test("without ownershipScope the local provider records the scope \"local\"", async () => {
  const baseDir = await realpath(await mkdtemp(join(tmpdir(), "omega-spec-default-")));
  try {
    const workspace = await createLocalSandboxProvider({ baseDir }).createWorkspace();
    const after = createLocalSandboxProvider({ baseDir });
    assert.ok(supportsWorkspaceAdoption(after));
    await assert.rejects(
      after.adoptWorkspace(workspace, { approvedBaseDir: baseDir, ownershipScope: "tenant-a" }),
      (error: unknown) => error instanceof SandboxError && error.code === "workspace_recovery_refused"
    );
    const adopted = await after.adoptWorkspace(workspace, { approvedBaseDir: baseDir, ownershipScope: "local" });
    assert.equal(adopted.rootDir, workspace.rootDir);
    await after.destroyWorkspace(adopted);
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

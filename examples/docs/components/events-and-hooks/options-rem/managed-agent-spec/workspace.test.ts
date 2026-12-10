// A workspace-bound spec checks the host's stamp on the task: a single-account agent runs only for its
// own account, a per-caller agent for the task's owner, and either only inside its workspace. The
// stamped account reaches the tools as context.userId.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import type { ManagedAgentSpecInput, ManagedTaskExecutionContext } from "@omega/core/harness-os-managed-agents";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { managedTaskContext } from "../../managed-task-fixture.ts";
import { main } from "./workspace.ts";

const roots: string[] = [];
async function newContext(spec: Partial<ManagedAgentSpecInput>, stamp: Record<string, string>) {
  const ctx = await managedTaskContext("Which account is this?", spec);
  roots.push(ctx.workspace.rootDir);
  // The host stamps the caller's account and workspace on the task, and records the caller as its owner.
  const task = { ...ctx.task, ownerAccountId: stamp.workspaceAccountId, metadata: stamp };
  return { ...ctx, task } as ManagedTaskExecutionContext;
}

const turn = (id: string) => [
  replyExchange(MODELS.openai, { id: `${id}a`, toolCalls: [{ id: `call_${id}`, name: "who_am_i", arguments: {} }] }),
  replyExchange(MODELS.openai, { id: `${id}b`, text: "Done." })
];

test("the stamp decides whether the task runs, and whom the tools see", async () => {
  try {
    const { result } = await withReplay({ exchanges: [...turn("1"), ...turn("2")] }, () => main(newContext));
    assert.equal(result.owner, "completed");
    assert.equal(result.otherAccount, "refused: Managed task account authority does not match its workspace-bound agent.");
    assert.equal(result.shared, "completed");
    assert.equal(result.otherWorkspace, "refused: Managed task workspace authority does not match its workspace-bound agent.");
    assert.deepEqual(result.seenBy, ["account-1", "account-2"]);
  } finally {
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
});

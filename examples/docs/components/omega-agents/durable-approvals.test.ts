import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { readOmegaAgentSession } from "@omega/agent-harness/agents";
import { openAgent, propose, review } from "./durable-approvals.ts";
import { inWorkspace } from "./quickstart-replay.ts";
import { MODELS } from "../../_shared/models.ts";

test("the full approval example reopens stored requests and answers a callId-keyed map", async () => {
  await inWorkspace(async (root) => {
    const { result, requests } = await withReplay({
      description: "Suspend a two-write turn, approve one exact write and deny the other",
      exchanges: [
        replyExchange(MODELS.openai, { toolCalls: [
          { id: "allowed", name: "file_write", arguments: { path: "summary.md", content: "Ready." } },
          { id: "denied", name: "file_write", arguments: { path: "other.md", content: "Do not write this." } }
        ] }),
        replyExchange(MODELS.openai, { text: "One write approved; one denied." })
      ]
    }, async () => {
      const pending = await propose(root);
      assert.equal(pending.status, "suspended");
      assert.deepEqual(pending.pendingApproval?.requests.map((request) => request.callId), ["allowed", "denied"]);
      assert.deepEqual((await readdir(root)).sort(), [".omega", "notes.md"]);
      const snapshot = await readOmegaAgentSession(root, "review");
      assert.equal(snapshot?.execution, "suspended");
      const approvalId = snapshot!.pendingApproval!.approvalId;
      // Incomplete, extra, or non-callId keys cannot run even one approved effect.
      for (const decisions of [{ allowed: true }, { allowed: true, denied: false, extra: true }, { file_write: true }]) {
        const agent = await openAgent(root);
        try {
          await assert.rejects(agent.run({ sessionId: "review", resume: { approvalId, decisions } }));
        } finally { await agent.close(); }
        assert.deepEqual((await readdir(root)).sort(), [".omega", "notes.md"]);
      }
      const resumed = await review(root);
      await assert.rejects(review(root), /No suspended approval/);
      return resumed;
    });
    assert.equal(result.status, "completed");
    assert.equal(await readFile(path.join(root, "summary.md"), "utf8"), "Ready.");
    await assert.rejects(readFile(path.join(root, "other.md")), { code: "ENOENT" });
    assert.equal(requests.length, 2, "resume executes the stored turn, then calls the model for the answer");
    assert.equal(JSON.parse(requests[1]!.view.toolResults.find((row) => row.callId === "denied")!.output).approval, "rejected");
  });
});

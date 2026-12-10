import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { readOmegaAgentSession } from "@omega/agent-harness/agents";
import { answer, ask, openAgent } from "./ask-a-person.ts";
import { inWorkspace } from "./quickstart-replay.ts";
import { MODELS } from "../../_shared/models.ts";

test("the ask example suspends with a question and resumes with a validated answer", async () => {
  await inWorkspace(async (root) => {
    const { result, requests } = await withReplay({
      description: "Ask which region to report on, then answer from the host",
      exchanges: [
        replyExchange(MODELS.openai, { toolCalls: [{ id: "q1", name: "omega_ask_region", arguments: {} }] }),
        replyExchange(MODELS.openai, { text: "The report covers the east." })
      ]
    }, async () => {
      const pending = await ask(root);
      assert.equal(pending.status, "suspended");
      const [request] = pending.pendingApproval!.requests;
      assert.equal(request!.callId, "q1");
      assert.equal(request!.ask?.question, "Which region should the report cover?");
      const snapshot = await readOmegaAgentSession(root, "report");
      const approvalId = snapshot!.pendingApproval!.approvalId;
      // A wrong answer is refused before anything runs, and the question stays open.
      const agent = await openAgent(root);
      try {
        await assert.rejects(agent.run({ sessionId: "report", resume: { approvalId, decisions: {}, answers: { q1: { region: "north" } } } }));
      } finally { await agent.close(); }
      assert.equal((await readOmegaAgentSession(root, "report"))?.execution, "suspended");
      return answer(root);
    });
    assert.equal(result.status, "completed");
    assert.equal(requests.length, 2, "the resume runs the stored turn, then calls the model for the answer");
    assert.match(requests[1]!.view.toolResults.find((row) => row.callId === "q1")!.output, /The person chose east/);
    await assert.rejects(readFile(path.join(root, "region.txt")), { code: "ENOENT" });
  });
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { createOmegaAgentMemoryGate } from "@omega/agent-harness/agents";
import { main } from "./memory-grants.ts";
import { inWorkspace } from "./quickstart-replay.ts";
import { MODELS } from "../../_shared/models.ts";

test("the inline grant table writes, recalls with provenance, and revokes the next call", async () => {
  await inWorkspace(async (root) => {
    const note = "End each finding with its source file.";
    const { result, requests } = await withReplay({
      description: "Memory grant table: writer, reader, revoked reader",
      exchanges: [
        replyExchange(MODELS.openai, { toolCalls: [{ id: "remember", name: "memory_remember", arguments: { content: note } }] }),
        replyExchange(MODELS.openai, { text: "Stored." }),
        replyExchange(MODELS.openai, { toolCalls: [{ id: "recall", name: "memory_recall", arguments: { query: "finding" } }] }),
        replyExchange(MODELS.openai, { text: "Found the convention." }),
        replyExchange(MODELS.openai, { toolCalls: [{ id: "revoked", name: "memory_recall", arguments: { query: "finding" } }] }),
        replyExchange(MODELS.openai, { text: "Access denied." })
      ]
    }, () => main(root));
    assert.equal(result.written.status, "completed");
    assert.equal(result.recalled.status, "completed");
    assert.equal(result.revoked.status, "completed");
    assert.equal(JSON.parse(requests[1]!.view.toolResults.at(-1)!.output).stored, true);
    const recalled = JSON.parse(requests[3]!.view.toolResults.at(-1)!.output);
    assert.equal(recalled.scope, "reports");
    assert.equal(recalled.results[0].content, note);
    assert.equal(recalled.results[0].recordedBy, "conventions");
    assert.match(requests[5]!.view.toolResults.at(-1)!.output, /no read grant/);
  });
});

test("grant table rights are independent, scope-specific, denied when absent, and replaceable", () => {
  const gate = createOmegaAgentMemoryGate([
    { sessionId: "writer", scope: "reports", rights: ["write"] }
  ]);
  const check = (sessionId: string, scope: string, right: "read" | "write") => gate.evaluate({ sessionId, scope, right }).allowed;
  assert.equal(check("writer", "reports", "write"), true);
  assert.equal(check("writer", "reports", "read"), false);
  assert.equal(check("writer", "other", "write"), false);
  assert.equal(check("stranger", "reports", "write"), false);
  gate.grant({ sessionId: "writer", scope: "reports", rights: ["read"] });
  assert.equal(check("writer", "reports", "write"), false);
  assert.equal(check("writer", "reports", "read"), true);
});

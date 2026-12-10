// The streamed part of the OpenAI page's MCP section: a streamed run pauses at a remote MCP approval, approveTool decides it,
// the approval round goes out non-streamed, and the answer follows as stream events a UI can show.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./openai-mcp-stream-approve-tool.ts";
import { replies } from "./openai-mcp-stream-replies.ts";

test("openai mcp streamed: approveTool decides the approval, the round is non-streamed and the answer follows as stream events", async () => {
  const { bodies, fetchImpl } = replies();
  const result = await main(fetchImpl);
  assert.deepEqual(result.asked, ["mcp:docs/search"]);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0]!.stream, true);
  assert.notEqual(bodies[1]!.stream, true);
  const input = bodies[1]!.input as Record<string, unknown>[];
  assert.deepEqual(input.filter((item) => item.type === "mcp_approval_response"), [{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: true }]);
  assert.equal(result.content, "Open Settings, then Keys.");
  // The text arrives after the approval, as one delta marked as the approval round.
  const round = result.stream.filter((event) => event.approvalRound).map((event) => event.kind);
  assert.deepEqual(round, ["model.stream.delta", "model.stream.completed"]);
  // A UI shows "waiting for approval" at the approval request and the answer at the delta: the trace orders them so.
  const kinds = result.events.map((event) => event.kind);
  assert.ok(kinds.indexOf("tool.approval.requested") < kinds.indexOf("tool.approval.resolved"));
  assert.ok(kinds.indexOf("tool.approval.resolved") < kinds.indexOf("model.stream.delta"));
});

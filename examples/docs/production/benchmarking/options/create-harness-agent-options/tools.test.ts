// What instructions, extraTools, extraToolsFor and a task's allowedTools put in front of the model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { standInModel } from "../stand-in-model.ts";
import { main } from "./tools.ts";

test("instructions and tools reach the model request; an unknown allowed tool fails the task", async () => {
  const provider = standInModel([{ content: "Order A-100 has shipped." }]);
  const { status, refund, narrowed, unknownTool } = await main(provider);
  const [statusRequest, refundRequest, narrowedRequest] = provider.requests;
  const names = (request: typeof statusRequest) => (request!.tools ?? []).map((t) => t.name);

  // instructions replace the default system prompt (the lean profile adds nothing to it).
  assert.equal(statusRequest!.agent.instructions, "You resolve order tickets. Answer in one sentence.");
  // extraTools are offered on every task, after the built-in toolkit; webSearch: false leaves out web_search.
  assert.ok(names(statusRequest).includes("lookup_order"));
  assert.ok(names(statusRequest).includes("file_write"));
  assert.equal(names(statusRequest).includes("web_search"), false);
  // extraToolsFor adds issue_refund only to tasks whose id starts with refund-.
  assert.equal(names(statusRequest).includes("issue_refund"), false);
  assert.ok(names(refundRequest).includes("issue_refund"));
  // allowedTools narrows the toolkit to exactly those tools, in that order.
  assert.deepEqual(names(narrowedRequest), ["lookup_order", "issue_refund"]);
  assert.deepEqual([status.status, refund.status, narrowed.status], ["completed", "completed", "completed"]);
  // A name the task's toolkit lacks fails the task before any model call.
  assert.equal(unknownTool.status, "failed");
  assert.match(unknownTool.error ?? "", /^composition failed: allowedTools names unknown tool "issue_refund"/);
  assert.equal(provider.requests.length, 3);
});

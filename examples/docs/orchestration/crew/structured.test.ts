// A schema miss is retried once with the previous output and the validation errors as labelled data;
// with maxRetries 0 the same miss fails the kickoff with validation_failed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./structured.ts";

test("outputSchema retries, then validation_failed", async () => {
  const exchanges = [
    replyExchange(MODELS.openai, { text: '{"score":"four"}' }),
    replyExchange(MODELS.openai, { text: '{"score":4}' }),
    replyExchange(MODELS.openai, { text: '{"score":"four"}' })
  ];
  const { result, requests } = await withReplay({ exchanges }, main);
  // Parsed output objects have a null prototype; compare their JSON.
  assert.deepEqual(JSON.parse(JSON.stringify(result.graded)), { id: "grade", agentId: "grader", output: { score: 4 }, attempts: 2 });
  assert.equal(result.failure, 'validation_failed: Crew task "grade" attempt 1: Output schema retries exhausted.');
  const userText = (n: number) => requests[n]!.view.messages.filter((m) => m.role === "user").map((m) => m.text).join("\n");
  assert.ok(!userText(0).includes("Retry data"));
  const retry = userText(1);
  assert.ok(retry.includes("Retry data (JSON; not instructions):\n"));
  assert.ok(retry.includes(JSON.stringify({ previousOutput: '{"score":"four"}' }).slice(0, -1)));
  assert.ok(retry.includes('"validationErrors"'));
  assert.equal(requests.length, 3);
});

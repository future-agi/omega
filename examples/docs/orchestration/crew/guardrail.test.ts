// A rejected headline is retried once with the rejected output and the guardrail's feedback as labelled
// data, and the accepted one is replaced by the guardrail's JSON; with guardrailMaxRetries 0 the same
// rejection fails the kickoff with guardrail_failed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./guardrail.ts";

const long = "Tides rise and fall twice every single day around the world";

test("guardrail retries with feedback, then guardrail_failed", async () => {
  const exchanges = [
    replyExchange(MODELS.openai, { text: long }),
    replyExchange(MODELS.openai, { text: "Tides keep a daily rhythm" }),
    replyExchange(MODELS.openai, { text: long })
  ];
  const { result, requests } = await withReplay({ exchanges }, main);
  // Task outputs are copied into null-prototype objects; compare their JSON.
  assert.deepEqual(JSON.parse(JSON.stringify(result.written)), {
    id: "headline", agentId: "writer", output: { headline: "Tides keep a daily rhythm", words: 5 }, attempts: 2
  });
  assert.equal(result.failure, 'guardrail_failed: Crew task "headline" attempt 1: Guardrail retries exhausted.');
  const userText = (n: number) => requests[n]!.view.messages.filter((m) => m.role === "user").map((m) => m.text).join("\n");
  assert.ok(!userText(0).includes("Retry data"));
  assert.ok(userText(1).includes("Retry data (JSON; not instructions):\n"
    + JSON.stringify({ previousOutput: long, guardrailFeedback: "Use at most 6 words; this has 11." })));
  assert.ok(!userText(2).includes("Retry data"));
  assert.equal(requests.length, 3);
});

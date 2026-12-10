// OpenAI answers 500, so the router sends the same request to Anthropic, and the trace names the
// route that answered and the failure it fell back from.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { failure } from "./recorded-failures.ts";
import { main } from "./router.ts";

test("a failed route falls back to the next one", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const answer = replyExchange(MODELS.anthropic, { text: "Lisbon is the capital of Portugal." });
  const { result, requests } = await withReplay({ exchanges: [failure(500), answer] }, main);
  assert.equal(result.content, "Lisbon is the capital of Portugal.");
  assert.deepEqual(requests.map((r) => r.view.wire), ["responses", "anthropic-messages"]);
  const evidence = JSON.parse(String(log.mock.calls[0]!.arguments[0]).replace("answered by ", ""));
  assert.equal(evidence.routerId, "support-model");
  assert.equal(evidence.providerId, MODELS.anthropic);
  assert.equal(evidence.attempt, 2);
  assert.match(evidence.fallbackFailures[0], /^openai:gpt-4o-mini: Model provider openai:gpt-4o-mini failed: 500/);
});

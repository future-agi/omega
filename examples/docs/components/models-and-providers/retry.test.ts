// Two 429s, then an answer: the wrapper waits 500 ms, then 1000 ms, and the run succeeds on the
// third request. The same wrapper without the replay-safe rule gives up on the first 429.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderFromModel, createRetryingModelProvider, runAgent } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { failure } from "./recorded-failures.ts";
import { main } from "./retry.ts";

test("429, 429, then 200: two retries with doubling waits, then the answer", async (t) => {
  t.mock.method(Math, "random", () => 1);
  const log = t.mock.method(console, "log", () => {});
  const answer = replyExchange(MODELS.openai, { text: "Lisbon is the capital of Portugal." });
  const { result, requests } = await withReplay({ exchanges: [failure(429), failure(429), answer] }, main);
  assert.equal(result.content, "Lisbon is the capital of Portugal.");
  assert.equal(requests.length, 3);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "retry 1 in 500 ms",
    "retry 2 in 1000 ms",
    "Lisbon is the capital of Portugal."
  ]);
});

test("without isAdditionalReplaySafe, a built-in provider's 429 is not retried", async () => {
  await assert.rejects(
    withReplay({ exchanges: [failure(429)] }, () => {
      // Built inside the replay: a provider keeps the fetch it was built with.
      const provider = createRetryingModelProvider(createProviderFromModel(MODELS.openai), { maxRetries: 3 });
      return runAgent({ name: "Helper", instructions: "Hi.", model: provider.id }, "hi", { providers: [provider] });
    }),
    /Model provider openai:gpt-6-luna failed: 429/
  );
});

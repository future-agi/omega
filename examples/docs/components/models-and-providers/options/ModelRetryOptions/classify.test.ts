// With these rules a 503 is retried, a 500 is not transient, and a 502 is transient but not safe to
// resend: each of the last two ends the run on its first attempt.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { failure } from "../../recorded-failures.ts";
import { main } from "./classify.ts";

test("503 is transient and replay-safe: retried", async () => {
  const answer = replyExchange(MODELS.openai, { text: "Lisbon." });
  const { result, requests } = await withReplay({ exchanges: [failure(503), answer] }, main);
  assert.equal(result.content, "Lisbon.");
  assert.equal(requests.length, 2);
});

test("500 is excluded by isTransient: not retried", async () => {
  await assert.rejects(withReplay({ exchanges: [failure(500)] }, main), /failed: 500/);
});

test("502 is transient but not in isAdditionalReplaySafe: not retried", async () => {
  await assert.rejects(withReplay({ exchanges: [failure(502)] }, main), /failed: 502/);
});

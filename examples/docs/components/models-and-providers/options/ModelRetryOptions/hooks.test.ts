// onRetry fires before each wait, sleep does the wait, and onRetryResume fires after it, before the
// next request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { failure } from "../../recorded-failures.ts";
import { main } from "./hooks.ts";

test("each retry is bracketed: the wait is announced, waited by sleep, then the resend", async () => {
  const lines: string[] = [];
  const answer = replyExchange(MODELS.openai, { text: "Lisbon." });
  const started = Date.now();
  const { result } = await withReplay({ exchanges: [failure(429), answer] }, () =>
    main((line) => lines.push(line), async (ms) => { lines.push(`sleep ${ms}`); }));
  assert.equal(result.content, "Lisbon.");
  assert.deepEqual(lines, ["retry 1 in 500 ms", "sleep 500", "retry 1: sending"]);
  assert.ok(Date.now() - started < 400, "the injected sleep returned at once instead of waiting 500 ms");
});

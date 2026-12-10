// The 429 fix: the default retry, given more room, resends a rate-limited call until it is answered; a spent quota
// fails at once, and a 503 is resent too (the tuned options keep the default rule).
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./retry.ts";
import { refusalFixture } from "./vendor-errors.ts";

const ANSWER = "Lisbon is the capital of Portugal.";
const answered = replyExchange(MODELS.openai, { text: ANSWER }, { userIncludes: ["capital of Portugal"] });

test("a call rate-limited four times (one more than the default's three retries) is still answered", async () => {
  const limited = refusalFixture("rate-limit").exchanges;
  const fixture: ReplayFixture = { exchanges: [...limited, ...limited, ...limited, ...limited, answered] };
  const { result, requests } = await withReplay(fixture, () => main());
  assert.equal(result, ANSWER);
  assert.equal(requests.length, 5);
});

test("a spent quota is not resent: the run fails on the first 429", async () => {
  const { requests } = await withReplay(refusalFixture("quota"), async () => {
    await assert.rejects(main(), /failed: 429 .*insufficient_quota/);
  });
  assert.equal(requests.length, 1);
});

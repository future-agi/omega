// Task guardrail -> returnWithProof: the first answer is too long, the second attempt's prompt carries
// the failed check's evidence, and the run stops at the first answer that passes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main, underFortyWords } from "./guardrail.ts";

const MODEL = "openai:gpt-4o-mini";
const LONG = Array.from({ length: 45 }, (_, i) => `word${i}`).join(" ");
const SHORT = "Version 2.4 fixes the upload retry loop and adds CSV export.";

test("the second attempt sees why the first failed, and passes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const exchanges = [
    replyExchange(MODEL, { id: "01", text: LONG }),
    replyExchange(MODEL, { id: "02", text: SHORT }, {
      userIncludes: ["Fix this: The summary has 45 words; the limit is 40."]
    })
  ];
  const { result: gated, requests } = await withReplay({ exchanges }, main);

  assert.equal(requests.length, 2);
  assert.equal(gated.proven, true);
  assert.equal(gated.attempts, 2);
  assert.equal(gated.value, SHORT);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["proven=true after 2 attempt(s): 11 words"]
  ]);
});

test("after maxAttempts failures the last value comes back unproven", async (t) => {
  t.mock.method(console, "log", () => {});
  const exchanges = [1, 2, 3].map((n) => replyExchange(MODEL, { id: `0${n}`, text: LONG }));
  const { result: gated } = await withReplay({ exchanges }, main);
  assert.equal(gated.proven, false);
  assert.equal(gated.attempts, 3);
  assert.equal(gated.evidence, "The summary has 45 words; the limit is 40.");
  assert.equal((await underFortyWords(SHORT)).proven, true);
});

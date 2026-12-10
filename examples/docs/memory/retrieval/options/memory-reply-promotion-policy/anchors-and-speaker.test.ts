// One leading ask carries its reply by default; two with `anchors: 2`; the same-speaker reply is
// refused under `requireSpeakerChange`; `anchors: 0` changes nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./anchors-and-speaker.ts";

test("MemoryReplyPromotionPolicy bounds the asks and can require a speaker change", (t) => {
  t.mock.method(console, "log", () => {});
  const orders = main();
  assert.equal(orders["defaults"], "ask-region reply-region ask-approver note reply-approver");
  assert.equal(orders["anchors 2"], "ask-region reply-region ask-approver reply-approver note");
  assert.equal(orders["anchors 2, speaker change"], "ask-region reply-region ask-approver note reply-approver");
  assert.equal(orders["anchors 0"], "ask-region ask-approver note reply-approver reply-region");
});

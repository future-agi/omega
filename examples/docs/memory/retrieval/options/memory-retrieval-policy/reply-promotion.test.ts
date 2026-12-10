// Off: the answer ranks last because it shares one word with the query. On: it follows the question.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./reply-promotion.ts";

test("replyPromotion places the reply behind the leading question", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  const off = ranked["replyPromotion: false"]!;
  const on = ranked["replyPromotion: true"]!;
  assert.match(off.at(-1)!, /^2\.70  Lee: The password is taped under the router\.$/);
  assert.equal(on[0], off[0]);
  assert.equal(on[1], "2.70  Lee: The password is taped under the router.  (reply)");
  assert.deepEqual(on.slice(2), off.slice(1, 3));
});

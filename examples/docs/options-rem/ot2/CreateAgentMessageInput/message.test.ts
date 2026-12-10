// A message without an id gets a random msg_ id; the summary is derived from the content (240
// characters and an ellipsis at most, JSON as text, parts by type); a message id that is not pinned
// makes every append a new delivery.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./message.ts";

test("message ids, timestamps and summaries", async () => {
  const result = await main();
  assert.equal(result.generatedId, true);
  assert.deepEqual(result.summaries, {
    long: "243 characters, ends with ...: true",
    json: '{"test":"test_upload_retry","attempts":3}',
    parts: "See the failing run [image:image/png]",
    given: "Fix the retry"
  });
  assert.equal(result.unpinnedAppendedTwice, true);
  assert.equal(result.pinnedAppendedTwice, true);
});

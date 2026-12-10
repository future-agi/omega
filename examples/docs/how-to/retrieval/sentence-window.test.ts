// Tests for the sentence-window how-to: sentences carry their window, and a match returns the window.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, report, sentences } from "./sentence-window.ts";

const embedder = {
  dimensions: 2,
  embedBatch: async (texts: readonly string[]) => texts.map((text) => (text.includes("cause") ? [1, 0] : [0, 1]))
};

test("each sentence carries the sentence before and after it", () => {
  const out = sentences();
  assert.equal(out.length, 5);
  assert.equal(out[2]!.pageContent, "The cause was an expired certificate.");
  assert.equal(
    out[2]!.metadata.window,
    "Alerts fired within a minute. The cause was an expired certificate. The team renewed it by 09:40."
  );
  assert.equal(out[2]!.metadata.source, report.metadata.source);
});

test("a search returns the window of the sentence that matched", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const match = await main(embedder);
  assert.equal(match!.pageContent, "Alerts fired within a minute. The cause was an expired certificate. The team renewed it by 09:40.");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["answer from: Alerts fired within a minute. The cause was an expired certificate. The team renewed it by 09:40."]
  ]);
});

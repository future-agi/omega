// Pins the body the "Send the stream to a browser" output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ANSWER, main } from "./to-browser-output.ts";

test("the browser receives two delta events, then done", async () => {
  assert.equal(
    await main(),
    [
      "content-type: text/event-stream",
      "",
      "event: delta",
      'data: "Lisbon is the capital"',
      "",
      "event: delta",
      'data: " of Portugal."',
      "",
      "event: done",
      `data: {"content":"${ANSWER}","usage":{"inputTokens":50,"outputTokens":10,"totalTokens":60}}`,
      "",
      ""
    ].join("\n")
  );
});

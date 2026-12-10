// The text form of each part kind. Data never appears in it, and metadata is not rendered.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./to-text.ts";

test("one line per part", async () => {
  assert.equal(await main(), [
    "Here is what happened:",
    'button_clicked: {"id":"export"}',
    "https://example.com/screen.png",
    "[file:application/pdf]",
    "[audio:audio/wav]"
  ].join("\n"));
});

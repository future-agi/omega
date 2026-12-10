// "Computer use": the replay example hides typed text, shows a chord, and has no script. No desktop, no model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./replay.ts";

test("the replay hides typed text, shows a chord and a take-over, embeds the screenshot, and has no script", async (t) => {
  t.mock.method(console, "log", () => {});
  const html = await main();
  assert.ok(!html.includes("hunter2"), "the typed text is not in the replay");
  assert.ok(html.includes("type (25 characters)"));
  assert.ok(html.includes("detail hidden"));
  assert.ok(html.includes("ctrl+s"), "a chord is visible");
  assert.ok(html.includes(`content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"`));
  assert.ok(!html.includes("<script"));
  assert.ok(html.includes('class="takeover"'));
  assert.ok(html.includes("data:image/png;base64,"));
});

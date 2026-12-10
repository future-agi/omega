// contextK caps the items in the prompt; the default instruction is the direct-answer prompt and the
// default order is chronological, headed "oldest first". A custom instruction, a reference date,
// the legacy string order (no "oldest first" claim) and event-time annotations change the prompt.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DIRECT_ANSWERER_PROMPT } from "@omega/memory/eval";
import { main } from "./prompt.ts";

test("answer context options shape the prompt", async (t) => {
  t.mock.method(console, "log", () => {});
  const { shipped, custom, typedDefault } = await main();
  assert.deepEqual(shipped.contextIds, ["m1", "m2"], "contextK 2, then oldest first");
  assert.ok(shipped.prompt.startsWith(DIRECT_ANSWERER_PROMPT));
  assert.match(shipped.prompt, /Memories, oldest first:\n\(9:00 am on 2 May, 2023\)/);
  assert.doesNotMatch(shipped.prompt, /Today's date/);

  assert.deepEqual(custom.contextIds, ["m2", "m3", "m1"], "legacy order compares the stamp strings");
  assert.match(custom.prompt, /^You are answering .*\n.*\n.*\nAnswer in one short sentence\./);
  assert.match(custom.prompt, /Today's date for this question is 1 July 2023\./);
  assert.match(custom.prompt, /\nMemories:\n/, "no chronology claim");
  assert.match(custom.prompt, /\[dates: "Yesterday" = 14 May 2023\]/);
  assert.equal(typedDefault, true);
});

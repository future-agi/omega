// chat/sessions-and-context "What the model sees after a restart": the resumed session's first request
// carries AGENTS.md, the fact the model saved with `remember`, the restored turns and the new message.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENTS_MD, FACT, main } from "./context-across-sessions.ts";
import { textOf } from "./scripted-model.ts";

test("instructions, memory and the restored transcript reach the model after --continue", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, resumed } = await main();
  assert.deepEqual(lines, [
    "first process:",
    "  tool remember -> ok",
    "  reply: Noted: releases ship on Fridays.",
    "second process (--continue):",
    "  reply: On Fridays, after the smoke test.",
    "what the model received on the second process's first request:",
    "  system prompt, from AGENTS.md: Use pnpm, never npm.",
    "  system prompt, recalled memory: - [mem:<id>] [workspace] t=<date> recorded-at=<time> Releases ship on Fridays after the smoke test.",
    "  user: Releases ship on Fridays after the smoke test. Remember that.",
    "  assistant: Noted: releases ship on Fridays.",
    "  user: When do we ship?"
  ]);
  const system = textOf(resumed.messages[0]!.content);
  assert.ok(system.includes(`## AGENTS.md\nSource: AGENTS.md\n${AGENTS_MD}`));
  assert.ok(system.includes(FACT));
});

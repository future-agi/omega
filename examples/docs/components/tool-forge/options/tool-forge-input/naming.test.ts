// ToolForgeInput: an empty capability forges nothing and costs no budget; a capability becomes a
// lowercased name with other characters as "_", trimmed of outer "_" and cut to 64 characters.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, reasonsSeen } from "./naming.ts";

test("capability becomes the tool name, reason reaches the writer", async (t) => {
  t.mock.method(console, "log", () => {});
  const lines = await main();
  assert.deepEqual(lines, [
    "adopted=false forgesUsed=0 rounds=0",
    '  result: {"abandonedReason":"empty-capability"}',
    "adopted=true forgesUsed=1 rounds=1",
    '  hint: [TOOL-FORGE] Forged + adopted a new tool "upper_case_text_as...',
    "adopted=true forgesUsed=2 rounds=1",
    '  hint: [TOOL-FORGE] Forged + adopted a new tool "xxxxxxxxxxxxxxxxxx...',
    "tools: upper_case_text_ascii (21), xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx_67b9d905 (64)",
    "reasons the writer saw: Headlines must be upper case. | A very long capability."
  ]);
  assert.equal(reasonsSeen.length, 2, "the empty capability never reached the writer");
});

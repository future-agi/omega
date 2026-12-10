// Pins the lines the Context engineering page's new output blocks show, one test per script.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as contextPack } from "./context-pack-output.ts";
import { main as skills } from "./skills-output.ts";
import { main as toolResults } from "./tool-results-output.ts";
import { main as turnBudget } from "./turn-budget-output.ts";

test("turn-budget-output.ts", async () => {
  const lines = await turnBudget();
  assert.equal(lines[0], "request 1: (nothing)");
  assert.equal(lines[1], "request 2: [BUDGET] 2 turns remain in this run. STOP exploring and CONCLUDE NOW. ...");
  assert.equal(lines[2], "request 3: [BUDGET] 1 turn remain in this run. STOP exploring and CONCLUDE NOW. ...");
  assert.match(lines[3]!, /^request 4, tool_choice none: \[FINAL RESPONSE REQUIRED\] Tool execution is complete\./);
  assert.equal(lines[4], "answer: All three are cities in Portugal.");
});

test("skills-output.ts", async () => {
  assert.deepEqual(await skills(), [
    'brief    system: "You answer travel questions.\\n\\nAnswer in at most two sentences."',
    'unlisted system: "You answer travel questions.\\n\\nAnswer in at most two sentences.\\n\\nName the source of every figure you give."',
    'empty    system: "You answer travel questions."',
    "typo     Agent contract blocked: $.skills[0]: No skill is registered for 'consise'.",
    "requests: 3"
  ]);
});

test("context-pack-output.ts", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await contextPack();
  const printed = log.mock.calls.map((call) => String(call.arguments[0])).join("\n").split("\n");
  assert.deepEqual(printed, [
    "3 found, 2 packed, 1 omitted",
    "",
    "Memory context (ctxv_<id>, estimated 17 tokens):",
    "Relevant memory: facts you already know about this user and their organization, each tagged with its source record. Answer from them, and do not say you have no information when one of them answers the question. If records conflict, the one with the newest written= date is current:",
    "- [mem:<id>] [user] score=3.50 reason=user written=<time> Ada wants a window seat.",
    "- [mem:<id>] [user] score=3.50 reason=user written=<time> Ada's seat on TP123 must be near the front.",
    "Omitted memories due to budget: 1"
  ]);
});

test("tool-results-output.ts", async () => {
  const lines = await toolResults();
  assert.equal(lines[0], 'model received: ["TP123 07:40","TP125 12:15"]');
  assert.match(lines[1]!, /^run kept: +\{"flights":\[\{"number":"TP123".*"aircraft":"A321neo"/);
  assert.equal(lines[2], "answer: TP123 at 07:40 and TP125 at 12:15.");
});

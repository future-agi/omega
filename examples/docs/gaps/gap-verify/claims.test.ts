// Completion claims against executed commands, refusal detection, the tool-use judge (including how
// it finds a repeat: by name and result, not by arguments), and the reliability lookup.
import assert from "node:assert/strict";
import { test } from "node:test";
import { batchJudgeToolUse, judgeToolUse, resolveReliabilityDisposition, type ToolResult } from "@omega/core";
import { main } from "./claims.ts";

export const EXPECTED = [
  "claim, never ran         verificationCommandExecuted=true is unsupported because this exact terminal command was not run: npm test",
  "claim, ran, failed       The claimed verificationCommand ran, but no matching exit-zero, non-timeout terminal result exists: npm test",
  "claim, ran, then edited  verificationCommandExecuted=true is stale because terminal.exec mutated state after the matching verification command: npm test",
  "claim, ran last, passed  supported",
  "refusal true: I can't share private keys.",
  "refusal false: The key file cannot be opened: it is missing.",
  "tool use: score 0.4, redundant, hallucinated, wrong_tool",
  "charge_card fails fail_fast; search_orders fails forgiving"
];

test("claims, refusals, tool use and reliability", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, judged } = await main();
  assert.deepEqual(lines, EXPECTED);
  assert.equal(judged.passed, false, "the default threshold is 1: any defect fails");
  assert.equal(judged.metadata.wrongToolPairs[0]!.calledInstead, "search_orders");
});

test("a repeat is found by tool name and result content, not by arguments", () => {
  const same = (id: string, query: string): ToolResult =>
    ({ id, name: "search", ok: true, content: { hits: 0 }, ...{ arguments: { query } } });
  const judged = judgeToolUse([same("1", "x"), same("2", "y")], { allowedTools: ["search"] });
  assert.equal(judged.findings[0]?.kind, "redundant", "different queries, same result: flagged");
  const batch = batchJudgeToolUse([
    { toolResults: [], options: { allowedTools: ["search"], expectedTools: ["search"] } },
    { toolResults: [same("1", "x")], options: { allowedTools: ["search"] } }
  ], "tools", 2, false, 0.5);
  assert.deepEqual(batch.map((r) => [r.findings[0]?.kind, r.score, r.passed, r.weight]), [
    ["missing", 0.8, true, 2],
    [undefined, 1, true, 2]
  ]);
  assert.equal(resolveReliabilityDisposition("any"), "forgiving", "no policy: every tool is forgiving");
});

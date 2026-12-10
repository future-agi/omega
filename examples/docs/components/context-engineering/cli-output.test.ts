// Pins what the `omega context` output block shows: two captures, the list, the diff and the
// repair comparison, with ids as placeholders.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cli-output.ts";

test("capture, list, diff and repair-compare", async () => {
  const lines = await main();
  const capture =
    '$ omega context capture --spec omega.agent.json --input "Pick a seat for me." --user-id ada ' +
    "--memory-store memory.json --store contexts.json --rendered";
  const record = (n: number, refs: number, tokens: number) => [
    capture,
    `Omega context version: <record ${n}>`,
    "Agent: Seats (seats)",
    "Context: <version>",
    `Refs: ${refs}`,
    `Tokens: ${tokens} / unbounded`,
    "Source: manual",
    "Run: <run>",
    "Trace: <trace>",
    ""
  ];
  assert.deepEqual(lines, [
    ...record(1, 1, 345),
    ...record(2, 2, 405),
    "$ omega context list --store contexts.json",
    "<record 1> <version> seats refs=1",
    "<record 2> <version> seats refs=2",
    "",
    "$ omega context diff --from <record 1> --to <record 2> --store contexts.json",
    "context diff changed (+1 -0 ~0)",
    "",
    "$ omega context repair-compare --before <record 1> --after <record 2> --store contexts.json",
    "Context repair comparison: <comparison>",
    "Before: <record 1>",
    "After: <record 2>",
    "Status: ready (mixed, score 0.88)",
    "Refs: 1 -> 2 (+1 -0 ~0)",
    "Tokens: 345 -> 405",
    "Omitted: 0 -> 0",
    "- passed: Agent identity - Agent identity is stable across the repair candidate.",
    "- passed: Workspace identity - Workspace identity is stable across the repair candidate.",
    "- warning: Session identity - Session identity changed; review whether this is intentional.",
    "- passed: Freshness - Candidate context was captured at or after the baseline.",
    "- warning: Token budget - Candidate stays within budget but uses more context tokens than baseline.",
    "- passed: Omitted context - Candidate does not omit more context than the allowed repair limit.",
    "- passed: Reference coverage - Candidate preserves baseline refs while meeting repair coverage expectations.",
    "- passed: Context state change - Candidate context changed relative to the baseline."
  ]);
});

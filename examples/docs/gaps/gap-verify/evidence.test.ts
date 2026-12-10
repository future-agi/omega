// What the evidence ledger counts as a source, and what its two gates decide.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createEvidenceLedger, sourceDiversityGate, sourceDiversityRevisionInstruction } from "@omega/core";
import { main } from "./evidence.ts";

export const EXPECTED = [
  "after search:  0 origins; single source true",
  "after fetches: origins aster.example; receipts 2",
  "gate:          single source true",
  "receipt:       Source diversity: this turn's evidence rests on one successfully opened source " +
    "origin with no independent confirmation. Requesting one bounded confirmation check before finalizing.",
  "quote found:   true",
  "origin keys:   bbc.co.uk, undefined",
  "rows:          audit true; uncovered sheet 1, row 3",
  "row receipt:   Structured row evidence: 1 of 2 populated spreadsheet rows had row-specific " +
    "opened-source evidence. Requesting one bounded row-by-row audit before finalizing."
];

test("sources, the diversity gate and the row gate", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), EXPECTED);
});

test("a turn with no research is never gated; an empty answer is never gated", () => {
  const ledger = createEvidenceLedger();
  assert.equal(sourceDiversityGate(ledger, "42").singleSource, false, "no research, no gate");
  ledger.noteToolCall({ id: "1", name: "web_fetch", args: { url: "https://a.example/x" } });
  ledger.noteToolResult({ id: "1", name: "web_fetch", ok: true, content: { text: "x" } });
  assert.equal(sourceDiversityGate(ledger, "  ").singleSource, false, "no answer, no gate");
  const gate = sourceDiversityGate(ledger, "42");
  assert.match(sourceDiversityRevisionInstruction(gate), /came from one source origin/);
  assert.equal(ledger.hasSourceQuote("x"), false, "a quote under 24 characters never matches");
});

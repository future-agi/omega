// policy, id and initialSpend: a new ledger started from a saved snapshot continues the budget, so
// the next call is capped by what the earlier process already spent; one started empty forgets it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createSpendBudgetLedger } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { answerReplies } from "../../replies.ts";
import { main } from "./carry-over.ts";

test("initialSpend carries the spend in; without it the budget starts again", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: answerReplies(3) }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "morning:       support-desk-2026-09-25:attempt:1, cap 192; spent $0.000540",
    "after restart: support-desk-2026-09-25:attempt:1, cap 165; spent $0.001080",
    "no carry-over: support-desk-2026-09-25:attempt:1, cap 192; spent $0.000540"
  ]);
  assert.deepEqual(requests.map((request) => request.body.max_output_tokens), [192, 165, 192]);
});

test("the policy is checked when the ledger is built", () => {
  const priceTable = { "openai:gpt-4o-mini": { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } };
  assert.throws(() => createSpendBudgetLedger({ policy: { maxRunUsd: 1, priceTable, mode: "warn" } }), /requires block mode/);
  assert.throws(() => createSpendBudgetLedger({ policy: { priceTable } }), /must set maxRunTokens and\/or maxRunUsd/);
  assert.throws(
    () => createSpendBudgetLedger({ policy: { maxRunUsd: 1, priceTable: { x: { inputPerMillionUsd: 0, outputPerMillionUsd: 1 } } } }),
    /must contain positive finite input\/output rates/
  );
  assert.throws(
    () => createSpendBudgetLedger({ policy: { maxRunUsd: 1 }, initialSpend: { inputTokens: 0, outputTokens: 0, totalTokens: 0, usd: -1 } }),
    /Initial spend usd must be a non-negative finite number/
  );
  assert.match(createSpendBudgetLedger({ policy: { maxRunUsd: 1 } }).id, /^spend-ledger_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "without an id, a spend-ledger_<uuid> id is generated");
});

// What each governance setting, and a price table under a spend budget, does to a task that writes a file.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunOutput } from "@omega/core";
import { done, standInModel, writeFileCall } from "../stand-in-model.ts";
import { main } from "./governance.ts";

const budgetReadyModel = () =>
  standInModel([writeFileCall, done], { honorsMaxOutputTokens: true, hardBudget: { estimateInputTokens: () => 10 } });

test("approval, preActionDeny, syscallAudit and spendBudget, arm by arm", async () => {
  const rows = Object.fromEntries((await main(budgetReadyModel)).map((row) => [row.arm, row]));
  const toolError = (arm: string) => String((rows[arm]!.result.transcriptRef as RunOutput).toolResults[0]?.error);

  // auto-approve: the risk-gated file_write runs.
  assert.deepEqual([rows["auto-approve"]!.result.status, rows["auto-approve"]!.wrote], ["completed", true]);
  // deny-high: the approval handler refuses it; the run still completes, with one failed tool call.
  assert.deepEqual([rows["deny-high"]!.wrote, rows["deny-high"]!.result.toolFailures], [false, 1]);
  assert.match(toolError("deny-high"), /denies risk-gated tools \(file_write\)/);
  // preActionDeny: the default-deny gate refuses a tool that is not read-only.
  assert.deepEqual([rows.preActionDeny!.wrote, rows.preActionDeny!.result.toolFailures], [false, 1]);
  assert.match(toolError("preActionDeny"), /^default-deny: 'file_write' is not trusted/);
  // syscallAudit: a ledger file next to the workdir, outside the sandbox root.
  assert.deepEqual(rows.syscallAudit!.audit, ["syscall-audit.json"]);
  assert.deepEqual(rows["auto-approve"]!.audit, []);

  // A spend budget with no price for a paid provider is refused before the first call.
  const noPrices = rows["budget, no prices"]!.result;
  assert.equal(noPrices.status, "budget_exhausted");
  assert.match(noPrices.error ?? "", /^Paid model provider local-model has no valid positive price-table entry/);
  // With modelPriceTable the same budget runs, and the attempt's cost is known (including the one-shot pre-finish verify call).
  const priced = rows["budget, prices"]!.result;
  assert.equal(priced.status, "completed");
  assert.equal(priced.usage?.totalTokens, 45);
  assert.equal(priced.usage?.costUsd?.toFixed(5), "0.00018");
  // A 20-token budget allows the first call (15 tokens) and refuses the second.
  const tight = rows["budget, 20 tokens"]!;
  assert.deepEqual([tight.result.status, tight.wrote, tight.result.usage?.totalTokens], ["budget_exhausted", true, 15]);
});

test("a provider that cannot cap its output is refused under a spend budget", async () => {
  const rows = await main(() => standInModel([writeFileCall, done]));
  const budgeted = rows.find((row) => row.arm === "budget, prices")!.result;
  assert.equal(budgeted.status, "budget_exhausted");
  assert.match(budgeted.error ?? "", /does not declare provider-side maxOutputTokens enforcement/);
});

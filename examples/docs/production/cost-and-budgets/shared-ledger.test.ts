// A ledger shared across runs: each run reserves its worst case against what earlier runs left,
// the output cap shrinks as the budget runs down, and the call that cannot fit is never sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  InMemoryTraceSink,
  OmegaSpendBudgetExceededError,
  createProviderFromModel,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  runAgent
} from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { ANSWERED, main as output } from "./shared-ledger-output.ts";
import { answerReplies } from "./replies.ts";
import { main } from "./shared-ledger.ts";

const ROWS = [
  "run 1  reserved $0.002495 (cap 67)  charged $0.000540  left $0.001960",
  "run 2  reserved $0.001955 (cap 40)  charged $0.000540  left $0.001420",
  "run 3  reserved $0.001415 (cap 13)  charged $0.000540  left $0.000880",
  "run 4  refused (usd): needs at least $0.001175"
];

test("the budget spans runs: caps shrink, spend accumulates, and run 4 is refused unsent", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: answerReplies(ANSWERED) }, () => main());

  assert.deepEqual(result.rows, ROWS);
  assert.equal(requests.length, 3, "the refused fourth call never reached OpenAI");
  assert.deepEqual(requests.map((request) => request.body.max_output_tokens), [67, 40, 13]);
  assert.equal(result.spent.usd.toFixed(6), "0.001620", "three runs at $0.00054 each");
  assert.equal(result.spent.totalTokens, 216);
});

test("the refusal comes from the worst case, not from what the call would really cost", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: answerReplies(ANSWERED) }, () => main());
  const left = 0.0025 - result.spent.usd;
  assert.ok(left > 0.00054, "a fourth answer at the recorded usage would still have fitted");
});

test("the output script prints the table the page shows", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ROWS);
});

test("a provider bound to a ledger keeps that ledger's limits, even under a looser spendBudget", async () => {
  const priceTable = { "openai:gpt-4o-mini": { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } };
  const trace = new InMemoryTraceSink();
  const { requests } = await withReplay({ exchanges: answerReplies(1) }, async () => {
    const ledger = createSpendBudgetLedger({ id: "tight", policy: { maxRunUsd: 0.0025, priceTable } });
    const model = createSpendBudgetedModelProvider(createProviderFromModel("openai:gpt-4o-mini"), ledger);
    return runAgent({ name: "Desk", instructions: "Answer in one sentence.", model: model.id }, "Hi?", {
      providers: [model],
      spendBudget: { maxRunUsd: 100, priceTable },
      trace
    });
  });
  // A $100 run budget priced with the same table can never refuse what the $0.0025 ledger admits, so
  // no per-run ledger is added and the request carries the bound ledger's own cap.
  assert.equal(requests[0]!.body.max_output_tokens, 73, "the cap comes from the $0.0025 ledger; the $100 budget alone would send 1024");
  const reserved = trace.events.find((event) => event.kind === "model.spend_budget.reserved");
  assert.equal(reserved?.data.reservationId, "tight:attempt:1", "the run traces the bound ledger's reservations");
});

test("a stricter block-mode spendBudget on the run caps each run of a bound provider too", async () => {
  const priceTable = { "openai:gpt-4o-mini": { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } };
  const trace = new InMemoryTraceSink();
  const ledger = createSpendBudgetLedger({ id: "roomy", policy: { maxRunUsd: 1, priceTable } });
  const { requests } = await withReplay({ exchanges: [] }, async () => {
    const model = createSpendBudgetedModelProvider(createProviderFromModel("openai:gpt-4o-mini"), ledger);
    await assert.rejects(
      runAgent({ name: "Desk", instructions: "Answer in one sentence.", model: model.id }, "Hi?", {
        providers: [model],
        spendBudget: { maxRunUsd: 0.00001, priceTable },
        trace
      }),
      OmegaSpendBudgetExceededError
    );
  });
  assert.equal(requests.length, 0, "the run's own cap refuses the call before it is sent");
  const blocked = trace.events.find((event) => event.kind === "model.spend_budget.blocked");
  assert.equal(blocked?.data.ledger, "run", "the per-run ledger refused it, not the shared one");
  assert.equal(ledger.snapshot().usd, 0, "the shared ledger is charged nothing");
});

test("a bound ledger with no spendBudget on the run writes no spend events to the trace", async () => {
  const priceTable = { "openai:gpt-4o-mini": { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } };
  const trace = new InMemoryTraceSink();
  const seen: string[] = [];
  const { result } = await withReplay({ exchanges: answerReplies(1) }, async () => {
    const ledger = createSpendBudgetLedger({ policy: { maxRunUsd: 1, priceTable } });
    ledger.subscribe((event) => {
      seen.push(event.kind);
    });
    const model = createSpendBudgetedModelProvider(createProviderFromModel("openai:gpt-4o-mini"), ledger);
    return runAgent({ name: "Desk", instructions: "Answer in one sentence.", model: model.id }, "Hi?", {
      providers: [model],
      trace
    });
  });
  assert.equal(trace.events.some((event) => event.kind.startsWith("model.spend_budget.")), false);
  assert.deepEqual(seen, ["reserved", "settled"], "the ledger's own subscribers see the call");
  assert.ok((result.usage?.costUsd ?? 0) > 0, "usage is still priced");
});

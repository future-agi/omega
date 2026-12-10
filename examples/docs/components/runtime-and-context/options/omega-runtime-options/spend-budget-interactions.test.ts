// A block-mode budget refuses dualProcess and verifier runs before any model call; warn mode runs.
// A provider already bound to a spend ledger lifts the verifier refusal.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OmegaSpendBudgetExceededError,
  createModelAdversarialVerifier,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  echoModel,
  runAgent
} from "@omega/core";
import { installReplayFetch } from "@omega/core/testing";
import { main } from "./spend-budget-interactions.ts";

test("block mode refuses before any request; warn mode answers from the fast path", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const replay = installReplayFetch({ exchanges: [] });
  try {
    await main();
    assert.equal(replay.requests.length, 0);
  } finally {
    replay.restore();
  }
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "block + dualProcess: OmegaSpendBudgetExceededError",
    "block + adversarialVerify: OmegaSpendBudgetExceededError",
    'warn + dualProcess: answered "It ships today."'
  ]);
});

test("the refusals say why", async () => {
  const agent = { name: "Desk", instructions: "Answer.", model: "openai:gpt-4o-mini" };
  await assert.rejects(
    runAgent(agent, "Hi", {
      spendBudget: { maxRunTokens: 50_000 },
      dualProcess: { deriveSignal: () => ({ novelty: 0, risk: "low" }), fast: () => ({ content: "f" }), slow: () => ({ content: "s" }) }
    }),
    (error: unknown) =>
      error instanceof OmegaSpendBudgetExceededError && /cannot use dual-process executors/.test(error.message)
  );
  await assert.rejects(
    runAgent(agent, "Hi", {
      spendBudget: { maxRunTokens: 50_000 },
      adversarialVerify: { verifier: createModelAdversarialVerifier({ generate: async () => "VERDICT: CORRECT" }) }
    }),
    (error: unknown) =>
      error instanceof OmegaSpendBudgetExceededError && /require a caller-supplied shared budgeted provider/.test(error.message)
  );
});

test("a provider already bound to a ledger passes the check", async () => {
  const policy = { maxRunTokens: 2_000_000 };
  const desk = createSpendBudgetedModelProvider(echoModel("desk"), createSpendBudgetLedger({ policy }));
  const result = await runAgent({ name: "Desk", instructions: "Answer.", model: "desk" }, "Hello?", {
    providers: [desk],
    spendBudget: policy,
    adversarialVerify: { verifier: createModelAdversarialVerifier({ generate: async () => "VERDICT: CORRECT" }) }
  });
  assert.match(String(result.content), /Hello/);
});

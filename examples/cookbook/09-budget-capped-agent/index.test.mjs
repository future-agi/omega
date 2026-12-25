// Keyless test for cookbook 09. Run: node --test examples/cookbook/09-budget-capped-agent/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { InMemoryTraceSink, OmegaSpendBudgetExceededError, estimateSerializedInputTokensUpperBound, runAgent } from "@omega/core";
import { ACME_PRICE, answer, createModel, createSharedBudget, describeCalls, priceTableFor, research } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const priceOf = ({ inputTokens, outputTokens }) =>
  (inputTokens * ACME_PRICE.inputPerMillionUsd + outputTokens * ACME_PRICE.outputPerMillionUsd) / 1_000_000;
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);
const only = (spend, event) => spend.filter((item) => item.event === event);

test("a $0.025 cap: two calls go out with shrinking max_tokens, the third is refused before dispatch", async () => {
  const { model, requests, close: stop } = await createModel();
  try {
    const run = await research({ model, maxRunUsd: 0.025 });

    // The refusal is a typed error, and the endpoint never saw a third request.
    assert.ok(run.refused instanceof OmegaSpendBudgetExceededError);
    assert.equal(run.refused.dimension, "usd");
    assert.equal(run.refused.limit, 0.025);
    assert.ok(run.refused.projected > 0.025);
    assert.equal(run.refused.message, "Cost limit reached ($0.003702 of $0.025 used). The next call to acme:mini could cost more than the $0.0213 that is left. Raise the budget (maxRunUsd) to go on.");
    assert.equal(requests.length, 2);
    assert.deepEqual(run.spend.map((item) => item.event), ["reserved", "settled", "reserved", "settled", "blocked"]);
    assert.equal(only(run.spend, "blocked")[0].phase, "preflight");

    // Each call went out with the max_tokens its reservation allowed, and it was on the wire.
    const reserved = only(run.spend, "reserved");
    const settled = only(run.spend, "settled");
    assert.deepEqual(requests.map((request) => request.body.max_tokens), reserved.map((item) => item.maxOutputTokens));
    assert.equal(reserved[0].maxOutputTokens, 1024, "the default reserve when the budget is not yet the limit");
    assert.ok(reserved[1].maxOutputTokens < 1024, "the second call gets only what the remaining dollars can pay for");

    // The cap is the arithmetic of the ledger: what is left after spend so far and the input upper bound.
    const perOutputToken = ACME_PRICE.outputPerMillionUsd / 1_000_000;
    const inputUsd = (reserved[1].inputTokens * ACME_PRICE.inputPerMillionUsd) / 1_000_000;
    assert.equal(reserved[1].maxOutputTokens, Math.floor((0.025 - settled[0].costUsd - inputUsd) / perOutputToken));

    // Settlements charge the usage the endpoint reported, at the price-table rate.
    for (const item of settled) {
      assert.equal(item.outcome, "completed");
      assert.equal(item.conservative, false);
      close(item.costUsd, priceOf(item.chargedUsage));
    }
    // The input upper bound (one token per byte, plus framing) is far above what was billed.
    assert.ok(reserved[1].inputTokens > settled[1].chargedUsage.inputTokens * 3);

    assert.deepEqual(describeCalls(run.spend).map((line) => line.replace(/\$[\d.]+/g, "$")), [
      "call 1: sent with max_tokens 1024, charged $",
      `call 2: sent with max_tokens ${reserved[1].maxOutputTokens}, charged $`,
      "call 3: refused before dispatch, worst case $: Cost limit reached ($ of $ used). The next call to acme:mini could cost more than the $ that is left. Raise the budget (maxRunUsd) to go on."
    ]);
  } finally {
    await stop();
  }
});

test("a generous cap lets the run finish and reports its cost on result.usage", async () => {
  const { model, requests, close: stop } = await createModel();
  try {
    const run = await research({ model, maxRunUsd: 1 });
    assert.equal(run.refused, undefined);
    assert.equal(requests.length, 4);
    assert.deepEqual(run.result.toolResults.map((item) => [item.name, item.ok, item.content.topic]), [
      ["read_note", true, "pricing"],
      ["read_note", true, "vendors"],
      ["read_note", true, "forecast"]
    ]);
    assert.match(run.result.content, /^Prices rise 4% in Q3/);
    const settled = only(run.spend, "settled");
    close(run.result.usage.costUsd, settled.reduce((sum, item) => sum + item.costUsd, 0));
    assert.equal(run.result.usage.inputTokens, settled.reduce((sum, item) => sum + item.chargedUsage.inputTokens, 0));
  } finally {
    await stop();
  }
});

test("a paid provider without a price is refused before any request, and the message names the fix a built-in provider can use", async () => {
  const { model, requests, close: stop } = await createModel();
  try {
    await assert.rejects(
      runAgent({ name: "Researcher", instructions: "x", model: model.id }, "hi", {
        providers: [model],
        spendBudget: { maxRunUsd: 1, priceTable: { "some-other-model": ACME_PRICE } }
      }),
      (error) => {
        assert.equal(error.name, "OmegaSpendBudgetExceededError");
        assert.equal(error.dimension, "usd");
        assert.equal(
          error.message,
          'Paid model provider acme:mini has no valid positive price-table entry: no price for acme:mini; add priceTable["acme:mini"] with positive input/output rates. ' +
            'Only a provider object you implement can declare billing: "free"; the built-in chat-completions, Responses, Anthropic and Vertex Gemini providers are always billed as paid. ' +
            "Physical attempt refused before dispatch."
        );
        return true;
      }
    );
    assert.equal(requests.length, 0);
  } finally {
    await stop();
  }

  // A token-only policy still enforces token ceilings without requiring a USD price entry.
  const tokenOnly = await createModel({ turns: [{ content: "ok", usage: { inputTokens: 10, outputTokens: 5 } }] });
  try {
    const result = await runAgent({ name: "Researcher", instructions: "x", model: tokenOnly.model.id }, "hi", {
      providers: [tokenOnly.model],
      spendBudget: { maxRunTokens: 100_000, priceTable: { "some-other-model": ACME_PRICE } }
    });
    assert.equal(result.content, "ok");
    assert.equal(tokenOnly.requests.length, 1);
  } finally {
    await tokenOnly.close();
  }
});

test("a custom provider needs three declarations before a hard budget will call it", async () => {
  const seen = [];
  const bare = {
    id: "in-house",
    supports: ["text"],
    async generate(request) {
      seen.push(request.maxOutputTokens);
      return { content: "ok", usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } };
    }
  };
  const budget = { spendBudget: { maxRunUsd: 1, maxRunTokens: 10_000 } };
  const run = (provider) => runAgent({ name: "A", instructions: "x", model: "in-house" }, "hello", { providers: [provider], ...budget });

  await assert.rejects(run(bare), /does not declare provider-side maxOutputTokens enforcement \(honorsMaxOutputTokens: true\)/);
  const honours = { ...bare, honorsMaxOutputTokens: true };
  await assert.rejects(run(honours), /does not declare a provider-owned hard input-token estimator \(hardBudget\.estimateInputTokens\)/);
  const estimates = {
    ...honours,
    hardBudget: { estimateInputTokens: (request) => estimateSerializedInputTokensUpperBound({ messages: request.messages, tools: request.tools ?? [] }, 64) }
  };
  await assert.rejects(run(estimates), /^OmegaSpendBudgetExceededError: Paid model provider in-house has no valid positive price-table entry/);
  assert.deepEqual(seen, [], "no refused attempt reached the provider");

  const result = await run({ ...estimates, billing: "free" });
  assert.equal(result.content, "ok");
  assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 3, totalTokens: 15, costUsd: 0 });
  assert.deepEqual(seen, [1024], "the budget passed its output cap to the provider");
});

test("warn mode never blocks and sends no max_tokens; it only records warnings", async () => {
  const { model, requests, close: stop } = await createModel({ turns: [{ content: "fine", usage: { inputTokens: 10, outputTokens: 5 } }] });
  try {
    const trace = new InMemoryTraceSink();
    const result = await runAgent({ name: "A", instructions: "x", model: model.id }, "hello", {
      providers: [model],
      trace,
      spendBudget: { maxRunUsd: 0.000001, mode: "warn", priceTable: priceTableFor(model) }
    });
    assert.equal(result.content, "fine");
    assert.equal(requests[0].body.max_tokens, undefined);
    assert.deepEqual(
      trace.events.filter((event) => event.kind.startsWith("model.spend_budget.")).map((event) => [event.kind, event.data.phase, event.data.dimension]),
      [["model.spend_budget.warned", "preflight", "usd"], ["model.spend_budget.warned", "settlement", "usd"]]
    );
  } finally {
    await stop();
  }
});

test("one ledger shared by several runs adds them up, and refuses a run once it cannot afford one", async () => {
  const replies = ["First answer.", "Second answer.", "never sent"].map((content) => (body) => ({
    content,
    usage: { inputTokens: Math.ceil(JSON.stringify(body.messages).length / 4), outputTokens: 20 }
  }));
  const { model, requests, close: stop } = await createModel({ turns: replies });
  try {
    const { ledger, model: budgeted } = createSharedBudget(model, { maxUsd: 0.05 });
    assert.equal(budgeted.id, "acme:mini");
    const first = await answer(budgeted, "one?");
    const second = await answer(budgeted, "two?");
    close(ledger.snapshot().usd, first.usage.costUsd + second.usage.costUsd);
    assert.equal(ledger.snapshot().totalTokens, first.usage.totalTokens + second.usage.totalTokens);
    assert.equal(requests.length, 2);

    // Yesterday's spend carried in: nearly the whole cap is gone, so the next run never dispatches.
    const { ledger: nearlySpent, model: capped } = createSharedBudget(model, {
      maxUsd: 0.05,
      spentSoFar: { inputTokens: 0, outputTokens: 0, totalTokens: 0, usd: 0.0499 }
    });
    await assert.rejects(answer(capped, "three?"), (error) => error instanceof OmegaSpendBudgetExceededError && error.dimension === "usd");
    assert.equal(requests.length, 2);
    assert.equal(nearlySpent.snapshot().usd, 0.0499);
  } finally {
    await stop();
  }
});

test("node examples/cookbook/09-budget-capped-agent/index.mjs prints both parts", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(
    run.stdout,
    [
      "part 1: one run capped at $0.025000",
      "  call 1: sent with max_tokens 1024, charged $0.000594",
      "  call 2: sent with max_tokens 814, charged $0.003108",
      "  call 3: refused before dispatch, worst case $0.026121: Cost limit reached ($0.003702 of $0.025 used). The next call to acme:mini could cost more than the $0.0213 that is left. Raise the budget (maxRunUsd) to go on.",
      "  run stopped with OmegaSpendBudgetExceededError; spent $0.003702",
      "part 2: one ledger, $0.050000, shared by every run",
      "  How long do refunds take? -> charged $0.000384, ledger total $0.000384",
      "  Does Pro include phone support? -> charged $0.000387, ledger total $0.000771",
      ""
    ].join("\n")
  );
});

// Keyless test for cookbook 08. Run: node --test examples/cookbook/08-router-and-retry/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  InMemoryTraceSink,
  chatCompletionsModel,
  createRetryingModelProvider,
  estimateSerializedInputTokensUpperBound,
  isTransientModelError,
  modelRouter,
  runAgent
} from "@omega/core";
import { scriptedModel, startFakeOpenAIServer } from "@omega/core/testing";
import { askSupport, createPrimary, createRouter, isRateLimited, runScenario } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const QUESTION = "How do I reset my password?";
const userText = (request) => request.messages.findLast((message) => message.role === "user").content;

test("two 429s are retried with backoff, the third request answers, and the backup is never called", async () => {
  const run = await runScenario("rate limited, then recovers", { baseDelayMs: 5 });

  assert.equal(run.answer, "Primary here: reset it from Settings > Security > Reset password.");
  assert.equal(run.primaryRequests, 3);
  assert.deepEqual(run.retries, [{ attempt: 1, delayMs: 5 }, { attempt: 2, delayMs: 10 }]);
  assert.equal(run.backup.calls, 0);
  assert.deepEqual(run.route, {
    routerId: "support-router",
    providerId: "primary",
    attempt: 1,
    policyId: "ordered",
    candidateProviderIds: ["primary", "backup"],
    rankedProviderIds: ["primary", "backup"]
  });
});

test("a 503 is not resent: the router fails over to the backup at once and records why", async () => {
  const run = await runScenario("primary is down", { baseDelayMs: 5 });

  assert.equal(run.answer, "Backup here: reset it from Settings > Security > Reset password.");
  assert.equal(run.primaryRequests, 1, "one HTTP request, no retry");
  assert.deepEqual(run.retries, []);
  assert.equal(run.route.providerId, "backup");
  assert.equal(run.route.attempt, 2);
  assert.deepEqual(run.route.fallbackFailures, ['primary: Model provider primary failed: 503 {"error":{"message":"service unavailable"}}']);

  // The backup got the same conversation, stamped with its place in the route order.
  assert.equal(run.backup.calls, 1);
  const [request] = run.backup.requests;
  assert.equal(userText(request), QUESTION);
  assert.equal(request.metadata.modelRouter.providerId, "backup");
  assert.equal(request.metadata.modelRouter.attempt, 2);
});

test("when the retries run out on 429s, the router fails over too", async () => {
  const limited = { status: 429, error: "rate limit exceeded" };
  const run = await runScenario("always rate limited", { turns: [limited, limited, limited], baseDelayMs: 1 });

  assert.equal(run.primaryRequests, 3, "the first request plus maxRetries: 2");
  assert.equal(run.retries.length, 2);
  assert.equal(run.route.providerId, "backup");
  assert.match(run.route.fallbackFailures[0], /^primary: Model provider primary failed: 429 /);
});

test("without isAdditionalReplaySafe the wrapper resends nothing: a 429 is transient but not replay-safe", async () => {
  const endpoint = await startFakeOpenAIServer({ turns: [{ status: 429, error: "rate limit exceeded" }, { content: "never sent" }] });
  try {
    const bare = createRetryingModelProvider(
      chatCompletionsModel({ id: "primary", model: "primary-model", baseUrl: endpoint.baseUrl, apiKey: "local-key" }),
      { maxRetries: 2, baseDelayMs: 1 }
    );
    const error = await bare.generate({ messages: [{ role: "user", content: QUESTION }] }).then(
      () => assert.fail("expected the 429 to surface"),
      (caught) => caught
    );
    assert.match(error.message, /^Model provider primary failed: 429 /);
    assert.equal(error.status, 429);
    assert.equal(isTransientModelError(error), true);
    assert.equal(isRateLimited(error), true);
    assert.equal(endpoint.requests.length, 1);
  } finally {
    await endpoint.close();
  }
});

test("isRateLimited reads the status from the error's fields: a call's TimeoutError that names a 429 ms limit is not a 429", async () => {
  const late = async () => {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    return { content: "too late" };
  };
  const endpoint = await startFakeOpenAIServer({ turns: [late] });
  try {
    const slow = chatCompletionsModel({ id: "primary", model: "primary-model", baseUrl: endpoint.baseUrl, apiKey: "local-key", timeoutMs: 429 });
    const error = await slow.generate({ messages: [{ role: "user", content: QUESTION }] }).then(
      () => assert.fail("expected the call to time out"),
      (caught) => caught
    );
    assert.equal(error.name, "TimeoutError");
    assert.match(error.message, /received nothing for 429 ms/);
    assert.equal(isRateLimited(error), false);
  } finally {
    await endpoint.close();
  }
});

test("the retry wrapper keeps the provider's id, so the router and the agent still find it", () => {
  const primary = createPrimary("http://127.0.0.1:9/v1");
  assert.equal(primary.id, "primary");
  assert.equal(typeof primary.stream, "function");
});

test("fallbackOnError: false stops at the first failing route", async () => {
  const primary = scriptedModel({ id: "primary", turns: [new Error("Model provider primary failed: 503 down")] });
  const backup = scriptedModel({ id: "backup", turns: ["unused"] });
  const router = modelRouter({ id: "support-router", providers: [primary, backup], fallbackOnError: false });
  await assert.rejects(askSupport(router), /Model router support-router failed through primary: Model provider primary failed: 503 down\./);
  assert.equal(backup.calls, 0);
});

test("when every route fails, the run fails and names each failure", async () => {
  const primary = scriptedModel({ id: "primary", turns: [new Error("503 down")] });
  const backup = scriptedModel({ id: "backup", turns: [new Error("401 bad key")] });
  await assert.rejects(
    askSupport(createRouter({ primary, backup })),
    /Model router support-router exhausted 2 route\(s\): primary: 503 down; backup: 401 bad key/
  );
});

test("under a hard spendBudget an unpriced route is refused by its own id, and the router does not fall back past the refusal", async () => {
  const endpoint = await startFakeOpenAIServer({ turns: [{ content: "never sent" }] });
  try {
    const backup = scriptedModel({ id: "backup", turns: ["unused"] });
    const router = createRouter({ primary: createPrimary(endpoint.baseUrl), backup });
    await assert.rejects(
      runAgent({ name: "Support", instructions: "Answer.", model: router.id }, QUESTION, { providers: [router], spendBudget: { maxRunUsd: 1, maxRunTokens: 100_000 } }),
      (error) => {
        assert.equal(error.name, "OmegaSpendBudgetExceededError");
        assert.equal(error.dimension, "usd");
        // The route is named, not the router: the budget wraps each route (through the retry wrapper to "primary").
        assert.match(error.message, /^Paid model provider primary has no valid positive price-table entry/);
        return true;
      }
    );
    assert.equal(endpoint.requests.length, 0, "refused before dispatch");
    assert.equal(backup.calls, 0, "a budget refusal is not a route failure, so the backup is never tried");
  } finally {
    await endpoint.close();
  }
});

test("with every paid route priced, a router runs under a hard spendBudget and each route is charged under its own id", async () => {
  const endpoint = await startFakeOpenAIServer({ turns: [{ status: 503, error: "service unavailable" }] });
  try {
    // A backup you write yourself needs the three declarations a hard budget asks for (see cookbook 09).
    const backup = scriptedModel({
      id: "backup",
      turns: ["Backup here: reset it from Settings > Security > Reset password."],
      billing: "free",
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: (request) => estimateSerializedInputTokensUpperBound({ messages: request.messages, tools: request.tools ?? [] }, 64) }
    });
    const router = createRouter({ primary: createPrimary(endpoint.baseUrl, { baseDelayMs: 1 }), backup });
    const trace = new InMemoryTraceSink();
    const result = await runAgent({ name: "Support", instructions: "Answer.", model: router.id }, QUESTION, {
      providers: [router],
      trace,
      spendBudget: { maxRunUsd: 1, priceTable: { primary: { inputPerMillionUsd: 3, outputPerMillionUsd: 15 } } }
    });

    assert.equal(result.content, "Backup here: reset it from Settings > Security > Reset password.");
    assert.equal(endpoint.requests.length, 1);
    const spend = trace.events.filter((event) => event.kind.startsWith("model.spend_budget.")).map((event) => event.data);
    assert.deepEqual(
      spend.map((item) => [item.providerId, item.outcome ?? "reserved"]),
      [["primary", "reserved"], ["primary", "not_dispatched"], ["backup", "reserved"], ["backup", "completed"]]
    );
    // A 503 is the vendor refusing the request before doing any work, so the primary's reservation is released.
    assert.ok(spend[0].reservedUsd > 0);
    assert.equal(spend[1].costUsd, 0);
  } finally {
    await endpoint.close();
  }
});

test("node examples/cookbook/08-router-and-retry/index.mjs prints both scenarios", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(
    run.stdout,
    [
      "[rate limited, then recovers] Primary here: reset it from Settings > Security > Reset password.",
      "  primary HTTP requests: 3, retries: 2 (waited 200 ms, 400 ms)",
      "  answered by: primary (route 1 of 2)",
      "[primary is down] Backup here: reset it from Settings > Security > Reset password.",
      "  primary HTTP requests: 1, retries: 0",
      "  answered by: backup (route 2 of 2)",
      '  failed over from: primary: Model provider primary failed: 503 {"error":{"message":"service unavailable"}}',
      ""
    ].join("\n")
  );
});

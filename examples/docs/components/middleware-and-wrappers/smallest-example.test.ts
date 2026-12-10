// The vendor sees the masked text; the run's own transcript keeps what the user wrote. A wrapper with
// no stream() makes the runtime call generate(), so the request is not streamed. Because the wrapper
// forwards the inner provider's declarations, a block-mode spend budget accepts it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderFromModel, runAgent, type ModelProvider } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { main, maskEmails } from "./smallest-example.ts";
import { RECORDED, main as noKey } from "./smallest-example-no-key.ts";

test("the address never reaches the vendor", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.view.messages[0]!.text, "My login [email] is locked. Can you help?");
  assert.doesNotMatch(JSON.stringify(requests[0]!.body), /ada@example\.com/);
  assert.equal(requests[0]!.view.stream, false);
  assert.match(result.content as string, /reset link/);
});

test("the run's transcript still holds the original message", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, main);
  const user = result.messages.find((message) => message.role === "user");
  assert.equal(user?.content, "My login ada@example.com is locked. Can you help?");
});

test("the wrapper keeps the inner provider's declarations", () => {
  const inner = createProviderFromModel("openai:gpt-4o-mini");
  const wrapped = maskEmails(inner);
  assert.equal(wrapped.id, inner.id);
  assert.equal(wrapped.honorsMaxOutputTokens, true);
  assert.equal(wrapped.hardBudget, inner.hardBudget);
  assert.deepEqual(wrapped.route, inner.route);
  assert.deepEqual(wrapped.capabilities, inner.capabilities);
});

const ask = (provider: ModelProvider) =>
  runAgent(
    { name: "Support", instructions: "Help with account problems.", model: provider.id },
    "My login ada@example.com is locked. Can you help?",
    {
      providers: [provider],
      spendBudget: {
        maxRunTokens: 50_000,
        priceTable: { [provider.id]: { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } }
      }
    }
  );

test("a block-mode spend budget accepts the wrapper, and the output cap reaches the vendor", async () => {
  const { result, requests } = await withReplay({ exchanges: RECORDED }, () =>
    ask(maskEmails(createProviderFromModel("openai:gpt-4o-mini")))
  );
  assert.equal(requests.length, 1);
  assert.equal(typeof (requests[0]!.body as { max_output_tokens?: unknown }).max_output_tokens, "number");
  assert.match(result.content as string, /reset link/);
});

test("a wrapper that drops the declarations is refused before any request", async () => {
  // No exchanges: a request would fail the replay with a mismatch instead of this error.
  await assert.rejects(
    withReplay({ exchanges: [] }, () => {
      const inner = createProviderFromModel("openai:gpt-4o-mini");
      return ask({ id: inner.id, supports: inner.supports, generate: (r) => inner.generate(r) });
    }),
    (error: Error) =>
      error.name === "OmegaSpendBudgetExceededError" &&
      /does not declare provider-side maxOutputTokens enforcement/.test(error.message)
  );
});

test("the no-key runner prints the answer, then what OpenAI received", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "answer: I can help unlock that account. Check your inbox for a reset link.",
    "OpenAI received: My login [email] is locked. Can you help?"
  ]);
});

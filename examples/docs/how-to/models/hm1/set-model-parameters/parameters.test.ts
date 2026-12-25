// Tests for the model-parameters how-to: where each parameter is set, and the request body each
// provider sends, against recorded replies in each vendor's own wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_MODEL_REQUEST_TIMEOUT_MS, agent, runAgent } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { ANSWER } from "./check.ts";
import { anthropic, gemini, main, namer, openai, openaiWithDeadline } from "./parameters.ts";

delete process.env.OMEGA_ANTHROPIC_ADAPTIVE_MAX_TOKENS;
const answer = (model: string) => replyExchange(model, { text: ANSWER });

test("step 1: the temperature goes on the spec, as agent({ temperature }) would put it; nothing else changes", () => {
  assert.equal(agent({ name: "N", instructions: "x", temperature: 0.2 }).spec.temperature, 0.2);
  const base = agent({ name: "Namer", instructions: "Suggest one name, and nothing else.", model: MODELS.openai });
  assert.equal("temperature" in base.spec, false);
  const steady = namer(MODELS.openai);
  assert.equal(steady.spec.temperature, 0.2);
  assert.deepEqual({ ...steady.spec, temperature: undefined }, { ...base.spec, temperature: undefined });
});

test("check that it works: OpenAI receives max_output_tokens, and no temperature, which GPT-6 refuses, or reasoning field", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [answer(MODELS.openai)] }, () => main());
  assert.equal(result.content, ANSWER);
  const { body } = requests[0]!;
  assert.equal(body.model, "gpt-6-luna");
  assert.equal("temperature" in body, false);
  assert.equal(body.max_output_tokens, 300);
  assert.equal("reasoning" in body, false);
});

test("without the spec's temperature, no temperature is sent and the vendor's default applies", async () => {
  const { requests } = await withReplay({ exchanges: [answer(MODELS.anthropic)] }, () => {
    const provider = anthropic();
    return runAgent({ name: "Namer", instructions: "Suggest one name.", model: provider.id }, "Name a bakery.", {
      providers: [provider]
    });
  });
  assert.equal("temperature" in requests[0]!.body, false);
});

test("a spend budget's smaller per-call cap wins over maxOutputTokens", async () => {
  const { requests } = await withReplay({ exchanges: [answer(MODELS.openai)] }, () => {
    const provider = openai();
    return runAgent(namer(provider.id), "Name a bakery.", {
      providers: [provider],
      spendBudget: {
        maxRunUsd: 1,
        reserveOutputTokens: 100,
        priceTable: { [provider.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 5 } }
      }
    });
  });
  assert.equal(requests[0]!.body.max_output_tokens, 100);
});

test("variation: Anthropic sends max_tokens and the temperature; with thinking on, it drops the temperature", async (t) => {
  t.mock.method(console, "log", () => {});
  const plain = await withReplay({ exchanges: [answer(MODELS.anthropic)] }, () => main(anthropic()));
  assert.equal(plain.requests[0]!.body.max_tokens, 300);
  assert.equal(plain.requests[0]!.body.temperature, 0.2);
  assert.equal("thinking" in plain.requests[0]!.body, false);

  const thinking = await withReplay({ exchanges: [answer(MODELS.anthropic)] }, () => main(anthropic("low")));
  const body = thinking.requests[0]!.body;
  assert.equal("temperature" in body, false);
  assert.deepEqual(body.thinking, { type: "adaptive" });
  assert.deepEqual(body.output_config, { effort: "low" });
  assert.equal(body.max_tokens, 32000, "adaptive thinking raises max_tokens to its floor");
});

test("variation: a Chat Completions route sends reasoning_effort, and no output limit of its own", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: [answer(MODELS.google)] }, () => main(gemini()));
  const { body } = requests[0]!;
  assert.equal(body.reasoning_effort, "low");
  assert.equal(body.temperature, 0.2);
  assert.equal("max_tokens" in body, false);
});

test("variation: timeoutMs aborts a call the vendor never answers, and the run fails with TimeoutError", async (t) => {
  // Like a real request that never answers, the stand-in holds the process open until it is aborted. It is marked
  // as a test's stand-in, so the provider, built with no `fetch`, calls it.
  const guarded = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = markTestFetch(((_input: string | URL | Request, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      sent += 1;
      const socket = setTimeout(() => {}, 60_000);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(socket);
        reject(init.signal!.reason);
      });
    })) as typeof fetch);
  t.after(() => {
    globalThis.fetch = guarded;
  });
  const started = Date.now();
  await assert.rejects(main(openaiWithDeadline(200)), { name: "TimeoutError", message: "The operation was aborted due to timeout: the model call received nothing for 200 ms (timeoutMs, the idle limit). To wait longer, pass a larger timeoutMs, or 0 to turn this limit off." });
  const waited = Date.now() - started;
  assert.equal(sent, 1, "one request, not retried");
  assert.ok(waited >= 150 && waited < 5_000, `waited ${waited} ms for a 200 ms deadline`);
});

test("variation: with no timeoutMs, the idle limit is five minutes", () => {
  assert.equal(DEFAULT_MODEL_REQUEST_TIMEOUT_MS, 300_000);
});

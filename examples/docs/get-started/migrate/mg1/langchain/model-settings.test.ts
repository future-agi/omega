// ChatOpenAI's constructor parameters, ported: temperature, the output cap and parallel_tool_calls
// reach every request at the base URL, which OPENAI_BASE_URL moves; timeoutMs aborts a request that
// never answers; a 503 is sent again, as LangChain's default retries do; a 401 is not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, withReplay } from "@omega/core/testing";
import { main } from "./model-settings.ts";
import { failure, SETTINGS, SETTINGS_BODY, WEATHER_ANSWER } from "./replies.ts";

test("the settings reach every request, at the base URL", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: SETTINGS }, main);
  assert.equal(result.content, WEATHER_ANSWER);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.url, "https://api.openai.com/v1/responses");
    assert.equal(request.body.model, "gpt-4o-mini");
    for (const [key, value] of Object.entries(SETTINGS_BODY)) assert.equal(request.body[key], value);
  }
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[WEATHER_ANSWER]]);
});

test("a 503 is sent again, and the run goes on", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [failure(503), ...SETTINGS] }, main);
  assert.equal(result.content, WEATHER_ANSWER);
  assert.equal(requests.length, 3);
});

test("a 401 is not sent again", async (t) => {
  t.mock.method(console, "log", () => {});
  await withReplay({ exchanges: [failure(401)] }, () => assert.rejects(main(), /401/));
});

test("OPENAI_BASE_URL moves every request to another host", async (t) => {
  t.mock.method(console, "log", () => {});
  const proxy = "https://llm-proxy.example.com/v1";
  process.env.OPENAI_BASE_URL = proxy;
  t.after(() => delete process.env.OPENAI_BASE_URL);
  const moved = SETTINGS.map((exchange) => ({
    ...exchange,
    request: { ...exchange.request, url: `${proxy}/responses` }
  }));
  const { result, requests } = await withReplay({ exchanges: moved }, main);
  assert.equal(result.content, WEATHER_ANSWER);
  const urls = requests.map((request) => request.url);
  assert.deepEqual(urls, [`${proxy}/responses`, `${proxy}/responses`]);
});

test("timeoutMs aborts a request that never answers, and the run fails", async (t) => {
  t.mock.method(console, "log", () => {});
  // The provider's idle limit is a timer of timeoutMs, started while it waits on the vendor. Record
  // it, and let the 30-second limit fire after 20 ms so the test does not wait 30 seconds.
  const realSetTimeout = globalThis.setTimeout;
  const deadlines: number[] = [];
  t.mock.method(globalThis, "setTimeout", ((handler: () => void, ms?: number) => {
    if (ms !== 30_000) return realSetTimeout(handler, ms);
    deadlines.push(ms);
    return realSetTimeout(handler, 20);
  }) as typeof setTimeout);
  let sent = 0;
  const hang = (_input: unknown, init?: RequestInit) => {
    sent += 1;
    return new Promise<Response>((_resolve, reject) => {
      // A real request's socket keeps the process alive; AbortSignal.timeout's timer does not.
      const open = setTimeout(() => {}, 60_000);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(open);
        reject(init.signal!.reason);
      });
    });
  };
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch(hang as typeof fetch);
  t.after(() => {
    globalThis.fetch = previous;
  });
  await assert.rejects(main(), { name: "TimeoutError" });
  assert.deepEqual(deadlines, [30_000]); // the provider's deadline is timeoutMs
  assert.equal(sent, 1); // a timed-out request may have reached the vendor, so it is not sent again
});

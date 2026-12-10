// fetch: every request goes through the function given. timeoutMs: a server that never answers is
// abandoned after the deadline, and the run rejects with the abort.
import assert from "node:assert/strict";
import { test } from "node:test";
import { vendorReply, withReplay } from "@omega/core/testing";
import { main } from "./transport.ts";

test("the provider's own fetch sends every request", async () => {
  const proxied: string[] = [];
  const exchange = { request: { url: "https://llm.internal.example/v1/chat/completions" }, response: vendorReply("groq:openai/gpt-oss-120b", { text: "Lisbon." }) };
  const { result } = await withReplay({ exchanges: [exchange] }, () => {
    const replayFetch = globalThis.fetch;
    return main(async (input, init) => {
      proxied.push(String(input));
      return replayFetch(input, init);
    });
  });
  assert.equal(result.content, "Lisbon.");
  assert.deepEqual(proxied, ["https://llm.internal.example/v1/chat/completions"]);
});

test("a hung request is aborted at timeoutMs", async () => {
  // Like a real request that never answers, the stand-in holds the process open until it is aborted.
  const hang: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      const socket = setTimeout(() => {}, 60_000);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(socket);
        reject(init.signal!.reason);
      });
    });
  const started = Date.now();
  await assert.rejects(main(hang, 50), (error: Error) => {
    assert.equal(error.name, "TimeoutError");
    return true;
  });
  assert.ok(Date.now() - started < 5_000);
});

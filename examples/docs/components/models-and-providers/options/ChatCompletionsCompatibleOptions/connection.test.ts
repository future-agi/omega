// token() is called for every request, so a rotated token is used as soon as it changes; it wins
// over apiKey. defaultHeaders go on every request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chatCompletionsModel, runAgent } from "@omega/core";
import { installReplayFetch, markTestFetch, type ReplayExchange, vendorReply } from "@omega/core/testing";
import { main } from "./connection.ts";

const URL = "https://llm.internal.example/v1/chat/completions";
const reply = (text: string): ReplayExchange => ({
  request: { url: URL, expect: { model: "qwen2.5-7b-instruct" } },
  response: vendorReply("groq:openai/gpt-oss-120b", { text })
});

/** Install the replay and record the raw Authorization and x-team headers of each request. */
function recordHeaders(t: { after: (fn: () => void) => void }, exchanges: ReplayExchange[]) {
  const replay = installReplayFetch({ exchanges });
  const replayFetch = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push(`${headers.get("authorization") ?? "(none)"} | x-team=${headers.get("x-team") ?? "(none)"}`);
    return replayFetch(input, init);
  }) as typeof fetch);
  t.after(() => { globalThis.fetch = replayFetch; replay.restore(); });
  return { replay, seen };
}

test("a new token for each request, and the default header on every one", async (t) => {
  const { replay, seen } = recordHeaders(t, [reply("Lisbon."), reply("Madrid.")]);
  let n = 0;
  const results = await main(async () => `token-${++n}`);
  replay.assertDone();
  assert.deepEqual(results.map((r) => r.content), ["Lisbon.", "Madrid."]);
  assert.deepEqual(seen, ["Bearer token-1 | x-team=support", "Bearer token-2 | x-team=support"]);
});

test("token wins over apiKey; apiKey alone is sent as a bearer key", async (t) => {
  const { replay, seen } = recordHeaders(t, [reply("One."), reply("Two.")]);
  for (const auth of [{ apiKey: "static-key", token: () => "fresh-token" }, { apiKey: "static-key" }]) {
    const provider = chatCompletionsModel({ id: "gw", baseUrl: "https://llm.internal.example/v1", model: "qwen2.5-7b-instruct", ...auth });
    await runAgent({ name: "H", instructions: "Hi.", model: "gw" }, "hi", { providers: [provider] });
  }
  replay.assertDone();
  assert.deepEqual(seen, ["Bearer fresh-token | x-team=(none)", "Bearer static-key | x-team=(none)"]);
});

test("the id is the agent's model; a baseUrl with or without a trailing slash posts to /chat/completions", async (t) => {
  const { replay } = recordHeaders(t, [reply("Yes.")]);
  const provider = chatCompletionsModel({ id: "gw", baseUrl: "https://llm.internal.example/v1/", model: "qwen2.5-7b-instruct" });
  const result = await runAgent({ name: "H", instructions: "Hi.", model: "gw" }, "hi", { providers: [provider] });
  replay.assertDone();
  assert.equal(result.content, "Yes.");
  assert.equal(replay.requests[0]!.url, URL);
});

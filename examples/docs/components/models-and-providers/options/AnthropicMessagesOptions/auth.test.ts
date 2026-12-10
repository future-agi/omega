// apiKey mode sends the key as x-api-key. On a 401, onUnauthorized runs once and the request is sent
// again with the key token() returns now. oauth mode is tested in oauth.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { installReplayFetch, markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { failure } from "../../recorded-failures.ts";
import { main } from "./auth.ts";
import { main as endpoint } from "./endpoint.ts";

const MESSAGES = "https://api.anthropic.com/v1/messages";

test("a 401 refreshes the key once and resends", async (t) => {
  const replay = installReplayFetch({ exchanges: [failure(401, MESSAGES), replyExchange(MODELS.anthropic, { text: "Lisbon." })] });
  const replayFetch = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    sent.push(`x-api-key=${headers.get("x-api-key")} authorization=${headers.get("authorization") ?? "(none)"}`);
    return replayFetch(input, init);
  }) as typeof fetch);
  t.after(() => { globalThis.fetch = replayFetch; replay.restore(); });

  let key = "expired-key";
  let refreshes = 0;
  const result = await main(async () => key, async () => { refreshes += 1; key = "fresh-key"; });
  replay.assertDone();
  assert.equal(result.content, "Lisbon.");
  assert.equal(refreshes, 1);
  assert.deepEqual(sent, ["x-api-key=expired-key authorization=(none)", "x-api-key=fresh-key authorization=(none)"]);
  assert.equal(replay.requests[0]!.headers["anthropic-version"], "2023-06-01");
});

test("a second 401 fails the call", async () => {
  await assert.rejects(
    withReplay({ exchanges: [failure(401, MESSAGES), failure(401, MESSAGES)] }, () => main(async () => "bad-key", async () => {})),
    /Model provider claude failed: 401/
  );
});

test("baseUrl, defaultHeaders and fetch", async () => {
  const through: string[] = [];
  const exchange = { request: { url: "https://anthropic-proxy.internal.example/v1/messages" }, response: replyExchange(MODELS.anthropic, { text: "Lisbon." }).response };
  const { result, requests } = await withReplay({ exchanges: [exchange] }, () => {
    const replayFetch = globalThis.fetch;
    return endpoint((async (input: string | URL | Request, init?: RequestInit) => { through.push(String(input)); return replayFetch(input, init); }) as typeof fetch);
  });
  assert.equal(result.content, "Lisbon.");
  assert.deepEqual(through, ["https://anthropic-proxy.internal.example/v1/messages"]);
  assert.equal(requests[0]!.headers["x-team"], "support");
});

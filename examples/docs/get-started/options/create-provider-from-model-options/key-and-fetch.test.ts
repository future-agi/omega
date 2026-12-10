// Each option's effect on the request the provider sends: the Authorization header it carries (an empty env map refuses and sends none), and
// the fetch that sends it. The replay's own fetch answers every request with OpenAI's recorded replies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { installReplayFetch, markTestFetch } from "@omega/core/testing";
import { RECORDED } from "../../hello-no-key.ts";
import { emptyMap, main } from "./key-and-fetch.ts";

test("apiKey beats the environment, env replaces process.env, and fetch sends the requests", async (t) => {
  const replay = installReplayFetch({ exchanges: [...RECORDED, ...RECORDED, ...RECORDED, ...RECORDED] });
  const replayFetch = globalThis.fetch;
  const viaGlobal: string[] = [];
  const viaProxy: string[] = [];
  const header = (init?: RequestInit) => new Headers(init?.headers).get("authorization") ?? "(none)";
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    viaGlobal.push(header(init));
    return replayFetch(input, init);
  }) as typeof fetch);
  const proxy = (async (input: string | URL | Request, init?: RequestInit) => {
    viaProxy.push(header(init));
    return replayFetch(input, init);
  }) as typeof fetch;
  process.env.OPENAI_API_KEY = "key-from-environment";
  t.after(() => {
    delete process.env.OPENAI_API_KEY;
    globalThis.fetch = replayFetch;
    replay.restore();
  });

  const results = await main("key-from-vault", proxy);
  replay.assertDone();

  assert.equal(results.length, 4);
  assert.deepEqual(viaGlobal, [
    "Bearer key-from-environment", // (1) no options: OPENAI_API_KEY from process.env
    "Bearer key-from-environment",
    "Bearer key-from-vault", // (2) apiKey wins over OPENAI_API_KEY
    "Bearer key-from-vault",
    "Bearer key-from-vault", // (3) env replaces process.env as the place the key is read from
    "Bearer key-from-vault"
  ]);
  // (4) fetch: the proxied provider's two requests never touched the global fetch.
  assert.deepEqual(viaProxy, ["Bearer key-from-environment", "Bearer key-from-environment"]);
});

test("env is the only place the key is read from: an empty map refuses, names the variable and sends nothing", async (t) => {
  process.env.OPENAI_API_KEY = "key-from-environment";
  t.after(() => {
    delete process.env.OPENAI_API_KEY;
  });
  const requests: string[] = [];
  const message = await emptyMap((async (input: string | URL | Request) => {
    requests.push(String(input));
    return new Response("{}");
  }) as typeof fetch);
  assert.match(message ?? "", /^No API key for openai\. Set OPENAI_API_KEY and run again\./);
  assert.doesNotMatch(message ?? "", /key-from-environment/, "the environment's key is not used");
  assert.deepEqual(requests, [], "no request is sent");
});

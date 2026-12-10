// Each option's effect on the request the provider sends: the Authorization header it carries, and
// the fetch that sends it. The key is read when the provider is built.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderFromModel, runAgent } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { installReplayFetch, markTestFetch, replyExchange } from "@omega/core/testing";
import { main } from "./key-and-fetch.ts";

const header = (init?: RequestInit) => new Headers(init?.headers).get("authorization") ?? "(none)";

test("apiKey beats the environment, env replaces process.env, and fetch sends the requests", async (t) => {
  const answers = [1, 2, 3, 4].map((n) => replyExchange(MODELS.openai, { id: String(n), text: "Lisbon." }));
  const replay = installReplayFetch({ exchanges: answers });
  const replayFetch = globalThis.fetch;
  const viaGlobal: string[] = [];
  const viaProxy: string[] = [];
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
  assert.deepEqual(results.map((result) => result.content), ["Lisbon.", "Lisbon.", "Lisbon.", "Lisbon."]);
  assert.deepEqual(viaGlobal, [
    "Bearer key-from-environment", // no options: OPENAI_API_KEY from process.env
    "Bearer key-from-vault", // apiKey wins over OPENAI_API_KEY
    "Bearer key-from-vault" // env replaces process.env as the place the key is read from
  ]);
  assert.deepEqual(viaProxy, ["Bearer key-from-environment"], "the proxied provider never used the global fetch");
});

test("an env map without the variable sends no key, and a key set after the build is not read", async (t) => {
  const replay = installReplayFetch({ exchanges: [replyExchange(MODELS.openai, { text: "Hello." }), replyExchange(MODELS.openai, { id: "2", text: "Hello." })] });
  const replayFetch = globalThis.fetch;
  const seen: string[] = [];
  const recording = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push(header(init));
    return replayFetch(input, init);
  }) as typeof fetch;
  delete process.env.OPENAI_API_KEY;
  t.after(() => { delete process.env.OPENAI_API_KEY; replay.restore(); });

  const emptyMap = createProviderFromModel("openai:gpt-4o-mini", { env: {}, fetch: recording });
  const builtEarly = createProviderFromModel("openai:gpt-4o-mini", { fetch: recording });
  process.env.OPENAI_API_KEY = "set-after-the-build";
  for (const provider of [emptyMap, builtEarly]) {
    await runAgent({ name: "Greeter", instructions: "Say hello.", model: provider.id }, "hi", { providers: [provider] });
  }
  replay.assertDone();
  assert.deepEqual(seen, ["(none)", "(none)"]);
});

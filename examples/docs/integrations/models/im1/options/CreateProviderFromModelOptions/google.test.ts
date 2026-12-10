// createProviderFromModel on the google: route: where the key comes from decides the Authorization
// header of each request, and a custom fetch sends that provider's requests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { recordKeyHeaders } from "../../wire-summary.ts";
import { main } from "./google.ts";

test("google: environment, apiKey, GEMINI_API_KEY map, GOOGLE_API_KEY map and fetch each change the Authorization header", async (t) => {
  process.env.GEMINI_API_KEY = "env-key";
  t.after(() => { delete process.env.GEMINI_API_KEY; });
  const reply = (id: string) => replyExchange(MODELS.google, { id, text: "Lisbon." });
  let proxied = 0;
  const keys: { seen: Record<string, string | null>[] } = { seen: [] };
  const { result } = await withReplay({ exchanges: ["1", "2", "3", "4", "5"].map(reply) }, async () => {
    const recorder = recordKeyHeaders();
    keys.seen = recorder.seen;
    try {
      const proxy = ((input: string | URL | Request, init?: RequestInit) => { proxied += 1; return globalThis.fetch(input, init); }) as typeof fetch;
      return await main("vault-key", proxy);
    } finally {
      recorder.restore();
    }
  });
  assert.equal(result.length, 5);
  assert.deepEqual(keys.seen.map((headers) => headers.authorization ?? "(none)"), [
    "Bearer env-key", // (1) GEMINI_API_KEY from process.env
    "Bearer vault-key", // (2) apiKey
    "Bearer vault-key", // (3) env map
    "Bearer vault-key", // (4) GOOGLE_API_KEY, read when GEMINI_API_KEY is not set
    "Bearer env-key" // (5) the environment's key, through the proxy
  ]);
  assert.equal(proxied, 1, "only the fifth provider's request went through the proxy");
});

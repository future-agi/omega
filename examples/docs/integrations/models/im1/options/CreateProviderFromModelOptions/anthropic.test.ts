// createProviderFromModel on the anthropic: route: where the key comes from decides the x-api-key
// header of each request, and a custom fetch sends that provider's requests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { recordKeyHeaders } from "../../wire-summary.ts";
import { main } from "./anthropic.ts";

test("anthropic: environment, apiKey, env map, empty env and fetch each change the x-api-key header", async (t) => {
  process.env.ANTHROPIC_API_KEY = "env-key";
  t.after(() => { delete process.env.ANTHROPIC_API_KEY; });
  const reply = (id: string) => replyExchange(MODELS.anthropic, { id, text: "Lisbon." });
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
  assert.deepEqual(keys.seen.map((headers) => headers["x-api-key"] ?? "(none)"), [
    "env-key", // (1) ANTHROPIC_API_KEY from process.env
    "vault-key", // (2) apiKey
    "vault-key", // (3) env map
    "", // (4) no key: an empty x-api-key
    "env-key" // (5) the environment's key, through the proxy
  ]);
  assert.equal(proxied, 1, "only the fifth provider's request went through the proxy");
});

test("anthropic: the key never travels as a bearer token", async () => {
  process.env.ANTHROPIC_API_KEY = "env-key";
  const keys: { seen: Record<string, string | null>[] } = { seen: [] };
  try {
    await withReplay({ exchanges: ["1", "2", "3", "4", "5"].map((id) => replyExchange(MODELS.anthropic, { id, text: "Lisbon." })) }, async () => {
      const recorder = recordKeyHeaders();
      keys.seen = recorder.seen;
      try {
        return await main("vault-key", globalThis.fetch);
      } finally {
        recorder.restore();
      }
    });
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
  }
  assert.deepEqual(keys.seen.map((headers) => headers.authorization ?? "(none)"), ["(none)", "(none)", "(none)", "(none)", "(none)"]);
});

// The same two wrappers, nested two ways, send a different number of requests to OpenAI.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./compose.ts";
import { EXCHANGES, main as noKey } from "./compose-no-key.ts";

test("retry inside the router: OpenAI twice, then Anthropic", async () => {
  const { result, requests } = await withReplay({ exchanges: EXCHANGES["retry-then-fallback"] }, () =>
    main("retry-then-fallback")
  );
  assert.deepEqual(requests.map((r) => new URL(r.url).hostname), [
    "api.openai.com",
    "api.openai.com",
    "api.anthropic.com"
  ]);
  assert.equal(result.content, "Yes, from 9 to 6.");
});

test("retry outside the router: the router falls back at once, and retry never fires", async () => {
  const { result, requests } = await withReplay({ exchanges: EXCHANGES["fallback-first"] }, () =>
    main("fallback-first")
  );
  assert.deepEqual(requests.map((r) => new URL(r.url).hostname), ["api.openai.com", "api.anthropic.com"]);
  assert.equal(result.content, "Yes, from 9 to 6.");
});

test("the no-key runner prints the route each order took", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "retry-then-fallback: openai, openai, anthropic -> Yes, from 9 to 6.",
    "fallback-first: openai, anthropic -> Yes, from 9 to 6."
  ]);
});

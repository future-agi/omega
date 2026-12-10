// routePolicyStore: a candidate policy changes nothing; once promoted, the agent's router id resolves
// to the provider the policy ranks first, and the failing vendor is no longer called.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./route-policy-store.ts";
import { RECORDED, main as noKey } from "./route-policy-store-no-key.ts";

test("only a promoted policy re-routes the call", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await noKey();
  assert.equal(result.recommendation.action, "promote-stable-provider");
  assert.equal(result.recommendation.routePriorities[0]!.providerId, "anthropic:claude-sonnet-4-6");
  const hosts = requests.map((r) => new URL(r.url).hostname);
  assert.deepEqual(hosts.slice(6), ["api.openai.com", "api.anthropic.com", "api.anthropic.com"]);
  assert.equal(result.before.content, "Yes, from 9 to 6.");
  assert.equal(result.after.content, "Yes, from 9 to 6.");
});

test("main returns the recommendation and both routed runs", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  assert.equal(requests.length, 9);
  assert.equal(result.after.content, "Yes, from 9 to 6.");
});

test("the no-key runner prints the recommendation and the routes taken", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "recommendation: promote-stable-provider",
    "first route: anthropic:claude-sonnet-4-6 (priority 10)",
    "candidate policy: openai, anthropic",
    "promoted policy:  anthropic"
  ]);
});

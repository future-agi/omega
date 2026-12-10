// The traced router runs the route-policy examples read: five routed calls, two of them fallbacks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withRouterReplies } from "./router-replies.ts";
import { main } from "./router-trace.ts";

test("the trace records each routed call, with the fallback failures of the first two", async () => {
  const { result: events, requests } = await withRouterReplies(main);
  assert.equal(requests.length, 7);
  const routed = events
    .filter((event) => event.kind === "model.responded")
    .map((event) => event.data.modelRouter as { routerId: string; providerId: string; fallbackFailures?: string[] });
  assert.deepEqual(routed.map((route) => `${route.routerId}:${route.providerId}`), [
    "support-model:anthropic:claude-sonnet-4-6",
    "support-model:anthropic:claude-sonnet-4-6",
    "support-model:openai:gpt-4o-mini",
    "support-model:openai:gpt-4o-mini",
    "billing-model:openai:gpt-4o-mini"
  ]);
  assert.equal(routed.filter((route) => (route.fallbackFailures ?? []).length > 0).length, 2);
});

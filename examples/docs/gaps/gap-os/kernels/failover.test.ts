// Provider failover, keyless: the real OpenAI and Anthropic provider code runs against recorded
// responses in each vendor's wire format, including OpenAI's 503. The breaker, the device registry
// and the agent run are the real ones.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main as output } from "./failover-output.ts";
import { OUTAGE } from "./failover-replies.ts";
import { main } from "./failover.ts";

export const EXPECTED = [
  "call 1, OpenAI returns 503:",
  "  device openai:gpt-4o-mini: up -> down",
  "  failover openai:gpt-4o-mini -> anthropic:claude-sonnet-4-6",
  "  answer: Yes, billing is up.",
  "  models, healthiest first: anthropic:claude-sonnet-4-6, openai:gpt-4o-mini",
  "call 2, breaker open:",
  "  answer: Yes, search is up.",
  "  models, healthiest first: anthropic:claude-sonnet-4-6, openai:gpt-4o-mini",
  "call 3, after the cool-down:",
  "  device openai:gpt-4o-mini: down -> degraded",
  "  device openai:gpt-4o-mini: degraded -> up",
  "  answer: Yes, login is up.",
  "  models, healthiest first: openai:gpt-4o-mini, anthropic:claude-sonnet-4-6",
  "breakers: openai:gpt-4o-mini=closed, anthropic:claude-sonnet-4-6=closed"
];

test("a 503 fails over, the open breaker skips the primary, and one probe brings it back", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay(OUTAGE, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.deepEqual(
    requests.map((request) => new URL(request.url).hostname),
    ["api.openai.com", "api.anthropic.com", "api.anthropic.com", "api.openai.com"],
    "call 2 never reached OpenAI: the open breaker routed around it"
  );
  assert.equal(requests[1]!.view.system, "Answer in one short sentence.", "the backup saw the same agent");
  assert.equal(result.registry.get("openai:gpt-4o-mini")?.health, "up");
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});

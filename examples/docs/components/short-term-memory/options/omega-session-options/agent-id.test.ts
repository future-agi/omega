// agentId's effect: which agent's instructions each request carries.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./agent-id.ts";

test("a pinned session ignores a per-call agentId; an agent id as first argument wins", async () => {
  const exchanges = ["01", "02", "03", "04"].map((n) => replyExchange(MODELS.openai, { id: n, text: "Hi." }));
  const { result, requests } = await withReplay({ exchanges }, main);

  // Unpinned: the app's default (first registered) agent, then the per-call agentId.
  // Pinned to billing: the per-call agentId is ignored; an agent id as first argument wins.
  assert.deepEqual(result.agents, ["triage", "billing", "billing", "triage"]);
  assert.deepEqual(requests.map((request) => request.view.system), ["Route.", "Bill.", "Bill.", "Route."]);
  // An unknown agent id throws before any request is sent (4 requests, not 5).
  assert.equal(result.unknown, "Unknown agent: refunds");
  assert.equal(requests.length, 4);
});

// The OpenAI Agents SDK port: triage is offered omega_handoff (and the ask tools), the history tutor gets its own
// instructions and tool, its tool really runs, and the result records who answered.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { RECORDED } from "./homework-output.ts";
import { main } from "./homework.ts";

test("triage hands off to the history tutor, whose tool runs before it answers", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);

  assert.deepEqual(result.metadata?.handoffChain, ["triage", "history-tutor"]);
  assert.equal(result.agentId, "history-tutor", "the agent that answered, like lastAgent");
  assert.deepEqual(requests.map((request) => request.view.tools), [
    ["ask_agent", "ask_agent_result", "omega_handoff"],
    ["history_fun_fact", "ask_agent", "ask_agent_result"],
    ["history_fun_fact", "ask_agent", "ask_agent_result"]
  ]);
  assert.equal(
    requests[0]!.view.system,
    "You determine which agent to use based on the user's homework question."
  );
  assert.equal(
    requests[1]!.view.system,
    "You provide assistance with historical queries. Explain events clearly."
  );
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok, call.content]), [
    ["history_fun_fact", true, "Sharks are older than trees."]
  ]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["route: triage -> history-tutor"],
    ["answer: Rome fell to overstretch, civil war and invasions. Fun fact: sharks are older than trees."]
  ]);
});

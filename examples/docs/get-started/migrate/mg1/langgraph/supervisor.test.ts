// createSupervisor, ported: the supervisor is offered only the handoff tool, each expert its own tool
// and a handoff back; four hops visit two experts. Each visit costs two hops of maxHandoffs, and an
// expert that answers without handing back ends the run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { HEADCOUNTS, SUPERVISED, TOTAL } from "./replies.ts";
import { main } from "./supervisor.ts";
import { main as output } from "./supervisor-output.ts";

type Offered = { name: string; parameters: { properties: { agent?: { enum: string[] } } } }[];

test("the supervisor visits each expert and answers after they hand back", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: SUPERVISED }, () => main());
  assert.deepEqual(result.metadata?.handoffChain, [
    "supervisor", "research_expert", "supervisor", "math_expert", "supervisor"
  ]);
  assert.equal(result.agentId, "supervisor");
  assert.equal(result.content, TOTAL);
  assert.equal(requests.length, 7);
});

test("the supervisor is offered omega_handoff and the ask tools; an expert its tool, the ask tools and a handoff back", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: SUPERVISED }, () => main());
  const lead = requests[0]!.body.tools as Offered;
  assert.deepEqual(lead.map((tool) => tool.name), ["ask_agent", "ask_agent_result", "omega_handoff"]);
  assert.deepEqual(lead.find((tool) => tool.name === "omega_handoff")!.parameters.properties.agent!.enum, ["research_expert", "math_expert"]);
  const research = requests[1]!.body.tools as Offered;
  assert.deepEqual(research.map((tool) => tool.name), ["web_search", "ask_agent", "ask_agent_result", "omega_handoff"]);
  assert.deepEqual(research.find((tool) => tool.name === "omega_handoff")!.parameters.properties.agent!.enum, ["supervisor"]);
  assert.ok(requests[3]!.view.messages.some((message) => message.text.includes(HEADCOUNTS)), "the supervisor reads the findings");
});

test("with maxHandoffs 2, the second visit is reported but not run", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: SUPERVISED.slice(0, 4) }, () => main(2));
  assert.deepEqual(result.metadata?.handoffChain, ["supervisor", "research_expert", "supervisor"]);
  assert.equal(result.handoff?.toAgentId, "math_expert");
  assert.equal(requests.length, 4, "the math expert's model is never called");
});

test("an expert that answers without calling omega_handoff ends the run", async (t) => {
  t.mock.method(console, "log", () => {});
  const answersItself = replyExchange(MODELS.openai, { id: "r2", text: HEADCOUNTS }, { toolResultIncludes: ["Amazon 1,551,000"] });
  const { result, requests } = await withReplay({ exchanges: [...SUPERVISED.slice(0, 2), answersItself] }, () => main());
  assert.deepEqual(result.metadata?.handoffChain, ["supervisor", "research_expert"]);
  assert.equal(result.agentId, "research_expert");
  assert.equal(result.content, HEADCOUNTS);
  assert.equal(requests.length, 3);
});

test("the output script prints the chain and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["supervisor -> research_expert -> supervisor -> math_expert -> supervisor"],
    [TOTAL]
  ]);
});

// "Agents asking agents": the planner is offered ask_agent, the travel desk answers in its own run from its own memory,
// and the planner books from the answer. A planner the travel desk does not list is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createExample } from "./agents-asking-agents.ts";
import { main, responder } from "./agents-asking-agents-check.ts";

test("the trip planner asks the travel desk, which answers from its own memory", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, ask, model } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["asked: Travel Desk"],
    ["status: done"],
    ["answer: An aisle seat on the 7:40 train to Lisbon."],
    ["reply: Booked: An aisle seat on the 7:40 train to Lisbon."]
  ]);
  const planner = model.requests.filter((request) => request.agent.id === "trip-planner");
  const desk = model.requests.filter((request) => request.agent.id === "travel-desk");
  assert.ok((planner[0]!.tools ?? []).some((tool) => tool.name === "ask_agent"), "the planner is offered ask_agent");
  assert.equal(desk.length, 1, "the travel desk answers in one run of its own");
  assert.notEqual(ask?.runId, result.id, "the answer comes from another run");
});

test("the travel desk's ask setting admits only the trip planner", async () => {
  const app = await createExample(responder());
  assert.deepEqual(app.getAgent("travel-desk").askPolicy, { from: ["trip-planner"] });
});

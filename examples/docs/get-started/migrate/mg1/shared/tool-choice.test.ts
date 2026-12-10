// The wrapper forces the named tool on the first request only: that request offers just `weather`
// with tool_choice "required", and the request after the tool result offers both tools with no tool
// choice. Without the wrapper, the model is offered both tools and no tool choice. Forcing a tool the
// agent does not have leaves no tool to offer, and the provider refuses the request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderFromModel, runAgent } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { TRIP, TRIP_ANSWER } from "./replies.ts";
import { attractions, forceFirstTool, main, weather } from "./tool-choice.ts";
import { main as output } from "./tool-choice-output.ts";

const QUESTION = "Should I visit San Francisco this weekend?";
const planner = (model: string) => ({
  name: "Trip planner",
  instructions: "Answer in one sentence.",
  model,
  tools: [weather, attractions]
});

test("the first request offers only the forced tool, with tool_choice required", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: TRIP }, main);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0]!.view.tools, ["weather"]);
  assert.equal(requests[0]!.body.tool_choice, "required");
  assert.deepEqual(result.toolResults.map((call) => call.name), ["weather"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ['tool weather: {"location":"San Francisco","temperature":72}'],
    [`answer: ${TRIP_ANSWER}`]
  ]);
});

test("after the tool result, the request offers every tool and sets no tool choice", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: TRIP }, main);
  assert.deepEqual(requests[1]!.view.tools, ["weather", "attractions"]);
  assert.equal("tool_choice" in requests[1]!.body, false);
});

test("without the wrapper, the model is offered both tools and no tool choice", async () => {
  const exchanges = [replyExchange(MODELS.openai, { text: TRIP_ANSWER }, { tools: ["weather", "attractions"] })];
  const { requests } = await withReplay({ exchanges }, () => runAgent(planner(MODELS.openai), QUESTION));
  assert.equal("tool_choice" in requests[0]!.body, false);
});

test("forcing a tool the agent does not have is refused before any request", async () => {
  await withReplay({ exchanges: [] }, () => {
    const model = forceFirstTool(createProviderFromModel(MODELS.openai), "flights");
    return assert.rejects(
      runAgent(planner(model.id), QUESTION, { providers: [model] }),
      /cannot honor toolChoice "required" without a declared tool/
    );
  });
});

test("the output script prints the forced tool call and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ['tool weather: {"location":"San Francisco","temperature":72}'],
    [`answer: ${TRIP_ANSWER}`]
  ]);
});

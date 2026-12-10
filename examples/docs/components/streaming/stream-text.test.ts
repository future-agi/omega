// The deltas of the second model call spell the answer; the first call streams only a tool call.
// Each call opens with started and closes with completed, and the run's result is unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, tool, type ModelStreamEvent } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { withReplay } from "@omega/core/testing";
import { ANSWER, main as output, recorded } from "./stream-text-output.ts";
import { main } from "./stream-text.ts";

test("the callback writes the tool call, then the answer piece by piece", async () => {
  const pieces: string[] = [];
  const { result, requests } = await withReplay({ exchanges: recorded() }, () => main((text) => pieces.push(text)));
  assert.equal(result.content, ANSWER);
  assert.deepEqual(pieces, ["[turn 0: get_weather]\n", "In Lisbon today it is", " sunny and 24 degrees.", "\n"]);
  assert.equal(requests[0]!.body.stream, true);
  assert.equal(await output(), `[turn 0: get_weather]\n${ANSWER}\n`);
});

test("event kinds per model call, in order (raw chunk events left out)", async () => {
  const getWeather = tool({
    name: "get_weather",
    description: "Today's forecast for a city.",
    inputSchema: { city: "string" },
    execute: ({ city }: { city: string }) => ({ city, forecast: "sunny, 24 degrees" })
  });
  const kinds: string[][] = [[], []];
  let raw = 0;
  await withReplay({ exchanges: recorded() }, () => runAgent(
    { name: "Weather helper", instructions: "Call get_weather, then answer in one sentence.", model: MODELS.openai, tools: [getWeather] },
    "What's the weather in Lisbon today?",
    {
      run: {
        onModelStreamEvent: (event: ModelStreamEvent, context) => {
          if (event.kind === "model.stream.raw") raw += 1;
          else kinds[context.turn]!.push(event.kind);
        }
      }
    }
  ));
  assert.deepEqual(kinds, [
    ["model.stream.started", "model.stream.tool_call_delta", "model.stream.tool_call", "model.stream.completed"],
    ["model.stream.started", "model.stream.delta", "model.stream.delta", "model.stream.completed"]
  ]);
  assert.ok(raw > 0, "an HTTP provider also passes on every server chunk as model.stream.raw");
});

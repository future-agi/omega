// Stream tokens, live. The first test runs the page's command on OpenAI (needs OPENAI_API_KEY; it
// bills your account). The second runs the page's two handlers on Gemini 3.5 Flash through Vertex
// AI's native streaming route, so the deltas, the tool call and the tool line come from a real
// stream.
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/models/hm2/stream-tokens.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, tool } from "@omega/core";
import { keySkip, runCommand } from "../../../_shared/live-command.ts";
import { liveLog, liveModel } from "../../../_shared/live-model.ts";
import { streamToTerminal, toolsToTerminal } from "./stream-tokens.ts";

test("the page's command on OpenAI streams the tool call and the answer", { skip: keySkip("OPENAI_API_KEY") }, () => {
  const run = runCommand("node", ["--import", "tsx", "examples/docs/how-to/models/hm2/stream-tokens.ts"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /\[calls get_weather \{"city":"Lisbon"\}\]/);
  assert.match(run.stdout, /\[get_weather done\]/);
});

const live = liveModel({ streaming: true });

test("a real stream reaches both handlers: tool call, tool line, then text in pieces", { skip: live.skip }, async () => {
  const pieces: string[] = [];
  const write = (text: string) => pieces.push(text);
  const getWeather = tool({
    name: "get_weather",
    description: "Today's forecast for a city.",
    inputSchema: { city: "string" },
    execute: ({ city }: { city: string }) => ({ city, forecast: "sunny, 24 degrees" })
  });
  await runAgent(
    { name: "Weather helper", instructions: "Call get_weather, then answer in one sentence.", model: live.id!, tools: [getWeather] },
    "What's the weather in Lisbon today?",
    { providers: [live.provider!], streaming: "required", trace: toolsToTerminal(write), run: { onModelStreamEvent: streamToTerminal(write) } }
  );
  const shown = pieces.join("");
  liveLog(`model: ${live.label}`);
  liveLog(shown.trimEnd());
  const textPieces = pieces.filter((piece) => !piece.startsWith("[") && piece !== "\n").length;
  liveLog(`(the answer arrived in ${textPieces} pieces)`);
  assert.match(shown, /\[calls get_weather \{"city":"Lisbon"\}\]\n/);
  assert.match(shown, /\[get_weather done\]\n/);
  assert.match(shown, /sunny|24/i);
  assert.ok(shown.indexOf("[get_weather done]") < shown.search(/sunny|24/i), "the tool line comes before the answer");
});

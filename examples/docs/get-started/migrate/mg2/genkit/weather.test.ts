// The Genkit port: the Gemini provider code runs against recorded replies, the tool's own code
// answers the call, and the key comes from GEMINI_API_KEY.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { RECORDED, main as output } from "./weather-output.ts";
import { main } from "./weather.ts";

test("the model calls getWeather, the tool runs, and the answer uses its result", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  process.env.GEMINI_API_KEY = "placeholder-key";
  t.after(() => {
    delete process.env.GEMINI_API_KEY;
  });
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);

  assert.equal(
    requests[0]!.url,
    "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
  );
  assert.equal(requests[0]!.headers.authorization, "<redacted>", "the GEMINI_API_KEY value is sent");
  assert.equal(requests[0]!.view.system, "Answer weather questions with the getWeather tool.");
  // A string the tool returns reaches the model JSON-encoded, quotes included.
  assert.deepEqual(requests[1]!.view.toolResults.map((r) => r.output), [
    '"The current weather in Baltimore is 63°F and sunny."'
  ]);
  assert.equal(result.content, "It is 63°F and sunny in Baltimore right now.");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["It is 63°F and sunny in Baltimore right now."]
  ]);
});

test("maxTurns 5 bounds the loop the way Genkit's maxTurns does", async (t) => {
  t.mock.method(console, "log", () => {});
  process.env.GEMINI_API_KEY = "placeholder-key";
  t.after(() => {
    delete process.env.GEMINI_API_KEY;
  });
  const MODEL = "google:gemini-3.5-flash";
  const call = (n: number) =>
    replyExchange(MODEL, {
      id: `0${n}`,
      toolCalls: [{ id: `call_0${n}`, name: "getWeather", arguments: { location: "Baltimore" } }]
    });
  // Five tool turns, then one call that must answer. On the google: route that call carries no tools and no
  // tool_choice (Gemini answers a tool_choice "none" turn empty), so the history is sent as text.
  const exchanges = [1, 2, 3, 4, 5].map(call).concat(
    replyExchange(MODEL, { id: "06", text: "63°F and sunny." }, { tools: [] })
  );
  const { result, requests } = await withReplay({ exchanges }, main);
  assert.equal(requests.length, 6);
  assert.equal(result.toolResults.length, 5);
  assert.equal(result.content, "63°F and sunny.");
});

test("the output script prints the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((c) => c.arguments), [["It is 63°F and sunny in Baltimore right now."]]);
});

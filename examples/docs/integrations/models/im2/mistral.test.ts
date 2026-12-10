// integrations/models/mistral: the minimal example reaches Mistral's OpenAI-compatible endpoint with the
// key from MISTRAL_API_KEY; a tool whose name has a dot is offered under a legal name and mapped back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, tool } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange } from "@omega/core/testing";
import { main as output } from "./mistral-output.ts";
import { main } from "./mistral.ts";
import { checkVendor, expectedOutput, type VendorCase } from "./vendor-checks.ts";
import { captureWire } from "./vendor-wire.ts";

const MISTRAL: VendorCase = {
  model: MODELS.mistral,
  sentModel: "mistral-large-latest",
  endpoint: "https://api.mistral.ai/v1/chat/completions",
  keyVariable: "MISTRAL_API_KEY",
  example: main
};

checkVendor(MISTRAL);

test("the output block prints the endpoint, the headers and the body fields", async () => {
  assert.deepEqual(await output(), expectedOutput(MISTRAL));
});

test("a dotted tool name goes out as weather_today and the call comes back to weather.today", async () => {
  const today = tool({
    name: "weather.today",
    description: "Today's forecast for a city.",
    inputSchema: { city: "string" },
    execute: ({ city }: { city: string }) => ({ city, forecast: "sunny" })
  });
  const call = { id: "call_01", name: "weather_today", arguments: { city: "Lisbon" } };
  const { result } = await captureWire(
    [
      replyExchange(MODELS.mistral, { id: "01", toolCalls: [call] }, { tools: ["weather_today"] }),
      replyExchange(MODELS.mistral, { id: "02", text: "Sunny." }, { toolResultIncludes: ["sunny"] })
    ],
    { MISTRAL_API_KEY: "placeholder-key" },
    () => runAgent({ name: "Helper", instructions: "Use the tool.", model: MODELS.mistral, tools: [today] }, "Lisbon?")
  );
  assert.deepEqual(result.toolResults.map((toolResult) => toolResult.name), ["weather.today"]);
  assert.equal(result.content, "Sunny.");
});

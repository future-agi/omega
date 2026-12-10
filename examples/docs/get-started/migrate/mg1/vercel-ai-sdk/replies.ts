// Recorded OpenAI replies for the "Migrate from the Vercel AI SDK" examples (wire replay: no key, no
// network). The model's words are recorded; the provider, the runtime and the tools run for real.
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange } from "@omega/core/testing";

export const WEATHER_ANSWER = "It is 72 degrees Fahrenheit in San Francisco.";

/** generate-text.ts: one tool call, then the answer. */
export const WEATHER: readonly ReplayExchange[] = [
  replyExchange(
    MODELS.openai,
    {
      id: "01",
      toolCalls: [{ id: "call_01", name: "weather", arguments: { location: "San Francisco" } }],
      usage: { input: 60, output: 12 }
    },
    { system: "Answer in one sentence.", tools: ["weather"], userIncludes: ["What is the weather in San Francisco?"] }
  ),
  replyExchange(
    MODELS.openai,
    { id: "02", text: WEATHER_ANSWER, usage: { input: 90, output: 14 } },
    { toolResultIncludes: ['"temperature":72'] }
  )
];

/** agent-class.ts: two questions to the same agent, one tool turn each. */
export function twoForecasts(): ReplayExchange[] {
  return ["San Francisco", "Oslo"].flatMap((location, index) => [
    replyExchange(
      MODELS.openai,
      { id: `${index}1`, toolCalls: [{ id: `call_${index}1`, name: "weather", arguments: { location } }] },
      { userIncludes: [`What is the weather in ${location}?`] }
    ),
    replyExchange(MODELS.openai, { id: `${index}2`, text: `It is 72 degrees Fahrenheit in ${location}.` })
  ]);
}

export const NAME = "Crumb & Co.";

/** An OpenAI Responses API error with this HTTP status, as the vendor sends it. */
export function failure(status: number): ReplayExchange {
  const message = status === 503 ? "The engine is currently overloaded" : "Invalid request";
  return { request: { url: "https://api.openai.com/v1/responses" }, response: { status, json: { error: { message } } } };
}

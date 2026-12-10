// Recorded OpenAI replies for the "Migrate from LangChain" examples (wire replay: no key, no
// network). The model's words are recorded; the provider, the tool loop and the tools run for real.
// Each exchange also states what the request must show the model.
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange } from "@omega/core/testing";

export const WEATHER_ANSWER = "It's sunny in San Francisco right now.";

/** weather-agent.ts: one tool call, then the answer from the tool's result. */
export const WEATHER: readonly ReplayExchange[] = [
  replyExchange(
    MODELS.openai,
    { id: "01", toolCalls: [{ id: "call_01", name: "get_weather", arguments: { city: "San Francisco" } }] },
    {
      system: "Answer weather questions. Use get_weather.",
      tools: ["get_weather"],
      userIncludes: ["What's the weather in San Francisco?"]
    }
  ),
  replyExchange(
    MODELS.openai,
    { id: "02", text: WEATHER_ANSWER },
    { toolResultIncludes: ["It's always sunny in San Francisco!"] }
  )
];

export const SEARCH_ANSWER = "I found 10 customers named Ada.";

/**
 * search-schema.ts: the first call sends `limit` as a string, which the schema refuses; the model
 * reads the refusal and calls again without it.
 */
export const SEARCH: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "search_database", arguments: { query: "Ada", limit: "ten" } }]
  }),
  replyExchange(
    MODELS.openai,
    { id: "02", toolCalls: [{ id: "call_02", name: "search_database", arguments: { query: "Ada" } }] },
    { toolResultIncludes: ["Invalid input for search_database"] }
  ),
  replyExchange(
    MODELS.openai,
    { id: "03", text: SEARCH_ANSWER },
    { toolResultIncludes: ["Found 10 results for 'Ada'"] }
  )
];

/** An OpenAI Responses API error with this HTTP status, as the vendor sends it. */
export function failure(status: number, url = "https://api.openai.com/v1/responses"): ReplayExchange {
  const message = status === 429 ? "Rate limit reached" : "The server had an error";
  return { request: { url }, response: { status, json: { error: { message } } } };
}

export const CAPITAL = "Lisbon is the capital of Portugal.";

export const RETRIEVAL_ANSWER = "Up to 180 EUR a night in Europe, and 250 USD in North America.";

/** retrieval.ts: the model calls the retrieve tool, then answers from the passages it returned. */
export const RETRIEVAL: readonly ReplayExchange[] = [
  replyExchange(
    MODELS.openai,
    { id: "01", toolCalls: [{ id: "call_01", name: "retrieve", arguments: { query: "hotel night limit" } }] },
    {
      system: "Answer travel questions from what the retrieve tool returns.",
      tools: ["retrieve"],
      userIncludes: ["How much can I spend on a hotel night?"]
    }
  ),
  replyExchange(
    MODELS.openai,
    { id: "02", text: RETRIEVAL_ANSWER },
    { toolResultIncludes: ["A hotel night costs at most 180 EUR"] }
  )
];

export const PARROTS = "Parrots mimic the sounds around them to bond with their flock.";
export const FEATHERS = "Their bright feathers help parrots find mates and recognise each other.";
export const AIRPLANES = "Wings are shaped so that moving air pushes them up, and engines keep the air moving.";

/** chat-model.ts: one run, then two in parallel. Each run is one request with no tools. */
export const CHAT: readonly ReplayExchange[] = [
  { topic: "why parrots talk", text: PARROTS, usage: { input: 24, output: 13 } },
  { topic: "why parrots have colorful feathers", text: FEATHERS, usage: { input: 26, output: 14 } },
  { topic: "how airplanes fly", text: AIRPLANES, usage: { input: 23, output: 18 } }
].map(({ topic, text, usage }, index) =>
  replyExchange(MODELS.openai, { id: `c${index}`, text, usage }, {
    system: "You are a helpful assistant.",
    tools: [],
    userIncludes: [`Explain ${topic} in one sentence.`]
  })
);

/** The request fields model-settings.ts sets on every request that offers tools. */
export const SETTINGS_BODY = { temperature: 0, max_output_tokens: 512, parallel_tool_calls: false } as const;

/** model-settings.ts: one tool call, then the answer; both requests carry the ported settings. */
export const SETTINGS: readonly ReplayExchange[] = [
  replyExchange(
    MODELS.openai,
    { id: "01", toolCalls: [{ id: "call_01", name: "get_weather", arguments: { city: "San Francisco" } }] },
    { model: "gpt-4o-mini", tools: ["get_weather"], body: SETTINGS_BODY }
  ),
  replyExchange(
    MODELS.openai,
    { id: "02", text: WEATHER_ANSWER },
    { body: SETTINGS_BODY, toolResultIncludes: ["It's always sunny in San Francisco!"] }
  )
];

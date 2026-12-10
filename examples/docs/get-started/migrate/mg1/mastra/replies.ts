// Recorded OpenAI replies for the "Migrate from Mastra" examples (wire replay: no key, no network).
// The model's words are recorded; the provider, the runtime, memory and the tools run for real.
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange } from "@omega/core/testing";

export const WEATHER_ANSWER = "It's 21°C and sunny in San Francisco.";

/** weather-agent.ts: one tool call, then the answer. */
export const WEATHER: readonly ReplayExchange[] = [
  replyExchange(
    MODELS.openai,
    { id: "01", toolCalls: [{ id: "call_01", name: "get-weather", arguments: { location: "San Francisco" } }] },
    { tools: ["get-weather"], userIncludes: ["Weather in SF"] }
  ),
  replyExchange(MODELS.openai, { id: "02", text: WEATHER_ANSWER }, { toolResultIncludes: ['"conditions":"sunny"'] })
];

export const NOTED = "Noted: your favorite color is blue.";
export const RECALLED = "Your favorite color is blue.";
export const UNKNOWN = "I don't know your favorite color yet.";

/** memory.ts: remember on one thread, ask on the same thread, then ask on another thread. */
export const MEMORY: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", text: NOTED }),
  replyExchange(MODELS.openai, { id: "02", text: RECALLED }),
  replyExchange(MODELS.openai, { id: "03", text: UNKNOWN })
];

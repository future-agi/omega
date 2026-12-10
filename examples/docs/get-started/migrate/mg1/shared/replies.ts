// Recorded OpenAI replies for the examples several migration pages share (wire replay: no key, no
// network). The model's words are recorded; the provider, the runtime and the tools run for real.
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange } from "@omega/core/testing";

export const WEATHER_ANSWER = "It's sunny in San Francisco right now.";

/** stream.ts: a streamed tool call, then the streamed answer. */
export const STREAM: readonly ReplayExchange[] = [
  replyExchange(
    MODELS.openai,
    { id: "01", toolCalls: [{ id: "call_01", name: "get_weather", arguments: { city: "San Francisco" } }] },
    { stream: true, tools: ["get_weather"] }
  ),
  replyExchange(MODELS.openai, { id: "02", text: WEATHER_ANSWER }, { stream: true })
];

export const CONTACT_JSON = '{"name":"John Doe","email":"john@example.com","phone":"(555) 123-4567"}';

/** contact-info.ts: the model answers with JSON that matches the contract. */
export const CONTACT: readonly ReplayExchange[] = [replyExchange(MODELS.openai, { id: "01", text: CONTACT_JSON })];

export const SQL_ANSWER = "There are 42 open orders. I did not delete the cancelled ones: deletes need a DBA.";

/** approval.ts: the model asks for a read and a delete in one turn, then reports. */
export const SQL: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [
      { id: "call_01", name: "execute_sql", arguments: { query: "SELECT count(*) FROM orders WHERE status = 'open'" } },
      { id: "call_02", name: "execute_sql", arguments: { query: "DELETE FROM orders WHERE status = 'cancelled'" } }
    ]
  }),
  replyExchange(MODELS.openai, { id: "02", text: SQL_ANSWER }, { toolResultIncludes: ["Deletes need a DBA."] })
];

export const FIRST_ANSWER = "Hi Bob, nice to meet you.";
export const SECOND_ANSWER = "Your name is Bob.";
export const OTHER_THREAD_ANSWER = "I don't know your name yet.";

/** thread.ts: two turns on thread 1, then one on thread 2, which must not see thread 1. */
export const THREADS: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", text: FIRST_ANSWER }, { userIncludes: ["Hi! My name is Bob."] }),
  replyExchange(
    MODELS.openai,
    { id: "02", text: SECOND_ANSWER },
    { userIncludes: ["Hi! My name is Bob.", "What's my name?"] }
  ),
  replyExchange(MODELS.openai, { id: "03", text: OTHER_THREAD_ANSWER }, { userIncludes: ["What's my name?"] })
];

export const TRIP_ANSWER = "Yes: it is 72 degrees Fahrenheit in San Francisco this weekend.";

/**
 * tool-choice.ts: the first request offers only `weather`, with `tool_choice: "required"`; the one
 * after the tool result offers both tools again, with no tool choice.
 */
export const TRIP: readonly ReplayExchange[] = [
  replyExchange(
    MODELS.openai,
    { id: "01", toolCalls: [{ id: "call_01", name: "weather", arguments: { location: "San Francisco" } }] },
    { tools: ["weather"], body: { tool_choice: "required" }, userIncludes: ["Should I visit San Francisco this weekend?"] }
  ),
  replyExchange(
    MODELS.openai,
    { id: "02", text: TRIP_ANSWER },
    { tools: ["weather", "attractions"], toolResultIncludes: ['"temperature":72'] }
  )
];

// The output block under "Minimal example" on integrations/models/cohere: runs cohere.ts against
// scripted Cohere replies (no key, no network) and prints where each request went and what it carried.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./cohere.ts";
import { jsonBody, sseResponse, toolNames, withScriptedFetch, type SeenRequest } from "./scripted-fetch.ts";

export const ANSWER = "In Lisbon today it is sunny and 24 degrees.";
export const PLAN = "I will look up the weather in Lisbon.";

/** Cohere's two streamed turns: a plan and a get_weather call, then the answer. */
export const COHERE_TURNS = [
  () =>
    sseResponse([
      { type: "message-start", id: "c-01", delta: { message: { role: "assistant" } } },
      { type: "tool-plan-delta", delta: { message: { tool_plan: PLAN } } },
      {
        type: "tool-call-start",
        index: 0,
        delta: { message: { tool_calls: { id: "get_weather_01", type: "function", function: { name: "get_weather", arguments: "" } } } }
      },
      { type: "tool-call-delta", index: 0, delta: { message: { tool_calls: { function: { arguments: "{\"city\":\"Lisbon\"}" } } } } },
      { type: "tool-call-end", index: 0 },
      { type: "message-end", id: "c-01", delta: { finish_reason: "TOOL_CALL", usage: { tokens: { input_tokens: 812, output_tokens: 31 } } } }
    ]),
  () =>
    sseResponse([
      { type: "message-start", id: "c-02", delta: { message: { role: "assistant" } } },
      { type: "content-start", index: 0, delta: { message: { content: { type: "text", text: "" } } } },
      { type: "content-delta", index: 0, delta: { message: { content: { text: ANSWER } } } },
      { type: "content-end", index: 0 },
      { type: "message-end", id: "c-02", delta: { finish_reason: "COMPLETE", usage: { tokens: { input_tokens: 870, output_tokens: 14 } } } }
    ])
];

function describe(request: SeenRequest, index: number): string[] {
  const body = jsonBody(request);
  const messages = body.messages as { role: string; tool_plan?: string; content?: unknown }[];
  if (index === 0) {
    return [
      `request 1: ${request.method} ${request.url}`,
      ...Object.keys(request.headers).sort().map((name) => `  ${name}: ${request.headers[name]}`),
      `  body: model ${JSON.stringify(body.model)}, tools [${toolNames(body).join(", ")}], stream ${String(body.stream)}`
    ];
  }
  const replayed = messages.find((message) => message.role === "assistant");
  const result = messages.find((message) => message.role === "tool");
  return [
    `request ${index + 1}: ${request.method} ${request.url}`,
    `  body: tool_plan ${JSON.stringify(replayed?.tool_plan)}, tool result ${String(result?.content)}`
  ];
}

export async function main() {
  const print = console.log;
  console.log = () => {};
  try {
    const { result, requests } = await withScriptedFetch(COHERE_TURNS, { COHERE_API_KEY: "<COHERE_API_KEY>" }, example);
    return [...requests.flatMap(describe), `answer: ${String(result.content)}`];
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));

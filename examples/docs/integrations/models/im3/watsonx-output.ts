// The output block under "Minimal example" on integrations/models/watsonx: runs watsonx.ts against
// scripted IBM Cloud IAM and watsonx.ai replies (no key, no network) and prints each request.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./watsonx.ts";
import { jsonBody, jsonResponse, sseResponse, toolNames, withScriptedFetch, type SeenRequest } from "./scripted-fetch.ts";

export const ANSWER = "In Lisbon today it is sunny and 24 degrees.";

const chunk = (choice: Record<string, unknown>, usage?: Record<string, number>) => ({
  id: "chatcmpl-01",
  model_id: "ibm/granite-4-h-small",
  choices: [{ index: 0, ...choice }],
  ...(usage !== undefined ? { usage } : {})
});

/** One IAM exchange, then watsonx's two streamed turns: a get_weather call, then the answer. */
export const WATSONX_TURNS = [
  () => jsonResponse({ access_token: "iam-access-token", refresh_token: "not_supported", token_type: "Bearer", expires_in: 3600 }),
  () =>
    sseResponse([
      chunk({ delta: { role: "assistant", tool_calls: [{ index: 0, id: "chatcmpl-tool-01", type: "function", function: { name: "get_weather", arguments: "" } }] } }),
      chunk({ delta: { tool_calls: [{ index: 0, function: { arguments: "{\"city\":\"Lisbon\"}" } }] } }),
      chunk({ delta: {}, finish_reason: "tool_calls" }, { prompt_tokens: 402, completion_tokens: 21, total_tokens: 423 })
    ]),
  () =>
    sseResponse([
      chunk({ delta: { role: "assistant", content: ANSWER } }),
      chunk({ delta: {}, finish_reason: "stop" }, { prompt_tokens: 455, completion_tokens: 13, total_tokens: 468 })
    ])
];

export const ENV = { WATSONX_AI_APIKEY: "<WATSONX_AI_APIKEY>", WATSONX_AI_PROJECT_ID: "<WATSONX_AI_PROJECT_ID>" };

function describe(request: SeenRequest, index: number): string[] {
  if (index === 0) {
    const form = new URLSearchParams(request.body);
    return [`request 1: ${request.method} ${request.url}`, `  body: grant_type ${form.get("grant_type")}, apikey ${form.get("apikey")}`];
  }
  const body = jsonBody(request);
  const head = `request ${index + 1}: ${request.method} ${request.url}`;
  if (index === 1) {
    return [
      head,
      `  authorization: ${request.headers.authorization}`,
      `  body: model_id ${JSON.stringify(body.model_id)}, project_id ${JSON.stringify(body.project_id)}, tools [${toolNames(body).join(", ")}]`
    ];
  }
  const result = (body.messages as { role: string; content?: unknown }[]).find((message) => message.role === "tool");
  return [head, `  body: tool result ${String(result?.content)}`];
}

export async function main() {
  const print = console.log;
  console.log = () => {};
  try {
    const { result, requests } = await withScriptedFetch(WATSONX_TURNS, ENV, example);
    return [...requests.flatMap(describe), `answer: ${String(result.content)}`];
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));

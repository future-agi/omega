// The output block under "Minimal example" on integrations/models/sap-ai-core: runs sap-ai-core.ts
// against scripted SAP authentication, deployment and orchestration replies (no key, no network) and
// prints each request.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./sap-ai-core.ts";
import { jsonResponse, withScriptedFetch, type SeenRequest } from "./scripted-fetch.ts";

export const ANSWER = "In Lisbon today it is sunny and 24 degrees.";
export const API_URL = "https://api.ai.prod.eu-central-1.aws.ml.hana.ondemand.com";
export const AUTH_URL = "https://my-subaccount.authentication.eu10.hana.ondemand.com";

/** A placeholder service key, shaped like the one SAP BTP gives you. */
export const SERVICE_KEY = {
  clientid: "<clientid>",
  clientsecret: "<clientsecret>",
  url: AUTH_URL,
  identityzone: "my-subaccount",
  serviceurls: { AI_API_URL: API_URL }
};

export const ENV = { AICORE_SERVICE_KEY: JSON.stringify(SERVICE_KEY) };

/** An orchestration stream: one `data:` event per envelope, then `[DONE]`. */
function orchestrationStream(results: readonly Record<string, unknown>[]): Response {
  const events = results.map((finalResult) => ({
    request_id: "6c1f-req",
    final_result: { id: "chatcmpl-01", object: "chat.completion.chunk", created: 1760000000, model: "anthropic--claude-4.5-sonnet", ...finalResult }
  }));
  const text = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** One token, one deployment lookup, then two streamed turns: a get_weather call, then the answer. */
export const SAP_TURNS = [
  () => jsonResponse({ access_token: "sap-oauth-token", token_type: "bearer", expires_in: 43199 }),
  () => jsonResponse({ count: 1, resources: [{ id: "d0a1b2c3", scenarioId: "orchestration", status: "RUNNING" }] }),
  () =>
    orchestrationStream([
      { choices: [{ index: 0, delta: { role: "assistant", content: "", tool_calls: [{ index: 0, id: "call_01", type: "function", function: { name: "get_weather", arguments: "" } }] } }] },
      { choices: [{ index: 0, delta: { content: "", tool_calls: [{ index: 0, function: { arguments: "{\"city\":\"Lisbon\"}" } }] } }] },
      { choices: [{ index: 0, delta: { content: "" }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 380, completion_tokens: 18, total_tokens: 398 } }
    ]),
  () =>
    orchestrationStream([
      { choices: [{ index: 0, delta: { role: "assistant", content: ANSWER } }] },
      { choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }], usage: { prompt_tokens: 431, completion_tokens: 12, total_tokens: 443 } }
    ])
];

interface Envelope {
  readonly config: { readonly modules: { readonly prompt_templating: { readonly prompt?: { readonly template: { role: string; content: string }[]; readonly tools?: { function: { name: string } }[] }; readonly model: { readonly name: string } } } };
  readonly messages_history?: { role: string }[];
  readonly placeholder_values?: Record<string, string>;
}

function describe(request: SeenRequest, index: number): string[] {
  const head = `request ${index + 1}: ${request.method} ${request.url}`;
  if (index === 0) {
    const form = new URLSearchParams(request.body);
    return [head, `  body: grant_type ${form.get("grant_type")}, client_id ${form.get("client_id")}, client_secret ${form.get("client_secret")}`];
  }
  if (index === 1) return [head, `  ai-resource-group: ${request.headers["ai-resource-group"]}`];
  const body = JSON.parse(request.body) as Envelope;
  const templating = body.config.modules.prompt_templating;
  const template = (templating.prompt?.template ?? []).map((message) => `${message.role} ${message.content}`).join(", ");
  const history = (body.messages_history ?? []).map((message) => message.role).join(", ");
  if (index === 2) {
    return [
      head,
      `  authorization: ${request.headers.authorization}`,
      `  body: model ${JSON.stringify(templating.model.name)}, tools [${(templating.prompt?.tools ?? []).map((t) => t.function.name).join(", ")}]`,
      `  history [${history}], template [${template}]`
    ];
  }
  return [head, `  history [${history}], template [${template}]`, `  omega_text_0: ${body.placeholder_values?.omega_text_0}`];
}

export async function main() {
  const print = console.log;
  console.log = () => {};
  try {
    const { result, requests } = await withScriptedFetch(SAP_TURNS, ENV, example);
    return [...requests.flatMap(describe), `answer: ${String(result.content)}`];
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));

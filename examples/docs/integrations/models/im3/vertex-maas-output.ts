// The output block under "Minimal example" on integrations/models/vertex-maas: runs vertex-maas.ts against a
// scripted Google token reply and scripted GLM 5 turns in Vertex AI's OpenAI-compatible wire format (no key, no
// network, a throwaway key file), and prints each request.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as example } from "./vertex-maas.ts";
import { jsonBody, jsonResponse, withScriptedFetch, type SeenRequest } from "./scripted-fetch.ts";

export const ANSWER = "In Lisbon today it is sunny and 24 degrees.";
export const REASONING = "The user wants today's weather in Lisbon, so I call get_weather.";

/** A Chat Completions event stream: one `data:` line per chunk, then `[DONE]`, as Vertex AI's openapi endpoint sends it. */
export function chatStream(chunks: readonly Record<string, unknown>[]): Response {
  const text = [...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`), "data: [DONE]\n\n"].join("");
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
  id: "chatcmpl-01",
  object: "chat.completion.chunk",
  model: "zai-org/glm-5-maas",
  choices: [{ index: 0, delta, finish_reason: finish }]
});
const usage = (prompt: number, completion: number) => ({
  id: "chatcmpl-01",
  object: "chat.completion.chunk",
  model: "zai-org/glm-5-maas",
  choices: [],
  usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
});

/** One Google token exchange, then two streamed GLM turns: reasoning and a get_weather call, then the answer. */
export const MAAS_TURNS = [
  () => jsonResponse({ access_token: "ya29.google-access-token", expires_in: 3600, token_type: "Bearer" }),
  () =>
    chatStream([
      chunk({ role: "assistant", reasoning_content: REASONING }),
      chunk({ tool_calls: [{ index: 0, id: "call_01", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Lisbon\"}" } }] }, "tool_calls"),
      usage(212, 41)
    ]),
  () => chatStream([chunk({ role: "assistant", content: ANSWER }, "stop"), usage(268, 14)])
];

/** A throwaway service-account key file, so the route can sign a token request; the replies above never check it. */
export function standInEnv(extra: Record<string, string> = {}): Record<string, string> {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const file = join(mkdtempSync(join(tmpdir(), "omega-vertex-maas-doc-")), "key.json");
  writeFileSync(file, JSON.stringify({ client_email: "agent@my-project.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString() }));
  return { OMEGA_VERTEX_CREDS: file, OMEGA_VERTEX_PROJECT: "my-project", ...extra };
}

/** Run the example against the scripted replies, with the stand-in marked so the Vertex AI route uses it. */
export function runScripted(env: Record<string, string> = standInEnv()) {
  return withScriptedFetch(MAAS_TURNS, env, example, { markAsTest: true });
}

function describe(request: SeenRequest, index: number): string[] {
  if (index === 0) return [`request 1: ${request.method} ${request.url}`, `  body: grant_type ${new URLSearchParams(request.body).get("grant_type")}, assertion signed with the key file`];
  const body = jsonBody(request);
  const head = `request ${index + 1}: ${request.method} ${request.url}`;
  if (index === 1) {
    const tools = (body.tools as { function: { name: string } }[]).map((tool) => tool.function.name).join(", ");
    return [
      head,
      `  headers: authorization ${request.headers.authorization?.replace(/Bearer .*/, "Bearer <access token>")}`,
      `  body: model ${JSON.stringify(body.model)}, stream ${String(body.stream)}, tools [${tools}]`
    ];
  }
  const messages = body.messages as { role: string; content?: unknown; reasoning_content?: string }[];
  const assistant = messages.find((message) => message.role === "assistant");
  const result = messages.find((message) => message.role === "tool");
  return [head, `  body: assistant reasoning_content ${JSON.stringify(assistant?.reasoning_content)}`, `  body: tool ${String(result?.content)}`];
}

export async function main() {
  const print = console.log;
  console.log = () => {};
  try {
    const { result, requests } = await runScripted();
    return [...requests.flatMap(describe), `answer: ${String(result.content)}`];
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));

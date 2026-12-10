// The output block under "Minimal example" on integrations/models/claude-on-vertex: runs claude-on-vertex.ts
// against scripted Google token and Vertex AI replies (no key, no network, a throwaway key file) and prints each request.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as example } from "./claude-on-vertex.ts";
import { jsonBody, jsonResponse, sseResponse, withScriptedFetch, type SeenRequest } from "./scripted-fetch.ts";

export const ANSWER = "In Lisbon today it is sunny and 24 degrees.";

const message = { id: "msg_01", type: "message", role: "assistant", model: "claude-haiku-4-5", content: [], stop_reason: null, usage: { input_tokens: 402, output_tokens: 1 } };

/** One Google token exchange, then Vertex AI's two streamed turns: a get_weather call, then the answer. */
export const VERTEX_TURNS = [
  () => jsonResponse({ access_token: "ya29.google-access-token", expires_in: 3600, token_type: "Bearer" }),
  () =>
    sseResponse([
      { type: "message_start", message },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_01", name: "get_weather", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"city\":\"Lisbon\"}" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 21 } },
      { type: "message_stop" }
    ]),
  () =>
    sseResponse([
      { type: "message_start", message: { ...message, usage: { input_tokens: 455, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: ANSWER } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 13 } },
      { type: "message_stop" }
    ])
];

/** A throwaway service-account key file, so the route can sign a token request; the replies above never check it. */
export function standInEnv(extra: Record<string, string> = {}): Record<string, string> {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const file = join(mkdtempSync(join(tmpdir(), "omega-claude-vertex-doc-")), "key.json");
  writeFileSync(file, JSON.stringify({ client_email: "agent@my-project.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString() }));
  return { OMEGA_VERTEX_CREDS: file, OMEGA_VERTEX_PROJECT: "my-project", ...extra };
}

function describe(request: SeenRequest, index: number): string[] {
  if (index === 0) return [`request 1: ${request.method} ${request.url}`, `  body: grant_type ${new URLSearchParams(request.body).get("grant_type")}, assertion signed with the key file`];
  const body = jsonBody(request);
  const tools = Array.isArray(body.tools) ? (body.tools as { name: string }[]).map((tool) => tool.name).join(", ") : "";
  const head = `request ${index + 1}: ${request.method} ${request.url}`;
  if (index === 1) {
    return [
      head,
      `  headers: authorization ${request.headers.authorization?.replace(/Bearer .*/, "Bearer <access token>")}, x-api-key ${request.headers["x-api-key"] ?? "none"}, anthropic-version ${request.headers["anthropic-version"] ?? "none"}`,
      `  body: anthropic_version ${JSON.stringify(body.anthropic_version)}, model ${"model" in body ? "set" : "absent"}, max_tokens ${String(body.max_tokens)}, stream ${String(body.stream)}, tools [${tools}]`
    ];
  }
  const last = (body.messages as { content: { type: string; content?: unknown }[] }[]).at(-1)!.content[0]!;
  return [head, `  body: ${last.type} ${typeof last.content === "string" ? last.content : JSON.stringify(last.content)}`];
}

export async function main() {
  const print = console.log;
  console.log = () => {};
  try {
    const { result, requests } = await withScriptedFetch(VERTEX_TURNS, standInEnv(), example);
    return [...requests.flatMap(describe), `answer: ${String(result.content)}`];
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));

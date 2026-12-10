/**
 * Keyless stand-ins for cookbook 05: a service-account key made on the spot, and a `fetch` that plays
 * the two Google endpoints createVertexGeminiProvider calls. Node built-ins only.
 *
 *   POST https://oauth2.googleapis.com/token
 *        the JWT-bearer token exchange; answers with an access token
 *   POST https://<host>/v1/projects/<project>/locations/<location>/endpoints/openapi/chat/completions
 *        Vertex AI's OpenAI-compatible chat endpoint; answers scripted turns as JSON, or as
 *        server-sent events when the request asks for `stream: true`
 *
 * A scripted tool call may carry `thoughtSignature`. The fake puts it where Gemini does, in the call's
 * `extra_content.google.thought_signature`. `fetch.calls` records every request as
 * `{ url, headers, body }`, where `body` is parsed JSON for chat and the raw form string for the token.
 */
import { generateKeyPairSync } from "node:crypto";

export const FAKE_ACCESS_TOKEN = "ya29.fake-access-token";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

/** A throwaway service-account key: the fields a real key file has, and the public half for checks. */
export function demoServiceAccount({ project = "demo-project" } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" }
  });
  return {
    key: {
      type: "service_account",
      project_id: project,
      client_email: `omega-cookbook@${project}.iam.gserviceaccount.com`,
      private_key: privateKey
    },
    publicKey
  };
}

/** `turns` works like the shared fake server's: one entry per chat request, or a function of the body. */
export function fakeVertexFetch({ turns, tokenStatus = 200 }) {
  const calls = [];
  let answered = 0;

  async function vertexFetch(url, init = {}) {
    const href = String(url);
    const isChat = /\/endpoints\/openapi\/chat\/completions$/.test(href);
    const body = isChat ? JSON.parse(init.body) : init.body;
    calls.push({ url: href, headers: { ...init.headers }, body });

    if (href === TOKEN_URL) {
      return tokenStatus === 200
        ? json(200, { access_token: FAKE_ACCESS_TOKEN, expires_in: 3600, token_type: "Bearer" })
        : json(tokenStatus, { error: "invalid_grant", error_description: "fake Vertex: token exchange refused" });
    }
    if (!isChat) return json(404, { error: { message: `fake Vertex: no route for ${href}` } });

    answered += 1;
    const entry = turns[answered - 1];
    if (entry === undefined) return json(500, { error: { message: `fake Vertex: script exhausted at request ${answered}` } });
    const turn = typeof entry === "function" ? entry(body, answered) : entry;
    const toolCalls = (turn.toolCalls ?? []).map((call, index) => ({
      index,
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
      ...(call.thoughtSignature ? { extra_content: { google: { thought_signature: call.thoughtSignature } } } : {})
    }));
    const finishReason = toolCalls.length > 0 ? "tool_calls" : "stop";
    const usage = turn.usage && {
      prompt_tokens: turn.usage.inputTokens,
      completion_tokens: turn.usage.outputTokens,
      total_tokens: turn.usage.inputTokens + turn.usage.outputTokens
    };

    if (body.stream) {
      const chunks = [];
      if (turn.content) chunks.push({ choices: [{ index: 0, delta: { role: "assistant", content: turn.content } }] });
      if (toolCalls.length > 0) chunks.push({ choices: [{ index: 0, delta: { tool_calls: toolCalls } }] });
      chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }], ...(usage ? { usage } : {}) });
      const text = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
      return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    const message = {
      role: "assistant",
      content: turn.content ?? "",
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls.map(({ index, ...call }) => call) } : {})
    };
    return json(200, { choices: [{ index: 0, message, finish_reason: finishReason }], ...(usage ? { usage } : {}) });
  }

  vertexFetch.calls = calls;
  return vertexFetch;
}

function json(status, value) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

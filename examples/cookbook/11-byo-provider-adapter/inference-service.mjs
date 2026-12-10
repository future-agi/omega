/**
 * A stand-in for your own inference service, used by cookbook 11. It speaks a small JSON wire that
 * Omega has no built-in provider for, so the recipe has a real protocol to adapt. Node built-ins only.
 *
 *   POST <baseUrl>/generate          header: authorization: Bearer <key>
 *   request   { model, system, turns, functions, function_mode, max_new_tokens?, temperature? }
 *     turns:     { speaker: "user", text }
 *                { speaker: "model", text, calls: [{ call_id, fn, args }] }
 *                { speaker: "function", call_id, fn, text }
 *     functions: [{ fn, doc, params }]          params is a JSON Schema object
 *     function_mode: "auto" | "off" | "must"
 *   response  { output: { text, calls: [{ call_id, fn, args }] }, stop: "end" | "calls" | "length",
 *               tokens: { prompt, generated } }
 *   errors    non-2xx with { error: { message } }
 *
 * Behind the wire sits a "brain": any Omega ModelProvider. The recipe passes the model from
 * liveOrScripted() (a scripted model keyless, the shared live model when live), so the
 * adapter under test talks HTTP to a real server either way. The service enforces max_new_tokens
 * itself (it cuts the text to that many words and reports stop: "length"), which is what lets the
 * adapter declare honorsMaxOutputTokens: true.
 *
 * Run this file directly for a service that answers the conformance smoke prompt and nothing else,
 * to try `omega model kit` by hand:
 *
 *     INHOUSE_API_KEY=sk-inhouse-local-demo node examples/cookbook/11-byo-provider-adapter/inference-service.mjs
 */

import { createServer } from "node:http";
import { isMain } from "../_shared/fixtures.mjs";

/**
 * Start the service on 127.0.0.1. Resolves to `{ baseUrl, requests, close() }`; `requests` records
 * `{ method, path, headers, body }` for every request, so a test can check exactly what went over the wire.
 */
export async function startInferenceService({ brain, apiKey, port = 0 }) {
  if (!brain || typeof brain.generate !== "function") throw new Error("startInferenceService: pass brain, an Omega ModelProvider.");
  if (!apiKey) throw new Error("startInferenceService: pass apiKey, the bearer token clients must send.");
  const requests = [];

  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", async () => {
      let body;
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        return sendJson(res, 400, { error: { message: "request body is not JSON" } });
      }
      requests.push({ method: req.method, path: req.url, headers: req.headers, body });
      if (req.method !== "POST" || req.url !== "/v1/generate") {
        return sendJson(res, 404, { error: { message: `no route for ${req.method} ${req.url}` } });
      }
      if (req.headers.authorization !== `Bearer ${apiKey}`) {
        return sendJson(res, 401, { error: { message: "invalid or missing API key" } });
      }
      try {
        const response = await brain.generate(toBrainRequest(body, brain));
        return sendJson(res, 200, toWireResponse(response, body));
      } catch (error) {
        return sendJson(res, 502, { error: { message: `model backend failed: ${error.message}` } });
      }
    });
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, "127.0.0.1", resolveListen);
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () =>
      new Promise((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      })
  };
}

/** The service's own translation: its wire back into an Omega ModelRequest for the brain. */
function toBrainRequest(body, brain) {
  const messages = [];
  if (body.system) messages.push({ role: "system", content: body.system });
  for (const turn of body.turns ?? []) {
    if (turn.speaker === "user") messages.push({ role: "user", content: turn.text ?? "" });
    if (turn.speaker === "model") {
      const toolCalls = (turn.calls ?? []).map((call) => ({ id: call.call_id, name: call.fn, arguments: call.args ?? {} }));
      messages.push({ role: "assistant", content: turn.text ?? "", ...(toolCalls.length > 0 ? { toolCalls } : {}) });
    }
    if (turn.speaker === "function") messages.push({ role: "tool", name: turn.fn, toolCallId: turn.call_id, content: turn.text ?? "" });
  }
  const toolChoice = { off: "none", must: "required" }[body.function_mode];
  return {
    agent: { id: "inhouse-service", name: "In-house service", instructions: body.system ?? "", model: brain.id },
    messages,
    tools: (body.functions ?? []).map((fn) => ({ name: fn.fn, description: fn.doc ?? "", inputSchema: fn.params ?? { type: "object" } })),
    modalities: ["text"],
    ...(toolChoice !== undefined ? { toolChoice } : {}),
    ...(typeof body.temperature === "number" ? { temperature: body.temperature } : {}),
    ...(typeof body.max_new_tokens === "number" ? { maxOutputTokens: body.max_new_tokens } : {})
  };
}

function toWireResponse(response, body) {
  let text = typeof response.content === "string"
    ? response.content
    : response.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
  const calls = (response.toolCalls ?? []).map((call) => ({ call_id: call.id, fn: call.name, args: call.arguments }));
  let stop = calls.length > 0 ? "calls" : "end";
  const words = text.split(/\s+/).filter(Boolean);
  if (typeof body.max_new_tokens === "number" && words.length > body.max_new_tokens) {
    text = words.slice(0, body.max_new_tokens).join(" ");
    stop = "length";
  }
  return {
    output: { text, calls },
    stop,
    tokens: {
      prompt: response.usage?.inputTokens ?? Math.ceil(JSON.stringify(body).length / 4),
      generated: response.usage?.outputTokens ?? Math.ceil(text.length / 4)
    }
  };
}

function sendJson(res, status, value) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

/**
 * The brain `node inference-service.mjs` runs with: it repeats the phrase a conformance smoke asks for
 * ("Reply with exactly: <phrase>") and answers anything else with a fixed sentence. Deterministic, keyless.
 */
export const smokeOnlyBrain = {
  id: "smoke-only-brain",
  supports: ["text"],
  async generate(request) {
    const last = request.messages.findLast((message) => message.role === "user");
    const match = /^Reply with exactly: (.+)$/.exec(typeof last?.content === "string" ? last.content.trim() : "");
    return { content: match ? match[1] : "This stand-in service only answers conformance smoke prompts." };
  }
};

if (isMain(import.meta.url)) {
  const apiKey = process.env.INHOUSE_API_KEY || "sk-inhouse-local-demo";
  const portAt = process.argv.indexOf("--port");
  const port = portAt === -1 ? 0 : Number(process.argv[portAt + 1]);
  const service = await startInferenceService({ brain: smokeOnlyBrain, apiKey, port });
  console.log(`inference service listening on ${service.baseUrl}`);
  const stop = () => service.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

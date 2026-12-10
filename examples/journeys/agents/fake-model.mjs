#!/usr/bin/env node
// A scripted stand-in for an Ollama server, for the agents journey. It answers `POST /api/chat`
// (streamed NDJSON or one JSON object) with a scripted reply that quotes the last user message, and
// makes no network call of its own. Usage: node fake-model.mjs <host> <port> [<log file>]
// It prints `fake model listening on http://<host>:<port>` once it is ready.
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const [host = "127.0.0.1", portText = "0", logFile] = process.argv.slice(2);
const MODEL = "journey-fake";

function lastUserText(messages) {
  for (let index = (messages?.length ?? 0) - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "user" && typeof message.content === "string") return message.content;
  }
  return "";
}

function reply(text) {
  return `Scripted reply from the local fake model. You said: ${text.trim().slice(0, 200)}`;
}

// Each logged request is numbered in order; the walk greps the method and path.
let requests = 0;
const server = createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const url = new URL(request.url ?? "/", "http://fake");
    if (logFile) appendFileSync(logFile, `${++requests} ${request.method} ${url.pathname}\n`);
    const send = (status, body) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/api/version")) return send(200, { version: "0.0.0-fake" });
    if (request.method === "GET" && url.pathname === "/api/tags") return send(200, { models: [{ name: MODEL, model: MODEL }] });
    if (request.method === "POST" && url.pathname === "/api/show") return send(200, { capabilities: ["completion", "tools"], details: {} });
    if (request.method !== "POST" || url.pathname !== "/api/chat") return send(404, { error: `no route ${request.method} ${url.pathname}` });
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
      return send(400, { error: "body is not JSON" });
    }
    const text = reply(lastUserText(body.messages));
    const model = typeof body.model === "string" ? body.model : MODEL;
    const created_at = new Date().toISOString();
    const final = { model, created_at, message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 12, eval_count: 12 };
    if (body.stream === false) return send(200, { ...final, message: { role: "assistant", content: text } });
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    const words = text.split(/(?<= )/);
    for (const word of words) response.write(`${JSON.stringify({ model, created_at, message: { role: "assistant", content: word }, done: false })}\n`);
    response.end(`${JSON.stringify(final)}\n`);
  });
});

server.listen(Number(portText), host, () => {
  const address = server.address();
  process.stdout.write(`fake model listening on http://${host}:${address.port}\n`);
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close(() => process.exit(0)));

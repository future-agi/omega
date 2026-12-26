// The app: a web page and one JSON endpoint, on node:http with no framework.
//   GET  /      the chat page (page.html)
//   POST /chat  { "message": "..." } -> { "reply": "...", "tools": ["menu"] }
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { ask, createModel, type CafeModel } from "./agent.ts";

const PAGE = readFileSync(new URL("./page.html", import.meta.url), "utf8");
const MAX_BODY = 4096;

/**
 * The server. A scripted model is made fresh for each question, so the page can be used for as long
 * as you like with no key. A live model is made once, so `maxCalls` caps the whole session.
 */
export function createCafeServer(modelFor: () => CafeModel = createModel): Server {
  const live = process.env.OMEGA_LIVE_MODEL ? modelFor() : undefined;
  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const send = (status: number, type: string, body: string) => {
      response.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      response.end(body);
    };
    if (request.method === "GET" && request.url === "/") return send(200, "text/html; charset=utf-8", PAGE);
    if (request.method !== "POST" || request.url !== "/chat") return send(404, "application/json", JSON.stringify({ error: "not found" }));
    let body = "";
    for await (const chunk of request) {
      body += chunk;
      if (body.length > MAX_BODY) return send(413, "application/json", JSON.stringify({ error: "message too long" }));
    }
    let message: unknown;
    try {
      message = JSON.parse(body).message;
    } catch {
      message = undefined;
    }
    if (typeof message !== "string" || message.trim() === "") return send(400, "application/json", JSON.stringify({ error: "send { \"message\": \"...\" }" }));
    try {
      return send(200, "application/json", JSON.stringify(await ask(live ?? modelFor(), message)));
    } catch (error) {
      return send(502, "application/json", JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  };

  // An error in one request ends that request. Without this catch, a client that goes away in the middle ends the server.
  return createServer((request, response) => {
    answer(request, response).catch((error) => {
      if (request.complete) console.error(error);
      response.destroy();
    });
  });
}

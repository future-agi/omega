// The app on node:http: the page, a streamed turn, threads and approvals.
//   GET  /               the page
//   POST /chat           { message, threadId? } -> server-sent events: thread, delta, tool, approval, done
//   POST /approvals/:id  { approved, arguments? } settles the approval card with that id
//   GET  /threads/:id    the messages of one thread
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { runAgent, type Message, type ModelStreamEvent, type ToolApprovalDecision } from "@omega/core";
import { createModel, shopAssistant } from "./agent.ts";

const PAGE = readFileSync(new URL("./page.html", import.meta.url), "utf8");

async function readJson(request: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 16_384) return undefined;
  }
  try {
    const value = JSON.parse(body);
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const json = (response: ServerResponse, status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

export function createShopServer(modelFor = createModel) {
  const threads = new Map<string, Message[]>();
  const waiting = new Map<string, (decision: ToolApprovalDecision) => void>();
  const live = process.env.OMEGA_LIVE_MODEL ? modelFor() : undefined;

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<unknown> => {
    const path = URL.parse(request.url ?? "/", "http://localhost")?.pathname;
    if (path === undefined) return json(response, 400, { error: "The address cannot be read." });
    if (request.method === "GET" && path === "/") return void response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);
    const thread = /^\/threads\/([\w-]+)$/.exec(path)?.[1];
    if (request.method === "GET" && thread) return threads.has(thread) ? json(response, 200, { messages: threads.get(thread) }) : json(response, 404, { error: "No such thread." });

    const approval = /^\/approvals\/([\w-]+)$/.exec(path)?.[1];
    if (request.method === "POST" && approval) {
      const body = await readJson(request);
      const settle = waiting.get(approval);
      if (!settle) return json(response, 404, { error: "No approval waits with that id." });
      if (typeof body?.approved !== "boolean") return json(response, 400, { error: 'Send {"approved": true} or {"approved": false}.' });
      if (!body.approved) settle({ approved: false, reason: "The customer said no.", reviewerId: "customer" });
      else if (body.arguments && typeof body.arguments === "object") settle({ approved: true, arguments: body.arguments as never, reason: "The customer changed it.", reviewerId: "customer" });
      else settle({ approved: true, reviewerId: "customer" });
      return json(response, 200, { ok: true });
    }

    if (request.method !== "POST" || path !== "/chat") return json(response, 404, { error: "No route." });
    const body = await readJson(request);
    if (typeof body?.message !== "string" || body.message.trim() === "") return json(response, 400, { error: 'Send {"message": "..."}.' });
    const threadId = typeof body.threadId === "string" ? body.threadId : randomUUID().slice(0, 8);
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (event: string, data: unknown) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send("thread", { threadId });
    const caller = new AbortController();
    response.on("close", () => caller.abort());
    try {
      const model = live ?? modelFor();
      const result = await runAgent(shopAssistant(model.id), body.message, {
        providers: [model],
        approveTool: (needed) =>
          new Promise<ToolApprovalDecision>((resolve) => {
            waiting.set(needed.id, (decision) => { waiting.delete(needed.id); resolve(decision); });
            send("approval", { id: needed.id, tool: needed.toolName, arguments: needed.arguments, reason: needed.reason });
          }),
        run: {
          signal: caller.signal,
          history: threads.get(threadId) ?? [],
          onModelStreamEvent: (event: ModelStreamEvent) => {
            if (event.kind === "model.stream.delta" && typeof event.content === "string") send("delta", event.content);
            else if (event.kind === "model.stream.tool_call") send("tool", event.toolCall?.name);
          }
        }
      });
      threads.set(threadId, result.messages.filter((message) => message.role !== "system"));
      send("done", { content: result.content });
    } catch (error) {
      if (!caller.signal.aborted) {
        console.error(error);
        send("error", { message: "The agent could not answer." });
      }
    }
    return response.end();
  };

  // An error in one request ends that request. Without this catch, a client that goes away in the middle ends the server.
  return createServer((request, response) => {
    answer(request, response).catch((error) => {
      if (request.complete) console.error(error);
      response.destroy();
    });
  });
}

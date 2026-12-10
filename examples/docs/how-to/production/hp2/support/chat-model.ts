// Test plumbing for the eval how-to pages, never shown on a page: a stand-in for a model behind an
// OpenAI-compatible Chat Completions endpoint on 127.0.0.1, the only address a docs test may reach.
// `reply` decides each answer from what the request carries, so an agent's instructions and the
// conversation really change what comes back. It answers in the Chat Completions wire format, as a
// stream when the request asks for one.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { MODELS } from "../../../../_shared/models.ts";
import { vendorReply } from "@omega/core/testing";

/** What the stand-in model was sent on one request. */
export interface ChatRequest {
  readonly model: string;
  /** Every system message, joined: the instructions plus anything the runtime recalled. */
  readonly system: string;
  /** The last user message. */
  readonly user: string;
  /** Every user message in the request, oldest first: the history the model was sent. */
  readonly users?: readonly string[];
  readonly authorization: string | undefined;
}

export interface ChatModel {
  /** `http://127.0.0.1:<port>/v1`: the value for `OMEGA_MODEL_BASE_URL`. */
  readonly baseUrl: string;
  readonly requests: ChatRequest[];
  close(): Promise<void>;
}

const text = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part: { text?: unknown }) => (typeof part?.text === "string" ? part.text : "")).join("")
      : JSON.stringify(content ?? "");

export async function startChatModel(reply: (request: ChatRequest) => string): Promise<ChatModel> {
  const requests: ChatRequest[] = [];
  const server: Server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (raw += chunk));
    request.on("end", () => {
      const body = JSON.parse(raw || "{}") as { model?: string; stream?: boolean; messages?: { role: string; content: unknown }[] };
      const messages = body.messages ?? [];
      const seen: ChatRequest = {
        model: String(body.model ?? ""),
        system: messages.filter((m) => m.role === "system").map((m) => text(m.content)).join("\n"),
        user: text(messages.filter((m) => m.role === "user").at(-1)?.content),
        users: messages.filter((m) => m.role === "user").map((m) => text(m.content)),
        authorization: request.headers.authorization
      };
      requests.push(seen);
      const wire = vendorReply(MODELS.groq, { id: String(requests.length), text: reply(seen) });
      if (body.stream === true) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of wire.sse ?? []) {
          response.write(`data: ${typeof event.data === "string" ? event.data : JSON.stringify(event.data)}\n\n`);
        }
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(wire.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    baseUrl: `${url}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
}

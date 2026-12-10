// Test plumbing for use-a-local-model.ts: an OpenAI-compatible Chat Completions server on
// 127.0.0.1, standing in for Ollama, LM Studio or vLLM. It answers each POST /v1/chat/completions
// with the next scripted reply (as an event stream when the request asks for one) and records what
// it received. The provider makes real HTTP requests to it.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { ReplayResponse, SseEvent } from "@omega/core/testing";

export interface ReceivedRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: Record<string, unknown>;
}

export interface ChatServer {
  /** The server's OpenAI-style root, ending in /v1. */
  readonly baseUrl: string;
  readonly requests: readonly ReceivedRequest[];
  close(): Promise<void>;
}

function eventStream(events: readonly SseEvent[]): string {
  return events
    .map((e) => `data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`)
    .join("");
}

/** Start the server. `replies` answer the requests in order; a request past the last gets a 500. */
export async function startChatServer(replies: readonly ReplayResponse[]): Promise<ChatServer> {
  const requests: ReceivedRequest[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    req.on("end", () => {
      const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({ method: req.method ?? "", path: req.url ?? "", authorization: req.headers.authorization, body });
      const reply = replies[requests.length - 1];
      if (req.method !== "POST" || req.url !== "/v1/chat/completions" || reply === undefined) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `no scripted reply for request ${requests.length}` } }));
        return;
      }
      const status = reply.status ?? 200;
      if (body.stream === true && status < 400 && reply.sse !== undefined) {
        res.writeHead(status, { "content-type": "text/event-stream" });
        res.end(eventStream(reply.sse));
        return;
      }
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  };
}

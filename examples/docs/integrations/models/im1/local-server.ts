// Test plumbing for the OpenAI-compatible page: a Chat Completions server on 127.0.0.1 (the network
// guard allows loopback), so the provider makes real HTTP requests with no vendor behind them. It
// answers with the replies it is given, as an event stream when the request asks for one.
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { vendorReply, type ReplyOptions } from "@omega/core/testing";

export interface ServedRequest {
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Record<string, unknown>;
}

export async function startChatServer(replies: readonly ReplyOptions[]): Promise<{
  readonly baseUrl: string;
  readonly requests: ServedRequest[];
  close(): Promise<void>;
}> {
  const requests: ServedRequest[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      requests.push({ path: request.url ?? "", headers: request.headers, body });
      const reply = replies[requests.length - 1];
      if (request.url !== "/v1/chat/completions" || reply === undefined) {
        response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not found" }));
        return;
      }
      const wire = vendorReply(`groq:${String(body.model)}`, reply);
      if (body.stream === true) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of wire.sse ?? []) response.write(`data: ${typeof event.data === "string" ? event.data : JSON.stringify(event.data)}\n\n`);
        response.end();
      } else {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(wire.json));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

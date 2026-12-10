// Test helper for the integration pages in this directory: a stand-in HTTP server on 127.0.0.1 (the
// only address the snippet runner lets a test reach). It records every request and answers with what
// `respond` returns: a trace collector, an A2A peer, a runtime adapter or a vendor endpoint.
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export interface StandInRequest {
  readonly method: string;
  /** The path and query, as the client sent them. */
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  /** The raw body. */
  readonly raw: string;
  /** The body parsed as JSON, or `null` when it is not JSON. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly body: any;
}

export interface StandInAnswer {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** Sent as JSON unless it is a string. */
  readonly body?: unknown;
}

export type Respond = (request: StandInRequest, url: string) => StandInAnswer | Promise<StandInAnswer>;

export interface StandIn {
  /** `http://127.0.0.1:<port>`, with no trailing slash. */
  readonly url: string;
  readonly requests: StandInRequest[];
  close(): Promise<void>;
}

/** Start a stand-in server. With no `respond`, every request gets `200 {}`. */
export async function startStandIn(respond: Respond = () => ({ body: {} })): Promise<StandIn> {
  const requests: StandInRequest[] = [];
  let url = "";
  const server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      raw += chunk;
    });
    request.on("end", async () => {
      let body: unknown = null;
      try {
        body = raw === "" ? null : JSON.parse(raw);
      } catch {
        body = null;
      }
      const received: StandInRequest = { method: request.method ?? "", path: request.url ?? "", headers: request.headers, raw, body };
      requests.push(received);
      let answer: StandInAnswer;
      try {
        answer = await respond(received, url);
      } catch (error) {
        answer = { status: 500, body: { error: String(error) } };
      }
      const payload = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body ?? {});
      response.writeHead(answer.status ?? 200, { "content-type": "application/json", ...(answer.headers ?? {}) });
      response.end(payload);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  url = `http://127.0.0.1:${port}`;
  return {
    url,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
}

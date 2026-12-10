// Test helper for the Observability page: a stand-in OpenTelemetry collector. It listens on
// 127.0.0.1 (the only address the snippet runner lets a test reach), records every request, and
// answers with the status you give it.
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export interface ReceivedPost {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  /** The raw request body, as the sink sent it. */
  readonly raw: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly body: any;
}

export interface Collector {
  /** `http://127.0.0.1:<port>`: pass it as the sink's endpoint. */
  readonly url: string;
  readonly posts: ReceivedPost[];
  /** The name of every span received, in arrival order. */
  spanNames(): string[];
  /** The resource attributes of every POST, as `key=value` strings. */
  resource(): string[];
  close(): Promise<void>;
}

/**
 * Start a collector. `status` is the HTTP status it answers with (500 simulates an outage); with
 * `hang`, it reads each request and never answers.
 */
export async function startCollector(status = 200, { hang = false }: { hang?: boolean } = {}): Promise<Collector> {
  const posts: ReceivedPost[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      raw += chunk;
    });
    request.on("end", () => {
      let body: unknown = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      posts.push({ method: request.method ?? "", path: request.url ?? "", headers: request.headers, raw, body });
      if (hang) return;
      response.writeHead(status, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const spans = () =>
    posts.flatMap((post) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (post.body?.resourceSpans ?? []).flatMap((rs: any) => rs.scopeSpans.flatMap((ss: any) => ss.spans))
    );
  return {
    url: `http://127.0.0.1:${port}`,
    posts,
    spanNames: () => spans().map((span: { name: string }) => span.name),
    resource: () =>
      posts.flatMap((post) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (post.body?.resourceSpans ?? []).flatMap((rs: any) =>
          rs.resource.attributes.map((a: { key: string; value: { stringValue?: string } }) => `${a.key}=${a.value.stringValue}`)
        )
      ),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
}

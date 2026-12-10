// A local HTTP server for the OpenAPI page's examples: the shop API of shop-api.ts on 127.0.0.1.
// It records every request, and a few routes misbehave on purpose so an option has something to
// act on: `/v1/status` fails with 503 the first `failures` times, `/v1/reports/daily` answers with
// a long text after `delayMs`, `/v1/orders` pages its results by cursor, next URL and Link header,
// and `POST /v1/orders` can drop its first connection.
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export interface ShopRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

export interface ShopServer {
  /** The API root, `http://127.0.0.1:<port>/v1`. */
  readonly baseUrl: string;
  readonly port: number;
  readonly requests: ShopRequest[];
  close(): Promise<void>;
}

export interface ShopServerOptions {
  /** How many times `/v1/status` answers 503 before it answers 200. */
  readonly failures?: number;
  /** Sent with each 503 as `Retry-After`, in seconds. */
  readonly retryAfterSeconds?: number;
  /** Wait this long before answering `/v1/reports/daily`. */
  readonly delayMs?: number;
  /** Close the connection without an answer on the first `POST /v1/orders`. */
  readonly dropFirstPost?: boolean;
}

const ORDERS = [
  { id: "A-3", status: "processing" },
  { id: "A-2", status: "shipped" },
  { id: "A-1", status: "delivered" }
];

export async function startShopServer(options: ShopServerOptions = {}): Promise<ShopServer> {
  const requests: ShopRequest[] = [];
  let failures = options.failures ?? 0;
  let dropPost = options.dropFirstPost === true;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const json = (status: number, value: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(value));
      };
      const order = /^\/v1\/orders\/([^/]+)$/.exec(url.pathname);
      if (order && req.method === "GET") {
        const found = ORDERS.find((item) => item.id === decodeURIComponent(order[1]!));
        return found ? json(200, found) : json(404, { error: `no order ${order[1]}` });
      }
      const label = /^\/v1\/orders\/([^/]+)\/label$/.exec(url.pathname);
      if (label) {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(Buffer.alloc(2048, 7));
        return;
      }
      if (order && req.method === "DELETE") return json(200, { id: order[1], status: "cancelled" });
      if (url.pathname === "/v1/orders" && req.method === "POST") {
        if (dropPost) {
          dropPost = false;
          req.socket.destroy();
          return;
        }
        return json(201, { id: "A-4", ...(JSON.parse(body) as object), status: "processing" });
      }
      if (url.pathname === "/v1/orders" && req.method === "GET") {
        const page = Number(url.searchParams.get("cursor") ?? "0");
        const next = page + 1 < ORDERS.length ? String(page + 1) : undefined;
        const nextUrl = `http://127.0.0.1:${port}/v1/orders?cursor=${next}`;
        const link = next ? { link: `<${nextUrl}>; rel="next"` } : {};
        const more = next ? { nextCursor: next, links: { next: nextUrl } } : {};
        return json(200, { items: [ORDERS[page]], ...more }, link);
      }
      if (url.pathname === "/v1/status") {
        if (failures > 0) {
          failures -= 1;
          const retry = options.retryAfterSeconds !== undefined ? { "retry-after": String(options.retryAfterSeconds) } : {};
          return json(503, { error: "busy" }, retry);
        }
        return json(200, { status: "ok" });
      }
      if (url.pathname === "/v1/reports/daily") {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end(`Daily report. ${"Orders are on schedule. ".repeat(40)}`);
        }, options.delayMs ?? 0);
        return;
      }
      json(404, { error: "not found" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    port,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    })
  };
}

export async function main() {
  const server = await startShopServer();
  console.log(server.baseUrl);
  await server.close();
}

if (process.argv[1] === import.meta.filename) await main();

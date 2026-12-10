// A stand-in for the Orders API of orders-api.json, on 127.0.0.1 at a random port, for the how-to
// "Call a REST API". It refuses a request without the right X-API-Key, and records every request.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface OrdersRequest {
  readonly method: string;
  readonly url: string;
  readonly apiKey: string | undefined;
  readonly body: string;
}

export async function startOrdersServer(apiKey: string) {
  const requests: OrdersRequest[] = [];
  let refunds = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      const sent = req.headers["x-api-key"];
      requests.push({ method: req.method ?? "", url: req.url ?? "", apiKey: typeof sent === "string" ? sent : undefined, body });
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (sent !== apiKey) return json(401, { error: "missing or wrong API key" });
      if (req.method === "GET" && req.url === "/v1/orders/A-2") {
        return json(200, { id: "A-2", status: "delivered", totalCents: 2599 });
      }
      if (req.method === "POST" && req.url === "/v1/orders/A-2/refunds") {
        refunds += 1;
        const { amountCents } = JSON.parse(body) as { amountCents: number };
        return json(201, { refundId: `rf_${refunds}`, amountCents });
      }
      json(404, { error: "not found" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    })
  };
}

export async function main() {
  const server = await startOrdersServer("check-key");
  await server.close();
  return server.baseUrl;
}

if (process.argv[1] === import.meta.filename) console.log(await main());

// A stand-in secret service on loopback, for http.ts's test and output script. It answers
// createHttpOmegaSecretProvider's POST by the reference's name and records every request it gets.
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export interface ReceivedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Record<string, unknown>;
}

/** name -> [HTTP status, JSON body or undefined, delay in ms] */
const ANSWERS: Record<string, readonly [number, unknown?, number?]> = {
  ORDERS_TOKEN: [200, { value: "tok-orders-7", version: "7", expiresAt: "2026-09-26T10:00:00.000Z" }],
  BILLING_TOKEN: [404],
  ADMIN_TOKEN: [403],
  PAUSED_TOKEN: [200, { status: "denied", summary: "Rotation in progress." }],
  LEDGER_TOKEN: [500],
  SLOW_TOKEN: [200, { value: "tok-slow" }, 1_500]
};

export async function startSecretService() {
  const received: ReceivedRequest[] = [];
  const timers = new Set<NodeJS.Timeout>();
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      const body = JSON.parse(text || "{}") as Record<string, unknown>;
      received.push({ method: request.method ?? "", path: request.url ?? "", headers: request.headers, body });
      const [status, json, delay = 0] = ANSWERS[String(body.name)] ?? [500];
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (response.destroyed) return;
        response.writeHead(status, { "content-type": "application/json" });
        response.end(json === undefined ? "" : JSON.stringify(json));
      }, delay);
      timers.add(timer);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const stop = async () => {
    for (const timer of timers) clearTimeout(timer);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return { url: `http://127.0.0.1:${String(port)}/v1/secrets/resolve`, received, stop };
}

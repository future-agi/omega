import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { OmegaClient } from "./client.js";

const listen = (server: Server) => new Promise<string>((resolve) => {
  server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
});
const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

it("native fetch strips authorization across origins for JSON and raw stream transports", async () => {
  const seen: Array<string | undefined> = [];
  const destination = createServer((req, res) => { seen.push(req.headers.authorization); res.setHeader("content-type", "application/json"); res.end("{}"); });
  const target = await listen(destination);
  let status = 302;
  const origin = createServer((_req, res) => { res.writeHead(status, { location: target }); res.end(); });
  const baseUrl = await listen(origin);
  try {
    const client = new OmegaClient({ baseUrl, apiKey: "opaque-fixture-bearer", maxRetries: 0 });
    for (status of [301, 302, 303, 307, 308]) {
      await client.request({ method: "GET", path: "/fixture" });
      await (await client.requestRaw({ method: "POST", path: "/stream", body: {} })).text();
    }
    expect(seen).toHaveLength(10);
    expect(seen.every((value) => value === undefined)).toBe(true);
  } finally { await close(origin); await close(destination); }
});

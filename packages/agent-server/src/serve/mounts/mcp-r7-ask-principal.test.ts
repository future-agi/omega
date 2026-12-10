import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { ASK_PRINCIPAL_HEADER, serveAskPrincipal } from "../ask-principal.js";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";

it("stamps the private MCP run request with only the authenticated ask principal", async () => {
  const token = Buffer.alloc(32, 1).toString("base64url");
  const principal = { kind: "user", id: "mcp-operator" } as const;
  const stamps: Array<string | string[] | undefined> = [];
  const upstream = createServer((req, res) => {
    req.resume();
    const entry = { id: "greet", kind: "workflow", label: "Greet", status: "ready", runnable: true };
    const body = req.url === "/studio/v1/entries" ? { entries: [entry] }
      : req.url === "/studio/v1/entries/greet" ? entry
      : req.url === "/studio/v1/entries/greet/schemas" ? { input: { schema: { type: "string" } }, tools: [] }
      : req.url === "/studio/v1/runs" ? { id: "fixture", status: "running" }
      : req.url === "/studio/v1/runs/fixture/join" ? { id: "fixture", status: "succeeded", output: "Greetings" }
      : undefined;
    if (req.url === "/studio/v1/runs" && req.method === "POST") stamps.push(req.headers[ASK_PRINCIPAL_HEADER]);
    res.writeHead(body === undefined ? 404 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  try {
    const front = await startFrontServer({
      host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
      upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: Buffer.alloc(32, 2).toString("base64url") },
      studioPage: false, origins: new ServeOriginPolicy(), authenticate: () => principal, draining: () => false,
      health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } })
    });
    try {
      const response = await fetch(`http://127.0.0.1:${front.port}/mcp`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json",
          accept: "application/json, text/event-stream", [ASK_PRINCIPAL_HEADER]: "0".repeat(64) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "greet", arguments: { input: "Ada" } } })
      });
      expect(await response.text()).toContain("Greetings");
      expect(stamps).toEqual([serveAskPrincipal(principal)]);
    } finally { await front.close(100); }
  } finally {
    await new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); });
  }
});

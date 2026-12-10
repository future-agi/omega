import { createServer, request, type RequestListener, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";

import { createTenantRouter } from "./router.js";

const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0).reverse()) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error === undefined ? resolve() : reject(error)));
    });
  }
});

async function listen(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected a TCP listener");
  }
  return `http://127.0.0.1:${address.port}`;
}

async function forwardedPath(prefix: string, path: string): Promise<string> {
  const upstream = await listen((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(req.url);
  });
  const router = createTenantRouter({ nodes: [{ name: "node-a", url: `${upstream}${prefix}` }] });
  const address = new URL(await listen(router.handler));
  // Send the path verbatim: fetch would normalize dot segments before the router sees them.
  const reply = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const req = request(
      { hostname: address.hostname, port: address.port, path, method: "GET", agent: false },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => { body += chunk; });
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode, body }));
      }
    );
    req.on("error", reject);
    req.setTimeout(2_000, () => req.destroy(new Error("router request timed out")));
    req.end();
  });
  expect(reply.status).toBe(200);
  return reply.body;
}

describe("tenant router upstream base path", () => {
  it("preserves a base path without a trailing slash and the request query", async () => {
    expect(await forwardedPath("/v1", "/tenants/sample/work?tag=a%2Fb&tag=c+%20d"))
      .toBe("/v1/tenants/sample/work?tag=a%2Fb&tag=c+%20d");
  });

  it("preserves a base path with a trailing slash without doubling the separator", async () => {
    expect(await forwardedPath("/v1/", "/tenants/sample/work?mode=fast"))
      .toBe("/v1/tenants/sample/work?mode=fast");
  });

  it("trims repeated trailing base slashes without introducing double slashes", async () => {
    expect(await forwardedPath("/v1///", "/tenants/sample/work?mode=fast"))
      .toBe("/v1/tenants/sample/work?mode=fast");
  });

  it("leaves origin-only base URLs unchanged with or without a trailing slash", async () => {
    for (const prefix of ["", "/"]) {
      expect(await forwardedPath(prefix, "/tenants/sample/work?mode=fast"))
        .toBe("/tenants/sample/work?mode=fast");
    }
  });

  it("normalizes request dot segments before appending them beneath the base prefix", async () => {
    expect(await forwardedPath("/v1", "/tenants/sample/../../tenants/sample/work?mode=fast"))
      .toBe("/v1/tenants/sample/work?mode=fast");
  });
});

// The request gate over real HTTP, in one process: Host and Origin refusals come before the token, the token
// is required everywhere but the page and the docs, an allowed origin's preflight gets 204 with the private
// network header, and each new authenticated origin is reported once. No workflow runs here.
import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, type AgentWorkflow } from "@omega/core";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { mintStudioToken, StudioTokenCheck } from "./token.js";

const workflow: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }]
};
const servers: StudioServerHandle[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())); });

async function start(options: { allowOrigins?: string[]; embedOrigins?: string[]; onAuthenticatedOrigin?: (origin: string) => void } = {}) {
  const server = await startStudioServer({ fixture: { workflow }, store: new InMemoryWorkflowRunStore(), ...options });
  servers.push(server);
  return server;
}

/** A raw request, so Host, Origin and method are exactly what the test says. */
function raw(server: StudioServerHandle, path: string, init: { method?: string; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: server.port, path, method: init.method ?? "GET", headers: init.headers ?? {} }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("Studio token and origin gate", () => {
  it("mints a new 256-bit token per start and compares it in full", async () => {
    const first = await start();
    const second = await start();
    expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.token).not.toBe(second.token);
    expect(first.pageUrl).toBe(`${first.url}/#t=${first.token}`);
    const check = new StudioTokenCheck(mintStudioToken());
    expect(check.accepts(`Bearer ${check.token}`)).toBe(true);
    expect(check.accepts(`bearer ${check.token}`)).toBe(true);
    expect(check.accepts(`Bearer ${check.token.slice(0, -1)}x`)).toBe(false);
    expect(check.accepts(`Bearer ${check.token}x`)).toBe(false);
    expect(check.accepts(undefined)).toBe(false);
  });

  it("answers info 401 without the token (and with it in the query or a cookie), 200 with it", async () => {
    const server = await start();
    const auth = { authorization: `Bearer ${server.token}` };
    const refused = await raw(server, "/studio/v1/info");
    expect(refused.status).toBe(401);
    expect(refused.headers["www-authenticate"]).toBe('Bearer realm="omega-studio"');
    expect(JSON.parse(refused.body)).toMatchObject({ error: { code: "unauthorized" } });
    expect((await raw(server, `/studio/v1/info?t=${server.token}`)).status).toBe(401);
    expect((await raw(server, "/studio/v1/info", { headers: { cookie: `t=${server.token}` } })).status).toBe(401);
    expect((await raw(server, "/studio/v1/info", { headers: { authorization: `Bearer ${"x".repeat(43)}` } })).status).toBe(401);
    expect((await raw(server, "/studio/v1/info", { headers: auth })).status).toBe(200);
    for (const path of ["/studio/v1/entries", "/studio/v1/entries/echo/graph", "/studio/v1/threads", "/studio/v1/runs"]) {
      expect((await raw(server, path)).status, path).toBe(401);
    }
    for (const path of ["/docs", "/studio/v1/openapi.json"]) expect((await raw(server, path)).status, path).toBe(200);
    // The page and its static assets load by navigation, without the token (routes/ui-assets.test.ts covers their bodies).
    for (const path of ["/", "/assets/not-a-built-file.js"]) expect((await raw(server, path)).status, path).not.toBe(401);
    expect((await raw(server, "/", { headers: auth })).headers["set-cookie"]).toBeUndefined();
  });

  it("refuses a foreign Origin or Host with 403 before looking at the token", async () => {
    const server = await start({ allowOrigins: ["https://tools.example"] });
    const auth = { authorization: `Bearer ${server.token}` };
    expect((await raw(server, "/studio/v1/info", { headers: { ...auth, origin: "https://evil.example" } })).status).toBe(403);
    expect((await raw(server, "/studio/v1/info", { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await raw(server, "/studio/v1/info", { headers: { ...auth, host: "evil.example" } })).status).toBe(403);
    expect((await raw(server, "/", { headers: { host: `evil.example:${server.port}` } })).status).toBe(403);
    expect((await raw(server, "/studio/v1/info", { headers: { ...auth, origin: server.url } })).status).toBe(200);
  });

  it("answers an allowed origin's preflight 204 with the private-network header, and refuses others", async () => {
    const server = await start({ allowOrigins: ["https://Tools.Example:443"] });
    const preflight = await raw(server, "/studio/v1/threads", { method: "OPTIONS", headers: {
      origin: "https://tools.example", "access-control-request-method": "POST",
      "access-control-request-headers": "authorization, content-type", "access-control-request-private-network": "true"
    } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers).toMatchObject({
      "access-control-allow-origin": "https://tools.example", "access-control-allow-private-network": "true",
      "access-control-allow-methods": "GET, POST, PATCH, PUT, DELETE"
    });
    expect(String(preflight.headers["access-control-allow-headers"])).toContain("authorization");
    expect(preflight.headers["access-control-allow-credentials"]).toBeUndefined();
    const plain = await raw(server, "/studio/v1/threads", {
      method: "OPTIONS", headers: { origin: "https://tools.example", "access-control-request-method": "GET" }
    });
    expect(plain.status).toBe(204);
    expect(plain.headers["access-control-allow-private-network"]).toBeUndefined();
    expect((await raw(server, "/studio/v1/threads", { method: "OPTIONS", headers: { origin: "https://evil.example" } })).status).toBe(403);
    const actual = await raw(server, "/studio/v1/info", { headers: { origin: "https://tools.example", authorization: `Bearer ${server.token}` } });
    expect(actual.status).toBe(200);
    expect(actual.headers["access-control-allow-origin"]).toBe("https://tools.example");
  });

  it("reports each new authenticated allowed origin once, never an unauthenticated one or Studio's own", async () => {
    const seen: string[] = [];
    const server = await start({ allowOrigins: ["http://localhost:5173"], onAuthenticatedOrigin: (origin) => seen.push(origin) });
    const auth = { authorization: `Bearer ${server.token}` };
    await raw(server, "/studio/v1/info", { headers: { origin: "http://localhost:5173" } });
    expect(seen).toEqual([]);
    await raw(server, "/studio/v1/info", { headers: { ...auth, origin: "http://localhost:5173" } });
    await raw(server, "/studio/v1/entries", { headers: { ...auth, origin: "http://localhost:5173" } });
    await raw(server, "/studio/v1/info", { headers: { ...auth, origin: server.url } });
    expect(seen).toEqual(["http://localhost:5173"]);
  });

  it("refuses an allow-origin value that is not an origin", async () => {
    await expect(startStudioServer({ fixture: { workflow }, store: new InMemoryWorkflowRunStore(), allowOrigins: ["https://x.example/path"] }))
      .rejects.toThrow("not an origin");
  });

  it("answers a framing origin's private-network preflight for the page only, and gives that origin no API access", async () => {
    const server = await start({ embedOrigins: ["https://App.FutureAGI.com"], allowOrigins: ["https://tools.example"] });
    expect(server.embedOrigins).toEqual(["https://app.futureagi.com"]);
    const pna = { origin: "https://app.futureagi.com", "access-control-request-method": "GET", "access-control-request-private-network": "true" };
    for (const path of ["/", "/?embed=1", "/index.html", "/studio/v1/openapi.json"]) {
      const preflight = await raw(server, path, { method: "OPTIONS", headers: pna });
      expect(preflight.status, path).toBe(204);
      expect(preflight.headers, path).toMatchObject({
        "access-control-allow-origin": "https://app.futureagi.com", "access-control-allow-private-network": "true",
        "access-control-allow-credentials": "true", "access-control-allow-methods": "GET, HEAD"
      });
    }
    // Not a page load: an API path, another method, custom headers, or no private-network question.
    const refusals: Array<[string, Record<string, string>]> = [
      ["/studio/v1/info", pna],
      ["/", { ...pna, "access-control-request-method": "POST" }],
      ["/", { ...pna, "access-control-request-headers": "authorization" }],
      ["/", { origin: "https://app.futureagi.com", "access-control-request-method": "GET" }]
    ];
    for (const [path, headers] of refusals) {
      const refused = await raw(server, path, { method: "OPTIONS", headers });
      expect(refused.status, `${path} ${JSON.stringify(headers)}`).toBe(403);
      expect(refused.headers["access-control-allow-private-network"]).toBeUndefined();
    }
    // Another site gets nothing; the framing origin cannot call the API with the key (the frame does that).
    expect((await raw(server, "/", { method: "OPTIONS", headers: { ...pna, origin: "https://evil.example" } })).status).toBe(403);
    const direct = await raw(server, "/studio/v1/info", { headers: { origin: "https://app.futureagi.com", authorization: `Bearer ${server.token}` } });
    expect(direct.status).toBe(403);
    expect(direct.headers["access-control-allow-origin"]).toBeUndefined();
    // --allow-origin keeps its own preflight (no credentials) for the API.
    const tool = await raw(server, "/studio/v1/threads", { method: "OPTIONS", headers: { ...pna, origin: "https://tools.example", "access-control-request-method": "POST" } });
    expect(tool.status).toBe(204);
    expect(tool.headers["access-control-allow-credentials"]).toBeUndefined();
  });

  it("answers no framing preflight when no origin may frame the page", async () => {
    const server = await start();
    expect(server.embedOrigins).toEqual([]);
    const preflight = await raw(server, "/", { method: "OPTIONS", headers: {
      origin: "https://app.futureagi.com", "access-control-request-method": "GET", "access-control-request-private-network": "true"
    } });
    expect(preflight.status).toBe(403);
  });
});

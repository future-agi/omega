// Stopping, resuming and erasing a deployment act on the deployment itself, so only its operator may do them: the
// serve bearer with no project authentication, or the platform's service identity. An app user, a channel and a dispatch
// subject are refused with 403 and the fixed reason before any handler is asked, whatever the project's handlers say.
// Reading the stop state stays open to the handlers. Two layers: decideServeRequest, and the front server in front of a
// recording Studio with a project authorization hook and an allow-all handler.
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decideServeRequest, serveActionOf, type ServeAuthHandler, type ServeAuthRequest, type ServePrincipal } from "./auth/actions.js";
import { startFrontServer, type FrontServerOptions } from "./front-server.js";
import { SERVE_MOUNTS } from "./mounts/index.js";
import { ServeOriginPolicy } from "./origin-policy.js";
import { serveTokenDigest } from "./token.js";

const REASON = "Only the deployment's operator can do this; app users cannot.";
const CONTROLS = [
  { id: "stopDeployment", method: "POST", path: "/studio/v1/deployment/stop", body: {} },
  { id: "resumeDeployment", method: "POST", path: "/studio/v1/deployment/resume", body: {} },
  { id: "eraseDeploymentData", method: "DELETE", path: "/studio/v1/deployments/dep-1/data" }
] as const;
const READ = { id: "getDeploymentStop", method: "GET", path: "/studio/v1/deployment/stop" } as const;

describe("decideServeRequest: stop, resume and erase", () => {
  const requestOf = (id: string, principal: ServePrincipal): ServeAuthRequest => ({ ...serveActionOf(id)!, operationId: id, method: "GET", pathname: "/studio/v1/x", principal });

  it.each(CONTROLS.map((operation) => operation.id))("%s: a user, channel or dispatch principal gets 403 before any handler; token and service go on to the handlers", async (id) => {
    const handler = vi.fn<ServeAuthHandler>(() => ({ allow: true }));
    for (const principal of [{ kind: "user", id: "alice" }, { kind: "channel", id: "channel:x" }, { kind: "dispatch", id: "d" }] as const) {
      expect(await decideServeRequest({ "*": handler }, requestOf(id, principal)), `${id} ${principal.kind}`).toEqual({ allow: false, status: 403, reason: REASON });
    }
    expect(handler).not.toHaveBeenCalled();
    for (const principal of [{ kind: "token" }, { kind: "service" }] as const) {
      expect(await decideServeRequest({ "*": handler }, requestOf(id, principal)), `${id} ${principal.kind}`).toEqual({ allow: true });
    }
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("getDeploymentStop is a read: it goes to the handlers for every principal, as before", async () => {
    const handler = vi.fn<ServeAuthHandler>(() => ({ allow: true }));
    for (const principal of [{ kind: "user", id: "alice" }, { kind: "channel", id: "channel:x" }, { kind: "token" }, { kind: "service" }] as const) {
      expect(await decideServeRequest({ "*": handler }, requestOf(READ.id, principal)), READ.id + principal.kind).toEqual({ allow: true });
    }
    expect(handler).toHaveBeenCalledTimes(4);
  });
});

const TOKEN = "synthetic-deployment-control-serve-token-000000";
const PRIVATE = "synthetic-deployment-control-private-token-0000";
const PLATFORM = "synthetic-deployment-control-platform-credential";
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function front() {
  const reached: string[] = [];
  const upstream = createServer((req, res) => {
    reached.push(`${req.method} ${req.url}`);
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.close(() => resolve()); upstream.closeAllConnections(); }));
  const asked: string[] = [];
  const options = {
    host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(TOKEN), upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    origins: new ServeOriginPolicy([]), studioPage: false, health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }), draining: () => false, env: {},
    auth: { "*": (request: ServeAuthRequest) => { asked.push(request.operationId); return { allow: true as const }; } },
    mounts: [...SERVE_MOUNTS],
    platformCredentialDigest: serveTokenDigest(PLATFORM),
    authenticate: ({ headers }: { headers: IncomingHttpHeaders }) => headers["x-omega-project-authorization"] === "Bearer alice" ? { kind: "user" as const, id: "alice" } : null
  } as unknown as FrontServerOptions;
  const server = await startFrontServer(options);
  cleanups.push(() => server.close(100));
  const call = async (operation: { readonly method: string; readonly path: string; readonly body?: unknown }, headers: Record<string, string>) => {
    const response = await fetch(`http://127.0.0.1:${server.port}${operation.path}`, {
      method: operation.method, headers: { ...headers, ...(operation.body === undefined ? {} : { "content-type": "application/json" }) },
      ...(operation.body === undefined ? {} : { body: JSON.stringify(operation.body) })
    });
    return { status: response.status, body: await response.json().catch(() => undefined) as any };
  };
  return { reached, asked, call };
}

describe("the front server with project authentication: stop, resume and erase", () => {
  it.each(CONTROLS.map((operation) => [operation.id, operation] as const))("%s: the service identity reaches Studio; a project user is refused 403 with the fixed reason, though a handler allows everything", async (_id, operation) => {
    const server = await front();
    const service = await server.call(operation, { authorization: `Bearer ${TOKEN}`, "x-omega-platform-authorization": `Bearer ${PLATFORM}` });
    expect(service.status).toBe(200);
    expect(server.reached).toHaveLength(1);
    const user = await server.call(operation, { authorization: `Bearer ${TOKEN}`, "x-omega-project-authorization": "Bearer alice" });
    expect(user.status).toBe(403);
    expect(user.body.error).toEqual({ code: "forbidden", message: REASON });
    expect(server.reached).toHaveLength(1);
    expect(server.asked).toEqual([operation.id]);
  });

  it("the public /deployment/stop and /deployment/resume addresses are refused for a project user the same way", async () => {
    const server = await front();
    for (const pathname of ["/deployment/stop", "/deployment/resume"]) {
      const user = await server.call({ method: "POST", path: pathname, body: {} }, { authorization: `Bearer ${TOKEN}`, "x-omega-project-authorization": "Bearer alice" });
      expect(user.status, pathname).toBe(403);
      expect(user.body.error, pathname).toEqual({ code: "forbidden", message: REASON });
    }
    expect(server.reached).toEqual([]);
  });

  it("reading the stop state still reaches Studio for a project user (the handlers decide)", async () => {
    const server = await front();
    const user = await server.call(READ, { authorization: `Bearer ${TOKEN}`, "x-omega-project-authorization": "Bearer alice" });
    expect(user.status).toBe(200);
    expect(server.reached).toHaveLength(1);
    expect(server.asked).toEqual([READ.id]);
  });
});

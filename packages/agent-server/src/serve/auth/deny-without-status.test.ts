// A policy answer that is not a well-formed decision never allows: real HTTP admission and dispatch, synthetic identities only.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { decideServeRequest, type ServeAuthHandler, type ServeAuthRequest } from "./actions.js";
import { SERVE_MOUNTS } from "../mounts/index.js";
import type { ServeMount, ServeMountContext } from "../mounts/types.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { serveTokenDigest } from "../token.js";

const TOKEN = "synthetic-deployment-token-000000000000000000000";
const PRIVATE_TOKEN = "synthetic-private-studio-token-0000000000000000";
const bearer = { authorization: `Bearer ${TOKEN}` };
const REFUSED = "The auth handler refused or returned no valid decision.";
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// Answers a JS/TS policy can give that break the documented decision type.
const MALFORMED: ReadonlyArray<readonly [string, unknown]> = [
  ["false", false],
  ["{allow:false}", { allow: false }],
  ["{allow:false, reason}", { allow: false, reason: "no" }],
  ["{allow:\"yes\"}", { allow: "yes" }],
  ["undefined", undefined],
  ["{allow:1}", { allow: 1 }],
  ["{allow:false, status:500}", { allow: false, status: 500, reason: "no" }]
];
const handlerOf = (answer: unknown): ServeAuthHandler => (() => answer) as unknown as ServeAuthHandler;
const request: ServeAuthRequest = {
  operationId: "listRuns", resource: "runs", action: "search", method: "GET", pathname: "/studio/v1/runs", principal: { kind: "token" }
} as ServeAuthRequest;

describe("decideServeRequest: only allow === true allows", () => {
  for (const [name, answer] of MALFORMED) {
    it(`${name} is the fixed 403 refusal`, async () => {
      expect(await decideServeRequest({ runs: handlerOf(answer) }, request)).toEqual({ allow: false, status: 403, reason: REFUSED });
      expect(await decideServeRequest({ runs: (async () => answer) as unknown as ServeAuthHandler }, request)).toEqual({ allow: false, status: 403, reason: REFUSED });
    });
  }
  it("a well-formed 404 deny stays 404 with its own reason", async () => {
    expect(await decideServeRequest({ runs: handlerOf({ allow: false, status: 404, reason: "hidden" }) }, request))
      .toEqual({ allow: false, status: 404, reason: "hidden" });
  });
  it("a well-formed 403 deny stays as written", async () => {
    expect(await decideServeRequest({ runs: handlerOf({ allow: false, status: 403, reason: "nope" }) }, request))
      .toEqual({ allow: false, status: 403, reason: "nope" });
  });
  it("{allow:true} allows, with its filter kept", async () => {
    expect(await decideServeRequest({ runs: handlerOf({ allow: true, filter: { owner: "a" } }) }, request))
      .toEqual({ allow: true, filter: { owner: "a" } });
  });
});

type ExtendedContext = ServeMountContext & {
  authorizeAction(request: { readonly operationId: string; readonly resource: "store"; readonly action: "read" }): Promise<403 | 404 | undefined>;
};
// A mount whose secondary decision is asked per request (as the store and metrics mounts do), then a delegated route check.
function secondaryMount(calls: string[]): ServeMount {
  return {
    name: "fixture-secondary", matches: ({ pathname }) => pathname.startsWith("/fixture/"), access: () => "token",
    handle: async (original) => {
      const context = original as ExtendedContext;
      const status = context.pathname.endsWith("/delegated")
        ? await context.authorize("GET", "/studio/v1/runs")
        : await context.authorizeAction({ operationId: "readFixture", resource: "store", action: "read" });
      if (status === undefined) calls.push(context.pathname);
      context.sendJson(status ?? 200, { allowed: status === undefined });
    }
  };
}
async function front(auth: FrontServerOptions["auth"], calls: string[]) {
  const upstream = createServer((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.close(() => resolve()); upstream.closeAllConnections(); }));
  const server = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(TOKEN),
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE_TOKEN },
    origins: new ServeOriginPolicy(["https://allowed.example"]), studioPage: true,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    draining: () => false, mounts: [secondaryMount(calls), ...SERVE_MOUNTS], auth
  });
  cleanups.push(() => server.close(100));
  return `http://127.0.0.1:${server.port}`;
}

describe("a mount's secondary decision refuses every malformed policy answer", () => {
  for (const [name, answer] of MALFORMED) {
    it(`${name} from the store handler is 403 and the mount takes no action`, async () => {
      const calls: string[] = [];
      const url = await front({ store: handlerOf(answer), runs: handlerOf(answer), "*": () => ({ allow: true }) }, calls);
      const action = await fetch(url + "/fixture/action", { headers: bearer });
      expect(action.status).toBe(403);
      const delegated = await fetch(url + "/fixture/delegated", { headers: bearer });
      expect(delegated.status).toBe(403);
      expect(calls).toEqual([]);
    });
  }
  it("a well-formed 404 deny stays 404 and {allow:true} allows", async () => {
    const calls: string[] = [];
    const url = await front({ store: handlerOf({ allow: false, status: 404, reason: "hidden" }), runs: handlerOf({ allow: true }), "*": () => ({ allow: true }) }, calls);
    expect((await fetch(url + "/fixture/action", { headers: bearer })).status).toBe(404);
    expect((await fetch(url + "/fixture/delegated", { headers: bearer })).status).toBe(200);
    expect(calls).toEqual(["/fixture/delegated"]);
  });
});

// The 401 an agent server answers (fi-security ruling item 2 and ADDENDUM-1). A credential that is presented and not
// accepted (malformed, unknown, expired, or the token's digest sent as the bearer) is one byte-identical
// `invalid_token` answer; no credential is the `unauthorized` answer; a valid credential without permission is a 403;
// with a project-auth hook every 401 stays the no-identity `unauthorized` answer. Real HTTP through the front server
// on Studio, LangGraph and A2A routes, with synthetic credentials only.
// SERVE-DIGEST-BEARER-CANONICAL-CODE fails on the base; NO-ORACLE-*, MISSING-CREDENTIAL-FORM-UNCHANGED, FORBIDDEN-*
// and HOOK-* rows are guards that hold on the base and after the change.
import { createServer, request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { SERVE_TOKEN_FIX } from "./credential-refusal.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { serveTokenDigest } from "../token.js";

type Reply = { readonly status: number; readonly headers: IncomingHttpHeaders; readonly body: string };

const TOKEN = "synthetic-invalid-token-serve-token-00000000000";
const ROTATED_OUT = "synthetic-invalid-token-old-serve-token-0000000";
const PRIVATE_TOKEN = "synthetic-invalid-token-private-token-000000000";
const DIGEST = serveTokenDigest(TOKEN);
const CHALLENGE_MISSING = 'Bearer realm="omega-studio"';
const CHALLENGE_INVALID = 'Bearer error="invalid_token"';

const MOUNTS = [
  { name: "studio", method: "GET", path: "/studio/v1/runs", credential: (value: string) => ({ authorization: `Bearer ${value}` }) },
  { name: "langgraph x-api-key", method: "POST", path: "/assistants/search", credential: (value: string) => ({ "x-api-key": value }) },
  { name: "langgraph authorization", method: "POST", path: "/assistants/search", credential: (value: string) => ({ authorization: `Bearer ${value}` }) },
  { name: "a2a rest", method: "GET", path: "/a2a/greet/v1/tasks/r1", credential: (value: string) => ({ authorization: `Bearer ${value}` }) },
  { name: "a2a json-rpc", method: "POST", path: "/a2a/greet", credential: (value: string) => ({ authorization: `Bearer ${value}` }) },
  { name: "a2a agent card", method: "GET", path: "/a2a/greet/.well-known/agent-card.json", credential: (value: string) => ({ authorization: `Bearer ${value}` }) }
] as const;

/** Mounts whose 401 body is the Studio envelope {error:{code,message}} (the A2A REST binding and LangGraph use their own). */
const STUDIO_ENVELOPE: ReadonlySet<string> = new Set(["studio", "a2a json-rpc", "a2a agent card"]);

/** A value with the dispatch credential's prefix; this server has no dispatch configured. */
const DISPATCH_SHAPED = "omega-dispatch.eyJzeW50aGV0aWMiOnRydWV9.c3ludGhldGlj";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function front(extra: Partial<FrontServerOptions> = {}) {
  const upstream = createServer((req, res) => { req.resume(); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.close(() => resolve()); upstream.closeAllConnections(); }));
  const server = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(TOKEN),
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE_TOKEN },
    origins: new ServeOriginPolicy(["https://allowed.example"]), studioPage: false, draining: () => false, env: {},
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }), ...extra
  } as unknown as FrontServerOptions);
  cleanups.push(() => server.close(100));
  const url = `http://127.0.0.1:${server.port}`;
  return (mount: (typeof MOUNTS)[number], headers: OutgoingHttpHeaders = {}) => send(url, mount.path, headers, mount.method, mount.method === "POST" ? "{}" : undefined);
}

function send(url: string, path: string, headers: OutgoingHttpHeaders, method: string, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url + path, { method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }) } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end(body);
  });
}

/** Status, every header that is not a clock or a connection detail, and the body. */
const bytes = (reply: Reply) => ({ status: reply.status, body: reply.body,
  headers: Object.fromEntries(Object.entries(reply.headers).filter(([name]) => !["date", "connection", "keep-alive", "x-request-id"].includes(name)).sort()) });

describe("the 401 for a presented credential the server does not accept", () => {
  it.each(MOUNTS)("SERVE-DIGEST-BEARER-CANONICAL-CODE a digest sent as the bearer is invalid_token on $name", async (mount) => {
    const reply = await (await front())(mount, mount.credential(DIGEST));
    expect(reply.status).toBe(401);
    expect(reply.headers["www-authenticate"]).toBe(CHALLENGE_INVALID);
    if (STUDIO_ENVELOPE.has(mount.name)) {
      const { code, message, details } = JSON.parse(reply.body).error;
      expect(code).toBe("invalid_token");
      expect(details).toEqual({ expects: "serve_token" });
      // The message states the fix the SDK's local digest refusal states.
      expect(message.endsWith(SERVE_TOKEN_FIX), message).toBe(true);
    }
    expect(reply.body).not.toContain(DIGEST.replace(/^sha256:/, ""));
  });

  it.each(MOUNTS)("NO-ORACLE-THREE-CREDENTIAL-KINDS malformed, unknown, expired and digest bearers are byte-identical on $name", async (mount) => {
    const send = await front();
    const rows: OutgoingHttpHeaders[] = [
      mount.credential("not a token"), mount.credential("x".repeat(9)), mount.credential(ROTATED_OUT), mount.credential(DIGEST),
      ...(mount.name === "langgraph x-api-key" ? [] : [{ authorization: "Basic dGVzdDp0ZXN0" }, { authorization: `Token ${TOKEN}` }])
    ];
    const replies = [];
    for (const headers of rows) replies.push(bytes(await send(mount, headers)));
    for (const [index, reply] of replies.entries()) expect(reply, `row ${index}`).toEqual(replies[0]);
    expect(replies[0]!.status).toBe(401);
    expect(replies[0]!.body).not.toContain(ROTATED_OUT);
  });

  it.each(MOUNTS)("MISSING-CREDENTIAL-FORM-UNCHANGED no credential keeps the unauthorized challenge on $name", async (mount) => {
    const send = await front();
    const missing = await send(mount);
    expect(missing.status).toBe(401);
    expect(missing.headers["www-authenticate"]).toBe(CHALLENGE_MISSING);
    if (STUDIO_ENVELOPE.has(mount.name)) expect(JSON.parse(missing.body).error).toMatchObject({ code: "unauthorized", details: { expects: "serve_token" } });
    else expect(missing.body).not.toContain("expects");
    // An empty Authorization carries no credential: it is the missing answer.
    if (mount.name !== "langgraph x-api-key") expect(bytes(await send(mount, { authorization: "" }))).toEqual(bytes(missing));
  });

  it.each(MOUNTS.filter((mount) => mount.name !== "langgraph x-api-key"))("BLANK-AND-BARE-SCHEME an all-space Authorization is the missing answer and a bare Bearer is invalid_token on $name", async (mount) => {
    const send = await front();
    const missing = bytes(await send(mount));
    const invalid = bytes(await send(mount, mount.credential(DIGEST)));
    expect([missing.status, invalid.status]).toEqual([401, 401]);
    expect(bytes(await send(mount, { authorization: "   " }))).toEqual(missing);
    for (const authorization of ["Bearer", "Bearer   "]) expect(bytes(await send(mount, { authorization })), authorization).toEqual(invalid);
  });

  it("LANGGRAPH-API-KEY-FORMS a blank x-api-key is the missing answer and a repeated one is invalid_token", async () => {
    const send = await front();
    const mount = MOUNTS[1];
    const missing = bytes(await send(mount));
    const invalid = bytes(await send(mount, mount.credential(DIGEST)));
    expect(missing.headers["www-authenticate"]).toBe(CHALLENGE_MISSING);
    expect(invalid.headers["www-authenticate"]).toBe(CHALLENGE_INVALID);
    for (const blank of ["", "   "]) expect(bytes(await send(mount, { "x-api-key": blank })), JSON.stringify(blank)).toEqual(missing);
    // node:http sends an array value as one header line per element; the server joins them ("a, b"), which the mount refuses.
    for (const keys of [[TOKEN, TOKEN], [TOKEN, DIGEST], ["", TOKEN]]) expect(bytes(await send(mount, { "x-api-key": keys })), keys.join("|")).toEqual(invalid);
    // A blank Authorization beside a valid key is a presented credential the mount refuses.
    expect(bytes(await send(mount, { authorization: "", "x-api-key": TOKEN }))).toEqual(invalid);
    // A Studio route ignores x-api-key: a key alone there carries no credential.
    expect(bytes(await send(MOUNTS[0], { "x-api-key": TOKEN }))).toEqual(bytes(await send(MOUNTS[0])));
  });

  it("FORBIDDEN-GUARD a valid credential without permission stays 403", async () => {
    const send = await front({ auth: { "*": () => ({ allow: false, status: 403, reason: "Synthetic refusal." }) } } as Partial<FrontServerOptions>);
    const reply = await send(MOUNTS[0], MOUNTS[0].credential(TOKEN));
    expect(reply.status).toBe(403);
    expect(reply.headers["www-authenticate"]).toBeUndefined();
  });
});

describe("a dispatch-shaped bearer on a server with no dispatch configured", () => {
  it.each(MOUNTS)("SERVE-DISPATCH-PREFIX-UNCONFIGURED-IS-INVALID-TOKEN is byte-identical to an unknown token on $name", async (mount) => {
    const send = await front();
    const unknown = bytes(await send(mount, mount.credential(ROTATED_OUT)));
    expect(unknown.status).toBe(401);
    expect(unknown.headers["www-authenticate"]).toBe(CHALLENGE_INVALID);
    expect(bytes(await send(mount, mount.credential(DISPATCH_SHAPED)))).toEqual(unknown);
  });

  it.each(MOUNTS)("SERVE-DISPATCH-PREFIX-UNCONFIGURED-IS-INVALID-TOKEN with a project-auth hook equals no credential on $name", async (mount) => {
    const send = await front({ authenticate: () => null } as unknown as Partial<FrontServerOptions>);
    const missing = bytes(await send(mount));
    expect(missing.headers["www-authenticate"]).toBe(CHALLENGE_MISSING);
    expect(bytes(await send(mount, mount.credential(DISPATCH_SHAPED)))).toEqual(missing);
  });

  const ROUTES = [
    { name: "health head", method: "HEAD", path: "/health" }, { name: "a2a jwks", method: "GET", path: "/.well-known/jwks.json" },
    { name: "studio open document", method: "GET", path: "/studio/v1/openapi.json" }, { name: "studio dispatch path", method: "POST", path: "/studio/v1/runs" },
    { name: "studio crons", method: "GET", path: "/studio/v1/crons" }, { name: "mcp", method: "POST", path: "/mcp" }, { name: "metrics", method: "GET", path: "/metrics" }
  ] as unknown as ReadonlyArray<(typeof MOUNTS)[number]>;
  const ORIGINS: OutgoingHttpHeaders[] = [{}, { origin: "https://allowed.example" }, { origin: "https://refused.example" }];

  it.each([...MOUNTS, ...ROUTES])("SERVE-DISPATCH-PREFIX-UNCONFIGURED-IS-INVALID-TOKEN answers as an unknown token with any origin and on a preflight on $name", async (mount) => {
    const send = await front();
    const credential = (value: string): OutgoingHttpHeaders => mount.name === "langgraph x-api-key" ? { "x-api-key": value } : { authorization: `Bearer ${value}` };
    const preflight = { ...mount, method: "OPTIONS" } as unknown as (typeof MOUNTS)[number];
    for (const origin of ORIGINS) {
      expect(bytes(await send(mount, { ...origin, ...credential(DISPATCH_SHAPED) })), JSON.stringify(origin)).toEqual(bytes(await send(mount, { ...origin, ...credential(ROTATED_OUT) })));
      const ask = { ...origin, "access-control-request-method": mount.method };
      expect(bytes(await send(preflight, { ...ask, ...credential(DISPATCH_SHAPED) })), `OPTIONS ${JSON.stringify(origin)}`).toEqual(bytes(await send(preflight, { ...ask, ...credential(ROTATED_OUT) })));
    }
  });

  it("SERVE-DISPATCH-PREFIX-UNCONFIGURED-IS-INVALID-TOKEN the public health route answers it as an unknown token", async () => {
    const send = await front();
    const health = { name: "health", method: "GET", path: "/health" } as unknown as (typeof MOUNTS)[number];
    const unknown = bytes(await send(health, { authorization: `Bearer ${ROTATED_OUT}` }));
    expect(unknown.status).toBe(200);
    expect(bytes(await send(health, { authorization: `Bearer ${DISPATCH_SHAPED}` }))).toEqual(unknown);
  });
});

describe("a project-auth deployment", () => {
  const hook = { authenticate: () => null } as unknown as Partial<FrontServerOptions>;

  it.each(MOUNTS)("HOOK-DIGEST-BEARER-EQUALS-NO-CREDENTIAL every presented kind answers the no-credential 401 on $name", async (mount) => {
    const send = await front(hook);
    const missing = bytes(await send(mount));
    expect(missing.status).toBe(401);
    expect(missing.headers["www-authenticate"]).toBe(CHALLENGE_MISSING);
    if (STUDIO_ENVELOPE.has(mount.name)) expect(JSON.parse(missing.body).error.details).toEqual({ expects: "project_identity" });
    else expect(missing.body).not.toContain("expects");
    const kinds: OutgoingHttpHeaders[] = [mount.credential(DIGEST), mount.credential(ROTATED_OUT), mount.credential(TOKEN), mount.credential("not a token"), mount.credential("x".repeat(9)),
      ...(mount.name === "langgraph x-api-key" ? [{ "x-api-key": [TOKEN, TOKEN] }, { "x-api-key": "" }]
        : [{ authorization: "Basic dGVzdDp0ZXN0" }, { authorization: `Token ${TOKEN}` }, { authorization: "Bearer" }, { authorization: "   " }])];
    for (const headers of kinds) expect(bytes(await send(mount, headers)), JSON.stringify(headers)).toEqual(missing);
  });
});

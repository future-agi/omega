// Generated test keys, a deterministic local worker, and the same SQLite file used by Studio.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson } from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import type { IncomingMessage } from "node:http";
import { StudioDevStore } from "@omega/studio";
import { configureDispatch } from "./dispatch-credential.js";
import { prepareAgentServerRevision } from "./agent-server-revision.js";
import { startAgentServer, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const pair = generateKeyPairSync("ed25519"), backup = generateKeyPairSync("ed25519");
const key = pair.publicKey.export({ format: "jwk" }).x!, key2 = backup.publicKey.export({ format: "jwk" }).x!;
const body = { input: "Ada", entry: "greet" }, route = "/studio/v1/runs";
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function claims(patch = {}) {
  const now = Math.floor(Date.now() / 1000);
  return { v: 1, ten: "tenant", aud: "dep", rev: 7, op: "createRun", entry: "greet", thread: null, sub: "alice",
    iat: now, exp: now + 30, jti: randomBytes(16).toString("base64url"), bh: createHash("sha256").update(canonicalJson(body)).digest("base64url"), ...patch };
}
function signed(payload = JSON.stringify(claims()), signer = pair) {
  const bytes = Buffer.from(payload);
  return `omega-dispatch.v1.${bytes.toString("base64url")}.${sign(null, bytes, signer.privateKey).toString("base64url")}`;
}
async function fixture(keys: string | null = key, opts: Partial<AgentServerOptions> = {}, managed = true, tenant = "tenant") {
  const root = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "dispatch-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const token = mintServeToken(), env = { ...process.env, OMEGA_DEPLOY_NAME: "dep", OMEGA_DEPLOY_REVISION: "7", OMEGA_DEPLOY_TENANT: tenant, OMEGA_RUN_SOURCE: "check" };
  const server = await startAgentServer({ projectPath: fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), port: 0, token,
    ...(managed ? { managedRuntime: { expectedAdmissionGeneration: opts.storePath ? 1 : 0 } } : {}),
    storePath: path.join(dir, "runs.sqlite"), env: { ...env, OMEGA_DISPATCH_PUBLIC_KEYS: keys ?? undefined }, ...opts });
  cleanup.push(() => server.close());
  const get = (pathname: string) => fetch(server.url + pathname, { headers: { authorization: `Bearer ${token}` } }).then(r => r.json());
  const call = (credential: string | null, pathname = route, method = "POST", headers = {}, raw = JSON.stringify(body, null, 2)) => fetch(server.url + pathname, {
    method, headers: { ...(credential === null ? {} : { authorization: `Bearer ${credential}` }), "content-type": "application/json", ...headers },
    ...(method === "GET" ? {} : { body: raw }), signal: AbortSignal.timeout(15_000) });
  return { server, token, get, call };
}
async function refused(response: Response, credential: string, status: number, code?: string) {
  expect(response.status).toBe(status);
  const text = await response.text();
  expect(text.includes(credential)).toBe(false);
  if (code) expect(JSON.parse(text).error.code).toBe(code);
}

it("validates dispatch configuration before a candidate can acknowledge activation", () => {
  expect(() => prepareAgentServerRevision({ projectPath: ".", storePath: "unused.sqlite", token: mintServeToken(),
    env: { OMEGA_DEPLOY_NAME: "dep", OMEGA_DEPLOY_REVISION: "7", OMEGA_DISPATCH_PUBLIC_KEYS: "invalid" } }))
    .toThrow("Invalid OMEGA_DISPATCH_PUBLIC_KEYS");
});

it("all four operations bind exact bodies, authorize as dispatch, and consume once across front instances", async () => {
  const seen: unknown[] = [];
  const f = await fixture(`${key2},${key}`, { auth: { "*": request => { seen.push(request.principal); return { allow: true }; } } });
  let last: { credential: string; pathname: string } | undefined;
  const created = await f.call(f.token, "/studio/v1/threads", "POST", {}, "{}");
  expect(created.status).toBe(201);
  const thread = (await created.json()).id;
  let count = 0;
  for (const [threadId, stream] of [[null, false], [null, true], [thread, false], [thread, true]] as const) {
    const op = `create${threadId ? "Thread" : ""}Run${stream ? "Stream" : ""}`;
    const pathname = (threadId ? `/studio/v1/threads/${threadId}/runs` : route) + (stream ? "/stream" : "");
    const sub = stream ? "écho ☃ " : "alice", id = `dispatch:${sub}`;
    const credential = signed(JSON.stringify(claims({ thread: threadId, op, sub })));
    const result = await f.call(credential, pathname);
    expect(result.status).toBe(200);
    if (stream) expect(await result.text()).toContain("event: studio.end"); else await result.json();
    expect(seen).toContainEqual({ kind: "dispatch", id });
    expect((await f.get("/studio/v1/receipts")).receipts).toContainEqual(expect.objectContaining({ id: result.headers.get("studio-receipt-id"), actor: id }));
    await refused(await f.call(credential, pathname), credential, 409, "dispatch_credential_used");
    expect((await f.get(route)).runs).toHaveLength(++count);
    last = { credential, pathname };
  }
  await f.server.close();
  const other = await fixture(key, { storePath: f.server.storePath });
  await refused(await other.call(last!.credential, last!.pathname), last!.credential, 409, "dispatch_credential_used");
  expect((await other.get(route)).runs).toHaveLength(count);
}, 60_000);

it("keeps dispatch off on ordinary independent stores with identical deployment stamps", async () => {
  const a = await fixture(key, {}, false), b = await fixture(key, {}, false), credential = signed();
  expect(a.server.storePath).not.toBe(b.server.storePath);
  for (const f of [a, b]) {
    // With dispatch off, a dispatch credential is a bearer like any other: the one invalid_token 401 of a refused token.
    const response = await f.call(credential);
    expect(response.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
    await refused(response, credential, 401, "invalid_token");
    expect((await f.get(route)).runs).toHaveLength(0);
  }
}, 30_000);

it("rechecks the lifetime inside the admission write before inserting the jti", async () => {
  const f = await fixture(), store = await StudioDevStore.open({ location: f.server.storePath });
  const c = claims(), credential = signed(JSON.stringify(c)), clock = vi.spyOn(Date, "now");
  try {
    const identity = store.revisionOwnership.activeRuntime("dep", 7)!;
    const verify = configureDispatch({ OMEGA_DISPATCH_PUBLIC_KEYS: key, OMEGA_DEPLOY_TENANT: "tenant" })(store,
      { name: "dep", revision: 7 }, write => store.revisionOwnership.withCurrentAdmission(identity, () => {
        clock.mockReturnValue(c.exp * 1000); // Exact expiry once the writer has the lock.
        return write();
      }));
    const req = { url: route, method: "POST", headers: {}, headersDistinct: { authorization: [`Bearer ${credential}`] } } as unknown as IncomingMessage;
    const result = await verify!(credential, req, route, async () => Buffer.from(JSON.stringify(body)));
    if (typeof result === "number") throw new Error("Expected credential valid before lock acquisition");
    expect(result.consume()).toBe(401);
    expect(store.sqlite.prepare("SELECT 1 FROM serve_dispatch_jti WHERE jti=?").get(c.jti)).toBeUndefined();
  } finally { clock.mockRestore(); store.close(); }
}, 30_000);

it("does not consume a credential refused by the draining front", async () => {
  const f = await fixture(); await f.server.drain();
  const c = claims(), credential = signed(JSON.stringify(c));
  await refused(await f.call(credential), credential, 503, "server_closing");
  const store = await StudioDevStore.open({ location: f.server.storePath });
  try { expect(store.sqlite.prepare("SELECT 1 FROM serve_dispatch_jti WHERE jti=?").get(c.jti)).toBeUndefined(); }
  finally { store.close(); }
}, 30_000);

it("answers ordinary preflights on dispatch routes, but refuses browser dispatch before consuming and never grants it CORS", async () => {
  const origin = "https://console.example", f = await fixture(key, { allowOrigins: [origin] }), credential = signed();
  // An ordinary browser client (user bearer or OIDC) still needs these preflights while dispatch is enabled.
  for (const [pathname, method] of [[route, "POST"], ["/studio/v1/threads/t/crons", "POST"], ["/studio/v1/crons/c", "DELETE"]]) {
    const r = await fetch(f.server.url + pathname, { method: "OPTIONS", headers: { origin, "access-control-request-method": method, "access-control-request-headers": "authorization" } });
    expect(r.headers.get("access-control-allow-origin")).toBe(origin); await r.text();
  }
  // DI-4: a browser-originated dispatch is refused before consume; the same credential still works server-side, once.
  for (let i = 0; i < 2; i++) {
    const r = await f.call(credential, route, "POST", { origin });
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
    await refused(r, credential, 403, "dispatch_credential_scope");
  }
  expect((await f.get(route)).runs).toHaveLength(0);
  for (const status of [200, 409]) {
    const r = await f.call(credential, route, "POST");
    expect(r.status).toBe(status); expect(r.headers.get("access-control-allow-origin")).toBeNull(); await r.text();
  }
}, 30_000);

it("challenges configured dispatch 401s without granting CORS or challenging 403s and 409s", async () => {
  const origin = "https://console.example", f = await fixture(key, { allowOrigins: [origin] });
  const malformed = signed().replace(".v1.", ".v2."), expired = signed(JSON.stringify(claims({ iat: 1, exp: 2 })));
  for (const credential of [signed(undefined, backup), malformed, expired]) {
    const r = await f.call(credential);
    await refused(r, credential, 401, "invalid_dispatch_credential");
    expect(r.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
  }

  const browserDispatch = await f.call(malformed, route, "POST", { origin });
  await refused(browserDispatch, malformed, 403, "dispatch_credential_scope");
  expect(browserDispatch.headers.get("www-authenticate")).toBeNull();
  expect(browserDispatch.headers.get("access-control-allow-origin")).toBeNull();

  // The thread list is not a dispatch path, so this request reaches the verifier despite its Origin.
  const browserThreads = await f.call(malformed, "/studio/v1/threads", "GET", { origin });
  await refused(browserThreads, malformed, 401, "invalid_dispatch_credential");
  expect(browserThreads.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
  expect(browserThreads.headers.get("access-control-allow-origin")).toBeNull();

  const outOfScope = signed(JSON.stringify(claims({ aud: "other" })));
  const scope = await f.call(outOfScope);
  await refused(scope, outOfScope, 403, "dispatch_credential_scope");
  expect(scope.headers.get("www-authenticate")).toBeNull();

  // An inbox read consumes a credential without starting a run.
  const inbox = "/studio/v1/interrupts";
  const poll = signed(JSON.stringify(claims({ op: "listInterrupts", entry: null, bh: createHash("sha256").digest("base64url") })));
  const first = await f.call(poll, inbox, "GET");
  expect(first.status).toBe(200); await first.text();
  const replay = await f.call(poll, inbox, "GET");
  await refused(replay, poll, 409, "dispatch_credential_used");
  expect(replay.headers.get("www-authenticate")).toBeNull();
  expect((await f.get(route)).runs).toHaveLength(0);
}, 30_000);

it("refuses stream query strings without consuming the credential", async () => {
  const f = await fixture(), path = route + "/stream", credential = signed(JSON.stringify(claims({ op: "createRunStream" })));
  await refused(await f.call(credential, path + "?streamMode=values"), credential, 403, "dispatch_credential_scope");
  const r = await f.call(credential, path); expect(r.status).toBe(200); await r.text();
}, 30_000);

it("partitions HTTP idempotency by the verified tenant on the same store", async () => {
  const a = await fixture(), headers = { "idempotency-key": "same-key" };
  const first = await a.call(signed(), route, "POST", headers); expect(first.status).toBe(200); await first.text();
  await a.server.close();
  const b = await fixture(key, { storePath: a.server.storePath }, true, "tenant-b");
  const second = await b.call(signed(JSON.stringify(claims({ ten: "tenant-b" }))), route, "POST", headers);
  expect(second.status).toBe(200); await second.text(); expect((await b.get(route)).runs).toHaveLength(2);
}, 60_000);

it("rejects malformed and out-of-scope credentials without starting anything or returning their value", async () => {
  const f = await fixture(), valid = signed(), now = Math.floor(Date.now() / 1000);
  const invalid = [valid.replace(".v1.", ".v2."), valid + ".extra", valid + "=", signed(undefined, backup), signed("not json"),
    signed(JSON.stringify(claims()).replace('{', '{"\\u0076":1,')), ...[{ extra: 1 }, { v: 2 }, { jti: "bad" }, { bh: "bad" }, { rev: "7" }, { ten: undefined },
      { op: "deleteRun" }, { sub: "a:b" }, { sub: "bad\u0085" }, { sub: "" }, { sub: "x".repeat(129) }, { iat: now - 20, exp: now },
      { iat: now + 10, exp: now + 30 }, { exp: now + 50 }].map(patch => signed(JSON.stringify(claims(patch))))];
  for (const credential of invalid) {
    const r = await f.call(credential);
    await refused(r, credential, 401, "invalid_dispatch_credential");
    expect(r.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
  }
  for (const patch of [{ aud: "other" }, { ten: "other" }, { rev: 8 }, { op: "createRunStream" }, { entry: null }, { thread: "other" },
    { bh: randomBytes(32).toString("base64url") }]) {
    const credential = signed(JSON.stringify(claims(patch)));
    await refused(await f.call(credential), credential, 403, "dispatch_credential_scope");
  }
  for (const [p, m] of [[route + "/", "POST"], [route.replace("runs", "%72uns"), "POST"], ["/health", "GET"], ["/docs", "GET"], [route, "GET"]]) {
    await refused(await f.call(valid, p, m), valid, 403, "dispatch_credential_scope");
  }
  await refused(await f.call(valid, route, "POST", { "x-http-method-override": "GET" }), valid, 403, "dispatch_credential_scope");
  for (const r of [await f.call(null, `${route}?token=${valid}`), await f.call(null, route, "POST", { cookie: `token=${valid}` }),
    await f.call(null, route, "POST", {}, JSON.stringify({ ...body, token: valid }))]) {
    await refused(r, valid, 401);
    expect(r.headers.get("www-authenticate")).toBe('Bearer realm="omega-studio"');
  }
  expect((await f.get(route)).runs).toHaveLength(0);
}, 60_000);

it("reserves only the dispatch namespace and refuses non-finite JSON before consuming", async () => {
  const ordinary = `omega-dispatch-${randomBytes(32).toString("hex")}`, f = await fixture(key, { token: ordinary });
  expect((await f.call(ordinary, route, "GET")).status).toBe(200);
  const bh = createHash("sha256").update(canonicalJson({ ...body, input: null })).digest("base64url");
  const credential = signed(JSON.stringify(claims({ bh })));
  await refused(await f.call(credential, route, "POST", {}, '{"entry":"greet","input":1e400}'), credential, 403, "dispatch_credential_scope");
  const res = await f.call(null, route, "POST", { authorization: `bearer  ${credential}` }, JSON.stringify({ ...body, input: null }));
  await res.text();
  await refused(await f.call(credential, route, "POST", {}, JSON.stringify({ ...body, input: null })), credential, 409, "dispatch_credential_used");
}, 30_000);

it("does not admit any cron operations, or consume a run credential on their behalf", async () => {
  const f = await fixture(), credential = signed();
  for (const [p, m] of [["/studio/v1/crons", "POST"], ["/studio/v1/threads/t/crons", "POST"], ["/studio/v1/crons", "GET"], ["/studio/v1/crons/t", "DELETE"]]) {
    await refused(await f.call(credential, p, m), credential, 403, "dispatch_credential_scope");
  }
  expect((await f.get("/studio/v1/crons")).crons).toEqual([]);
  expect((await f.call(credential)).status).toBe(200);
}, 30_000);

it("a dispatch start is answered under the default-on admission handshake after the front read its body for the hash", async () => {
  const f = await fixture(), credential = signed();
  expect((await f.call(credential)).status).toBe(200);
}, 30_000);

it("hashes an absent body as zero bytes, distinct from an empty JSON object", async () => {
  const f = await fixture(), credential = signed(JSON.stringify(claims({ entry: null, bh: createHash("sha256").digest("base64url") })));
  await refused(await f.call(credential, route, "POST", {}, "{}"), credential, 403, "dispatch_credential_scope");
  await (await f.call(credential, route, "POST", {}, "")).text(); // Studio may reject the default entry's input, but admission consumed the credential.
  await refused(await f.call(credential, route, "POST", {}, ""), credential, 409, "dispatch_credential_used");
}, 30_000);

it("does not allow custom authentication to impersonate dispatch, or enable dispatch without keys", async () => {
  const f = await fixture(null, { authenticate: () => ({ kind: "user", id: "dispatch:alice" }) });
  const valid = signed();
  // With no keys, dispatch is off: the hook sees the credential, its reserved dispatch: identity is refused, and the answer
  // is the project-auth 401 every refused request gets.
  const response = await f.call(valid);
  expect(response.headers.get("www-authenticate")).toBe('Bearer realm="omega-studio"');
  await refused(response, valid, 401, "unauthorized");
  await refused(await f.call(f.token), f.token, 401);
}, 30_000);

it.each([`${key},${key2},${key}`, randomBytes(31).toString("base64url"), key + "="])("refuses invalid key configuration at startup", async keys => {
  await expect(fixture(keys)).rejects.toThrow(/OMEGA_DISPATCH_PUBLIC_KEYS/);
}, 30_000);

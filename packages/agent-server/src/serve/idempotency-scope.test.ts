// Under omega serve a client's Idempotency-Key is scoped to the caller's principal. It also carries the caller's scope (the allow's
// filter, and the stamp of a stamping operation): one principal whose handler gives different scopes per request does not replay
// the answer produced under one scope in another. Scheduled starts scope their key the same way.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { firingKey } from "./crons.js";
import { principalIdempotencyKey } from "./dispatch-principal-key.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-idempotency-scope-token-0000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// One principal (`alice`); the scope comes from a request header, as a handler that scopes by a claim or a tenant header would.
const SCOPED_POLICY = `
  const SCOPED = ['createThread', 'createPromptVersion', 'getThread', 'listThreads', 'listPromptVersions', 'getPromptVersion'];
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: 'alice', attributes: { scope: typeof headers['x-fixture-scope'] === 'string' ? headers['x-fixture-scope'] : 'a' } }),
    auth: { '*': request => {
      const scope = request.principal.attributes.scope;
      if (request.operationId === 'createThread' || request.operationId === 'createPromptVersion') return { allow: true, metadata: { scope }, filter: { scope } };
      if (SCOPED.includes(request.operationId)) return { allow: true, filter: { scope } };
      return { allow: true };
    } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "idempotency-scope-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(dir, "omega.studio.json"), "utf8")) as Record<string, unknown>;
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), SCOPED_POLICY);
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = async (method: string, pathname: string, scope: string, body?: unknown, extra: Record<string, string> = {}) => {
    const response = await fetch(server.url + pathname, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-scope": scope, ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
    });
    const text = await response.text();
    return { status: response.status, text, replayed: response.headers.get("idempotent-replayed") === "true", json: (): any => JSON.parse(text) };
  };
  return { call };
}

describe("a keyed write is not replayed across scopes", () => {
  it("createThread: the same key, path and body under scope B writes a thread in B instead of replaying A's answer", { timeout: 60_000 }, async () => {
    const { call } = await fixture();
    const key = { "idempotency-key": "thread-key-1" };
    const body = { entryId: "greet" };
    const a = await call("POST", "/studio/v1/threads", "a", body, key);
    expect([a.status, a.replayed]).toEqual([201, false]);
    const b = await call("POST", "/studio/v1/threads", "b", body, key);
    expect([b.status, b.replayed]).toEqual([201, false]);
    expect(b.json().id).not.toBe(a.json().id);
    const listed = async (scope: string) => (await call("GET", "/studio/v1/threads", scope)).json().threads.map((thread: { id: string }) => thread.id);
    expect(await listed("a")).toEqual([a.json().id]);
    expect(await listed("b")).toEqual([b.json().id]);
  });

  it("createPromptVersion: the same key, path and body under scope B writes B's own version", { timeout: 60_000 }, async () => {
    const { call } = await fixture();
    const key = { "idempotency-key": "prompt-key-1" };
    const body = { name: "Greeting", role: "system", template: "Hello {{who}}", variables: [], previousVersionId: null };
    const a = await call("POST", "/studio/v1/prompts/greeting/versions", "a", body, key);
    expect([a.status, a.replayed]).toEqual([201, false]);
    const b = await call("POST", "/studio/v1/prompts/greeting/versions", "b", body, key);
    expect([b.status, b.replayed]).toEqual([201, false]);
    for (const scope of ["a", "b"]) {
      const versions = (await call("GET", "/studio/v1/prompts/greeting/versions", scope)).json().items;
      expect([scope, versions.length]).toEqual([scope, 1]);
    }
  });

  it("the same scope still replays: the first answer byte for byte, and nothing is written again", { timeout: 60_000 }, async () => {
    const { call } = await fixture();
    const key = { "idempotency-key": "thread-key-2" };
    const body = { entryId: "greet" };
    const first = await call("POST", "/studio/v1/threads", "a", body, key);
    const again = await call("POST", "/studio/v1/threads", "a", body, key);
    expect([first.status, again.status, again.replayed]).toEqual([201, 201, true]);
    expect(again.text).toBe(first.text);
    expect((await call("GET", "/studio/v1/threads", "a")).json().threads).toHaveLength(1);
  });
});

describe("the key's namespace", () => {
  it("keeps the bytes of a key with no scope, or an empty one, exactly as before", () => {
    const plain = "p.v1.5d08e7295b38b57c9e0f0e6419fce3b76289467d2304922603dcfb566f11be21.be2974546978e3739e6d6da85c4be9f334ce32df2b9fd4b6ff1b55c0d57e9d44";
    const tenant = "p.v1.5b1cc9804cb6b9ba1704120f7adeecbb661a8289b00ec9ab23ee318b866bbde2.be2974546978e3739e6d6da85c4be9f334ce32df2b9fd4b6ff1b55c0d57e9d44";
    expect(principalIdempotencyKey("user-1", "key-1")).toBe(plain);
    expect(principalIdempotencyKey("dispatch:acme-1", "key-1", "acme")).toBe(tenant);
    expect(principalIdempotencyKey("user-1", "key-1", undefined, {})).toBe(plain);
    expect(principalIdempotencyKey("user-1", "key-1", undefined, { filter: {}, stamp: {} })).toBe(plain);
    expect(principalIdempotencyKey("dispatch:acme-1", "key-1", "acme", {})).toBe(tenant);
  });

  it("separates scopes by filter and by stamp, ignores the order of a record's keys and keeps the original key's digest", () => {
    const base = principalIdempotencyKey("user-1", "key-1");
    const a = principalIdempotencyKey("user-1", "key-1", undefined, { filter: { owner: "a" } });
    const b = principalIdempotencyKey("user-1", "key-1", undefined, { filter: { owner: "b" } });
    const stamped = principalIdempotencyKey("user-1", "key-1", undefined, { stamp: { owner: "a" } });
    expect(new Set([base, a, b, stamped]).size).toBe(4);
    expect(principalIdempotencyKey("user-1", "key-1", undefined, { filter: { x: "1", y: "2" } })).toBe(principalIdempotencyKey("user-1", "key-1", undefined, { filter: { y: "2", x: "1" } }));
    expect(a.split(".")[3]).toBe(base.split(".")[3]);
    expect(principalIdempotencyKey("user-1", "key-1", "acme", { filter: { owner: "a" } })).not.toBe(a);
  });

  it("gives a scheduled start and an HTTP request the same key for the same principal, key and scope", () => {
    const row = { createdBy: "dispatch:acme-1", dispatchTenant: "acme", threadStamp: { owner: "a" }, scope: { owner: "a" } } as never;
    expect(firingKey(row, "fire-1")).toBe(principalIdempotencyKey("dispatch:acme-1", "fire-1", "acme", { filter: { owner: "a" }, stamp: { owner: "a" } }));
    const unscoped = { createdBy: "dispatch:acme-1", dispatchTenant: "acme" } as never;
    expect(firingKey(unscoped, "fire-1")).toBe(principalIdempotencyKey("dispatch:acme-1", "fire-1", "acme"));
    const user = { createdBy: "alice", threadStamp: null, scope: { owner: "a" } } as never;
    expect(firingKey(user, "fire-1")).toBe("fire-1");
  });
});

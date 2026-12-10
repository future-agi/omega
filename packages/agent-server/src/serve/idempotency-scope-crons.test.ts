// A keyed cron write under omega serve is decided by the crons mount, not by the front, so the key the front scopes for it is the
// principal's alone. The mount puts the caller's scope (the allow's filter, and the stamp of a stamping decision) into the key before
// Studio reserves it: one principal whose handler gives different scopes does not replay one scope's cron in another.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import type { ServeAuthHandlers } from "./auth/actions.js";
import { firingKey } from "./crons.js";
import { principalIdempotencyKey } from "./dispatch-principal-key.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-idempotency-scope-crons-token-0000000";
const CRON = { schedule: "@daily", entry: "greet", input: { name: "fixture" } };
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// One principal (`alice`); the scope comes from a request header, as a handler that scopes by a claim or a tenant header would.
// With `scoped` false the allow carries no filter and no stamp.
async function fixture(scoped: boolean | "stamp" | "crons-only" = true) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "idempotency-scope-crons-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const storePath = path.join(dir, "runs.sqlite");
  const scopeOf = (request: { principal: unknown }) => (request.principal as { attributes?: { scope?: string } }).attributes?.scope ?? "a";
  // Threads are stamped with a team and the caller's scope; a cron's runs decision carries the scope as its filter and stamp.
  // "crons-only": no thread-level handler at all; only the crons resource scopes (create stamps by the header, the rest filter by it).
  const cronsOnly: ServeAuthHandlers = { crons: request => request.operationId === "createCron" || request.operationId === "createThreadCron"
    ? { allow: true, metadata: { scope: scopeOf(request) } } : { allow: true, filter: { scope: scopeOf(request) } } };
  const auth: ServeAuthHandlers = scoped === "crons-only" ? cronsOnly : { "*": request => {
    const scope = scopeOf(request);
    if (scoped === false) return { allow: true };
    if (scoped === "stamp") return request.operationId === "createCron" ? { allow: true, metadata: { scope } } : { allow: true };
    switch (request.operationId) {
      case "createThread": return { allow: true, metadata: { team: "t", scope }, filter: { team: "t" } };
      case "createCron": return { allow: true, metadata: { scope }, filter: { scope } };
      case "createThreadCron": return { allow: true, metadata: { scope }, filter: { team: "t" } };
      case "deleteCron": return { allow: true, filter: { team: "t", scope } };
      default: return { allow: true };
    }
  } };
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" }, auth,
    authenticate: ({ headers }: { headers: Readonly<Record<string, unknown>> }) => ({
      kind: "user" as const, id: "alice", attributes: { scope: typeof headers["x-fixture-scope"] === "string" ? headers["x-fixture-scope"] : "a" }
    })
  });
  cleanups.push(() => server.close());
  const call = async (method: string, pathname: string, scope: string, body?: unknown, key?: string) => {
    const response = await fetch(server.url + pathname, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-scope": scope, ...(key === undefined ? {} : { "idempotency-key": key }),
        ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
    });
    const text = await response.text();
    return { status: response.status, text, replayed: response.headers.get("idempotent-replayed") === "true", json: (): any => JSON.parse(text) };
  };
  const keys = (): string[] => {
    const db = new DatabaseSync(storePath);
    try { const found: string[] = []; for (const row of db.prepare("SELECT key FROM studio_write_keys").all() as Array<{ key: string }>) found.push(String(row.key).replace(/^\u001f/, "")); return found; } finally { db.close(); }
  };
  const thread = async (scope: string) => (await call("POST", "/studio/v1/threads", scope, { entryId: "greet" })).json().id as string;
  const crons = async (scope: string) => (await call("GET", "/studio/v1/crons", scope)).json().crons.map((cron: { id: string }) => cron.id) as string[];
  return { call, keys, thread, crons };
}

describe("a keyed cron create is not replayed across scopes", () => {
  it("POST /studio/v1/crons: the same key, path and body under scope B creates B's own cron instead of A's", { timeout: 60_000 }, async () => {
    const f = await fixture();
    const a = await f.call("POST", "/studio/v1/crons", "a", CRON, "cron-key-1");
    expect([a.status, a.replayed]).toEqual([201, false]);
    const b = await f.call("POST", "/studio/v1/crons", "b", CRON, "cron-key-1");
    expect([b.status, b.replayed]).toEqual([201, false]);
    expect(b.json().id).not.toBe(a.json().id);
    expect(b.text).not.toContain(a.json().id);
    expect((await f.crons("a")).sort()).toEqual([a.json().id, b.json().id].sort());
  });

  it("POST /studio/v1/threads/{id}/crons on one thread: scope B creates B's own cron instead of A's", { timeout: 60_000 }, async () => {
    const f = await fixture();
    const route = `/studio/v1/threads/${await f.thread("a")}/crons`;
    const a = await f.call("POST", route, "a", CRON, "thread-cron-key");
    expect([a.status, a.replayed]).toEqual([201, false]);
    const b = await f.call("POST", route, "b", CRON, "thread-cron-key");
    expect([b.status, b.replayed]).toEqual([201, false]);
    expect(b.json().id).not.toBe(a.json().id);
    expect(b.text).not.toContain(a.json().id);
  });

  it("the stamp alone separates scopes: an allow with a stamp and no filter", { timeout: 60_000 }, async () => {
    const f = await fixture("stamp");
    const a = await f.call("POST", "/studio/v1/crons", "a", CRON, "stamp-key");
    const b = await f.call("POST", "/studio/v1/crons", "b", CRON, "stamp-key");
    expect([a.status, a.replayed, b.status, b.replayed]).toEqual([201, false, 201, false]);
    expect(b.json().id).not.toBe(a.json().id);
  });
});

describe("the same scope still replays", () => {
  it("the same key and request under the same scope returns the first answer byte for byte and creates nothing", { timeout: 60_000 }, async () => {
    const f = await fixture();
    const first = await f.call("POST", "/studio/v1/crons", "a", CRON, "cron-key-2");
    const again = await f.call("POST", "/studio/v1/crons", "a", CRON, "cron-key-2");
    expect([first.status, again.status, again.replayed]).toEqual([201, 201, true]);
    expect(again.text).toBe(first.text);
    expect(await f.crons("a")).toEqual([first.json().id]);
  });
});

describe("the key Studio receives", () => {
  it("with no filter and no stamp equals the front's principal-only key, byte for byte", { timeout: 60_000 }, async () => {
    const f = await fixture(false);
    expect((await f.call("POST", "/studio/v1/crons", "a", CRON, "plain-key")).status).toBe(201);
    expect(f.keys()).toEqual([principalIdempotencyKey("alice", "plain-key")]);
  });

  it("carries the filter and the stamp a scope gave", { timeout: 60_000 }, async () => {
    const f = await fixture();
    expect((await f.call("POST", "/studio/v1/crons", "a", CRON, "scoped-key")).status).toBe(201);
    expect(f.keys()).toEqual([principalIdempotencyKey("alice", "scoped-key", undefined, { filter: { scope: "a" }, stamp: { scope: "a" } })]);
  });
});

describe("a keyed cron delete is not replayed across scopes", () => {
  it("DELETE /studio/v1/crons/{id}: scope B with the key scope A used does not get A's answer", { timeout: 60_000 }, async () => {
    const f = await fixture();
    const route = `/studio/v1/threads/${await f.thread("a")}/crons`;
    const created = await f.call("POST", route, "a", CRON);
    expect(created.status).toBe(201);
    const item = `/studio/v1/crons/${created.json().id}`;
    const removed = await f.call("DELETE", item, "a", undefined, "delete-key");
    expect([removed.status, removed.replayed]).toEqual([200, false]);
    const b = await f.call("DELETE", item, "b", undefined, "delete-key");
    expect(b.replayed).toBe(false);
    expect(b.text).not.toBe(removed.text);
    expect(b.status).toBe(404);
  });

  it("carries the filter the delete's scope gave", { timeout: 60_000 }, async () => {
    const f = await fixture();
    const created = await f.call("POST", `/studio/v1/threads/${await f.thread("a")}/crons`, "a", CRON);
    const before = f.keys();
    expect((await f.call("DELETE", `/studio/v1/crons/${created.json().id}`, "a", undefined, "delete-key-2")).status).toBe(200);
    expect(f.keys().filter(key => !before.includes(key))).toEqual([principalIdempotencyKey("alice", "delete-key-2", undefined, { filter: { team: "t", scope: "a" } })]);
  });
});

describe("a keyed cron write scoped only through crons handlers is not replayed across scopes", () => {
  it("POST /studio/v1/crons: no thread-level filter, the crons handler stamps by the header; scope B creates its own cron", { timeout: 60_000 }, async () => {
    const f = await fixture("crons-only");
    const a = await f.call("POST", "/studio/v1/crons", "a", CRON, "crons-only-key");
    expect([a.status, a.replayed]).toEqual([201, false]);
    const b = await f.call("POST", "/studio/v1/crons", "b", CRON, "crons-only-key");
    expect([b.status, b.replayed]).toEqual([201, false]);
    expect(b.json().id).not.toBe(a.json().id);
    expect(b.text).not.toContain(a.json().id);
  });

  it("DELETE /studio/v1/crons/{id}: scope B with the key scope A used does not get A's answer", { timeout: 60_000 }, async () => {
    const f = await fixture("crons-only");
    const created = await f.call("POST", "/studio/v1/crons", "a", CRON);
    expect(created.status).toBe(201);
    const item = `/studio/v1/crons/${created.json().id}`;
    const removed = await f.call("DELETE", item, "a", undefined, "crons-only-delete");
    expect([removed.status, removed.replayed]).toEqual([200, false]);
    const b = await f.call("DELETE", item, "b", undefined, "crons-only-delete");
    expect(b.replayed).toBe(false);
    expect(b.text).not.toBe(removed.text);
    expect(b.status).toBe(404);
  });

  it("the same scope still replays", { timeout: 60_000 }, async () => {
    const f = await fixture("crons-only");
    const first = await f.call("POST", "/studio/v1/crons", "a", CRON, "crons-only-same");
    const again = await f.call("POST", "/studio/v1/crons", "a", CRON, "crons-only-same");
    expect([first.status, again.status, again.replayed]).toEqual([201, 201, true]);
    expect(again.text).toBe(first.text);
  });

  it("the key carries the owner decision as its own part: a create's stamp and a delete's filter differ from the thread-level parts of the same values", { timeout: 60_000 }, async () => {
    const f = await fixture("crons-only");
    expect((await f.call("POST", "/studio/v1/crons", "a", CRON, "owner-part-key")).status).toBe(201);
    const stored = f.keys();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toBe(principalIdempotencyKey("alice", "owner-part-key", undefined, { ownerStamp: { scope: "a" } }));
    expect(stored[0]).not.toBe(principalIdempotencyKey("alice", "owner-part-key", undefined, { stamp: { scope: "a" } }));
    expect(stored[0]).not.toBe(principalIdempotencyKey("alice", "owner-part-key", undefined, { filter: { scope: "a" } }));
    expect(stored[0]).not.toBe(principalIdempotencyKey("alice", "owner-part-key"));
  });
});

describe("keys outside the owner decision keep their bytes", () => {
  // Literals computed at BASE (principalIdempotencyKey before the owner parts existed).
  it("the principal-only, thread-level scoped and dispatch-tenant keys are the BASE values", () => {
    expect(principalIdempotencyKey("alice", "k1")).toBe("p.v1.0a50500b2a3435fe7472877eb22d48d47a228e946b0b991ab7402a8d00f6b32d.6ab9f1eb8f7d3388f4f9d586f66e99fd54080df2c446f0e58668b09c08a16dd0");
    expect(principalIdempotencyKey("alice", "k1", undefined, { filter: { team: "t" }, stamp: { scope: "a" } })).toBe("p.v1.077011079d4e164dbf8356908bd8e7f0029b5471eadfbd4bba9c952c3cf023ee.6ab9f1eb8f7d3388f4f9d586f66e99fd54080df2c446f0e58668b09c08a16dd0");
    expect(principalIdempotencyKey("dispatch:x", "k1", "tenant-1", { filter: { scope: "a" } })).toBe("p.v1.f90f4a58cf20ee51e87ae07b29c89a950f0c8cd6c56e946920b87772e7a731ba.6ab9f1eb8f7d3388f4f9d586f66e99fd54080df2c446f0e58668b09c08a16dd0");
    expect(principalIdempotencyKey("alice", "k1", undefined, {})).toBe("p.v1.0a50500b2a3435fe7472877eb22d48d47a228e946b0b991ab7402a8d00f6b32d.6ab9f1eb8f7d3388f4f9d586f66e99fd54080df2c446f0e58668b09c08a16dd0");
  });

  it("a scheduled firing's key is the BASE value", () => {
    const row = { createdBy: "dispatch:x", dispatchTenant: "tenant-1", scope: { team: "t" }, threadStamp: { scope: "a" } } as never;
    expect(firingKey(row, "fire-1")).toBe("p.v1.8ee9da2d1b088d998783ae62f3c252475520075d210bd530c1bc4f23708ba8b3.4ef66436ed51851e3fb6efb518b153d7f1bd28b945ccce2ab3d2513c3c385aef");
    expect(firingKey({ createdBy: "alice" } as never, "fire-1")).toBe("fire-1");
  });
});

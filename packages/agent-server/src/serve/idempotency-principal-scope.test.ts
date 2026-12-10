// Real front -> Studio -> worker -> SQLite, with deterministic local credentials and a function model.
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson } from "@omega/core";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-idempotency-deployment-token-000000000000";
const BODY = { entry: "greet", input: "Ada" };
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// These credentials are local test fixtures, not a production authentication example. Two credentials
// resolve to the SAME stable id, with different attributes; identity-looking client headers do not count.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => {
      const credential = headers['x-fixture-credential'];
      if (!['alice-v1', 'alice-v2', 'bob', 'surrogate-a', 'surrogate-b'].includes(credential)) return null;
      const id = credential === 'surrogate-a' ? '\\ud800' : credential === 'surrogate-b' ? '\\ud801'
        : credential === 'bob' ? 'bob' : 'alice';
      return { kind: 'user', id, attributes: { credential } };
    },
    auth: { '*': () => ({ allow: true }) }
  };
`;

async function fixture(withPolicy = true) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "idempotency-principal-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }],
    ...(withPolicy ? { auth: { path: "./auth.mjs:auth" } } : {})
  }));
  if (withPolicy) await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath,
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (method: string, pathname: string, credential: string, body?: unknown, extra: Record<string, string> = {}) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-credential": credential,
      ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
  const run = async (credential: string, pathname: string, key?: string, extra: Record<string, string> = {}) => {
    const response = await call("POST", pathname, credential, BODY, {
      ...(key === undefined ? {} : { "idempotency-key": key }), ...extra
    });
    expect(response.status).toBe(extra.prefer === "respond-async" ? 202 : 200);
    expect(response.headers.has("idempotency-key")).toBe(false);
    const view = await response.json() as { id: string; threadId: string | null };
    expect(typeof view.id).toBe("string");
    return { response, view };
  };
  const stream = async (credential: string, id: string) => {
    const response = await call("GET", `/studio/v1/runs/${encodeURIComponent(id)}/stream?streamMode=events`, credential);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const text = await response.text();
    const frames = text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)) as { runId: string });
    expect(text).toContain("event: events\n");
    expect(text).toContain("event: studio.end\n");
    expect(frames.length).toBeGreaterThan(2);
    expect(frames.every(frame => frame.runId === id)).toBe(true);
    return text;
  };
  const seedLegacy = async (key: string, id: string) => {
    const store = await StudioDevStore.open({ location: storePath });
    try {
      const fingerprint = createHash("sha256").update(`POST /studio/v1/runs\n${canonicalJson(BODY)}`).digest("hex");
      expect(store.idempotency.begin(key, fingerprint)).toEqual({ kind: "new" });
      store.idempotency.attach(key, "run", id);
      store.idempotency.complete(key, 200);
    } finally { store.close(); }
  };
  return { call, run, stream, seedLegacy };
}

it.each(["background", "thread"] as const)("%s run replays and their event streams never cross principals", async kind => {
  const f = await fixture();
  let pathname = "/studio/v1/runs", threadId: string | null = null;
  if (kind === "thread") {
    const response = await f.call("POST", "/studio/v1/threads", "alice-v1", {});
    expect(response.status).toBe(201);
    threadId = (await response.json()).id as string;
    pathname = `/studio/v1/threads/${threadId}/runs`;
  }
  // The policy deliberately admits both principals to this exact same route/body, including the shared
  // thread: resource authorization alone must not be what prevents a cross-principal keyed replay.
  const extra: Record<string, string> = kind === "background" ? { prefer: "respond-async" } : {};
  const alice = await f.run("alice-v1", pathname, "shared-run-key", extra);
  const aliceStream = await f.stream("alice-v1", alice.view.id);
  const bob = await f.run("bob", pathname, "shared-run-key", extra);
  expect.soft(bob.view.id).not.toBe(alice.view.id);
  expect.soft(bob.response.headers.get("idempotent-replayed")).toBeNull();
  expect.soft(JSON.stringify(bob.view)).not.toContain(alice.view.id);
  expect(bob.view.threadId).toBe(threadId);
  // Soft assertions above ensure RED still exercises the actual leaked stream, not only the run view.
  const bobStream = await f.stream("bob", bob.view.id);
  expect.soft(bobStream).not.toContain(alice.view.id);
  const again = await f.run("alice-v1", pathname, "shared-run-key", extra);
  expect(again.view.id).toBe(alice.view.id);
  expect(again.response.headers.get("idempotent-replayed")).toBe("true");
  // Live and fully persisted streams have different replay markers/whitespace, but the same run events.
  const events = (text: string) => text.split("\n").filter(line => line.startsWith("data: "))
    .map(line => JSON.parse(line.slice(6))).filter(frame => frame.mode === "events");
  expect(events(await f.stream("alice-v1", again.view.id))).toEqual(events(aliceStream));
}, 60_000);

it("keeps distinct unpaired-surrogate principal ids isolated for runs, streams and replays", async () => {
  const f = await fixture();
  // ASCII credentials resolve to distinct JS strings that Node's raw UTF-8 hashing conflates.
  const first = await f.run("surrogate-a", "/studio/v1/runs", "unicode-identity");
  await f.stream("surrogate-a", first.view.id);
  const second = await f.run("surrogate-b", "/studio/v1/runs", "unicode-identity");
  expect.soft(second.view.id).not.toBe(first.view.id);
  expect.soft(second.response.headers.get("idempotent-replayed")).toBeNull();
  // Exercise the returned run id even on RED, demonstrating the cross-principal event replay.
  expect.soft(await f.stream("surrogate-b", second.view.id)).not.toContain(first.view.id);
  for (const [credential, original] of [["surrogate-a", first], ["surrogate-b", second]] as const) {
    const replay = await f.run(credential, "/studio/v1/runs", "unicode-identity");
    expect(replay.view.id).toBe(original.view.id);
    expect(replay.response.headers.get("idempotent-replayed")).toBe("true");
  }
}, 60_000);

it("uses the authenticated stable id, not credential attributes or forged actor/principal headers", async () => {
  const f = await fixture();
  const alice = await f.run("alice-v1", "/studio/v1/runs", "stable-identity");
  const spoof = { "x-omega-actor": "user:alice", "x-omega-principal-id": "alice", "x-omega-thread-scope": '{"owner":"alice"}' };
  const bob = await f.run("bob", "/studio/v1/runs", "stable-identity", spoof);
  expect.soft(bob.view.id).not.toBe(alice.view.id);
  const again = await f.run("alice-v2", "/studio/v1/runs", "stable-identity", { ...spoof, "x-omega-actor": "user:bob" });
  expect(again.view.id).toBe(alice.view.id);
  expect(again.response.headers.get("idempotent-replayed")).toBe("true");
  const denied = await f.call("POST", "/studio/v1/runs", "unknown", BODY, { ...spoof, "idempotency-key": "stable-identity" });
  expect(denied.status).toBe(401);
  expect(await denied.text()).not.toContain(alice.view.id);
}, 60_000);

it("does not match a pre-existing unscoped key when a user starts a scoped request", async () => {
  const f = await fixture();
  const old = await f.run("alice-v1", "/studio/v1/runs");
  await f.seedLegacy("legacy-key", old.view.id);
  const scoped = await f.run("alice-v1", "/studio/v1/runs", "legacy-key");
  expect.soft(scoped.view.id).not.toBe(old.view.id);
  expect.soft(scoped.response.headers.get("idempotent-replayed")).toBeNull();
  expect((await f.run("alice-v1", "/studio/v1/runs", "legacy-key")).view.id).toBe(scoped.view.id);
}, 60_000);

it("preserves deployment-token mode, including existing unscoped replays", async () => {
  const f = await fixture(false);
  const old = await f.run("alice-v1", "/studio/v1/runs");
  await f.seedLegacy("token-key", old.view.id);
  const replay = await f.run("bob", "/studio/v1/runs", "token-key", { "x-omega-principal-id": "bob" });
  expect(replay.view.id).toBe(old.view.id);
  expect(replay.response.headers.get("idempotent-replayed")).toBe("true");
}, 60_000);

it("accepts all 255 key characters without truncation and keeps same-principal conflicts", async () => {
  const f = await fixture();
  const key = "k".repeat(254) + "A";
  const alice = await f.run("alice-v1", "/studio/v1/runs", key);
  expect((await f.run("alice-v1", "/studio/v1/runs", key)).view.id).toBe(alice.view.id);
  expect((await f.run("alice-v1", "/studio/v1/runs", "k".repeat(254) + "B")).view.id).not.toBe(alice.view.id);
  expect((await f.run("bob", "/studio/v1/runs", key)).view.id).not.toBe(alice.view.id);
  const conflict = await f.call("POST", "/studio/v1/runs", "alice-v1", { ...BODY, input: "different" }, { "idempotency-key": key });
  expect(conflict.status).toBe(422);
  expect(await conflict.json()).toMatchObject({ error: { code: "idempotency_conflict" } });
}, 60_000);

it("rejects malformed and overlong original keys before any hashing can make them valid", async () => {
  const f = await fixture();
  for (const key of ["", "bad key", "bad\tkey", "café", "x".repeat(256)]) {
    const response = await f.call("POST", "/studio/v1/runs", "alice-v1", BODY, { "idempotency-key": key });
    expect(response.status, JSON.stringify(key)).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request" } });
  }
  const runs = await f.call("GET", "/studio/v1/runs", "alice-v1");
  expect(await runs.json()).toMatchObject({ runs: [] });
}, 60_000);

it.each([true, false])("does not accept a caller's reserved key or marker through the public front (policy: %s)", async withPolicy => {
  const f = await fixture(withPolicy);
  const key = `p.v1.${"a".repeat(64)}.${"b".repeat(64)}`;
  for (const marker of [undefined, "1"]) {
    const response = await f.call("POST", "/studio/v1/threads", "alice-v1", {}, { "idempotency-key": key,
      ...(marker === undefined ? {} : { "x-omega-serve-scoped-key": marker }) });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request" } });
  }
  const threads = await f.call("GET", "/studio/v1/threads", "alice-v1");
  expect(await threads.json()).toMatchObject({ total: 0, threads: [] });
}, 60_000);

it("also scopes keyed thread creation at the common Studio forwarding boundary", async () => {
  const f = await fixture();
  const create = async (credential: string) => {
    const response = await f.call("POST", "/studio/v1/threads", credential, { name: "shared" }, { "idempotency-key": "thread-key" });
    expect(response.status).toBe(201);
    return (await response.json()).id as string;
  };
  const alice = await create("alice-v1"), bob = await create("bob");
  expect.soft(bob).not.toBe(alice);
  expect(await create("alice-v2")).toBe(alice);
}, 60_000);

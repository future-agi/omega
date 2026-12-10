// Loopback only: generated signing key, fixture worker, real scheduler, Studio receipts and SQLite firing history.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson } from "@omega/core";
import { StudioCronStore, StudioDevStore } from "@omega/studio";
import { parseStudioRunRequest } from "@omega/studio-protocol";
import { afterEach, expect, it } from "vitest";
import { startAgentServer, type AgentServerOptions } from "./agent-server.js";
import type { ServeAuthRequest } from "./auth/actions.js";
import { mintServeToken } from "./token.js";

const keys = generateKeyPairSync("ed25519");
const crons = "/studio/v1/crons", runs = "/studio/v1/runs";
const runBody = { entry: "greet", input: "CW-7 private input" };
const cronBody = { schedule: "* * * * *", ...runBody };
const initial = Date.parse("2026-11-12T10:00:30Z");
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

type Op = "createCron" | "createThreadCron" | "listCrons" | "deleteCron" | "createRun" | "createThreadRun";
function credential(op: Op, sub: string, body?: typeof runBody, claims: { thread?: string; cron?: string; ten?: string; bh?: string } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ v: 1, aud: "dep", rev: 7, ten: "tenant", sub, op, entry: body?.entry ?? null,
    thread: null, ...(op.endsWith("Run") ? {} : { cron: null }), iat: now, exp: now + 30, jti: randomBytes(16).toString("base64url"),
    bh: createHash("sha256").update(body === undefined ? "" : canonicalJson(body)).digest("base64url"), ...claims }));
  return `omega-dispatch.v1.${payload.toString("base64url")}.${sign(null, payload, keys.privateKey).toString("base64url")}`;
}

async function fixture(opts: { auth?: AgentServerOptions["auth"]; storePath?: string; tenant?: string; laterTenant?: string } = {}) {
  const root = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "dispatch-cron-"));
  cleanup.push(() => rm(dir, { force: true, recursive: true }));
  const clock = { now: initial }, token = mintServeToken();
  const auth = Object.hasOwn(opts, "auth") ? opts.auth : { "*": () => ({ allow: true } as const) };
  const env = { ...process.env, OMEGA_RUN_SOURCE: "serve", OMEGA_DEPLOY_NAME: "dep", OMEGA_DEPLOY_REVISION: "7",
    OMEGA_DEPLOY_TENANT: opts.tenant ?? "tenant", OMEGA_DISPATCH_PUBLIC_KEYS: keys.publicKey.export({ format: "jwk" }).x! };
  const starting = startAgentServer({ projectPath: fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url)),
    token, port: 0, storePath: opts.storePath ?? path.join(dir, "runs.sqlite"), crons: { clock: () => clock.now, tickMs: 25 },
    ...(auth ? { auth } : {}), env, managedRuntime: { expectedAdmissionGeneration: opts.storePath ? 1 : 0 } });
  if (opts.laterTenant !== undefined) env.OMEGA_DEPLOY_TENANT = opts.laterTenant;
  const server = await starting;
  cleanup.push(() => server.close());
  // node:http rather than fetch: the body-less operations must reject actual bytes even on GET.
  function call(method: string, route: string, bearer: string, body?: unknown, headers: Record<string, string> = {}) {
    const data = body === undefined ? undefined : JSON.stringify(body);
    return new Promise<{ status: number; body: any; text: string }>((resolve, reject) => {
      const req = request(server.url + route, { method, signal: AbortSignal.timeout(15_000), headers: { authorization: `Bearer ${bearer}`,
        ...(data === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(data)) }), ...headers } }, res => {
        const parts: Buffer[] = [];
        res.on("data", chunk => parts.push(chunk)); res.on("error", reject);
        res.on("end", () => { const text = Buffer.concat(parts).toString(); try { resolve({ status: res.statusCode!, body: JSON.parse(text), text }); } catch (e) { reject(e); } });
      });
      req.on("error", reject); req.end(data);
    });
  }
  async function replay(method: string, route: string, bearer: string, body?: unknown) {
    expect(await call(method, route, bearer, body)).toMatchObject({ status: 409, body: { error: { code: "dispatch_credential_used" } } });
  }
  async function create(sub: string, thread?: string) {
    const route = thread ? `/studio/v1/threads/${thread}/crons` : crons;
    const bearer = credential(thread ? "createThreadCron" : "createCron", sub, cronBody, thread ? { thread } : {});
    const res = await call("POST", route, bearer, cronBody);
    expect(res.status, res.text).toBe(201);
    await replay("POST", route, bearer, cronBody);
    return res.body.id as string;
  }
  return { server, clock, token, call, replay, create };
}

it("records each creator, lists only their cron metadata, restricts delete to the signed id and owner, and rejects all four replays", async () => {
  const f = await fixture();
  const thread = await f.call("POST", "/studio/v1/threads", f.token, {});
  expect(thread.status).toBe(201);
  const mine = await f.create("alice"), threaded = await f.create("alice", thread.body.id), other = await f.create("bob");
  for (const [id, actor] of [[mine, "alice"], [threaded, "alice"], [other, "bob"]]) {
    expect((await f.call("GET", `${crons}/${id}`, f.token)).body).toMatchObject({ id, createdBy: `dispatch:${actor}` });
  }
  const list = credential("listCrons", "alice");
  const page = await f.call("GET", crons, list);
  expect(page.status).toBe(200);
  expect(page.body.crons.map((row: { id: string }) => row.id).sort()).toEqual([mine, threaded].sort());
  expect(page.text).not.toContain(other);
  expect(page.text).not.toContain(runBody.input);
  for (const row of page.body.crons) {
    expect(row).toEqual({ id: expect.any(String), schedule: cronBody.schedule, nextRunAt: expect.any(String), lastRunAt: null, status: "active" });
  }
  await f.replay("GET", crons, list);
  const del = credential("deleteCron", "alice", undefined, { cron: mine });
  expect((await f.call("DELETE", `${crons}/${threaded}`, del)).status).toBe(403);
  expect((await f.call("DELETE", `${crons}/${mine}`, credential("deleteCron", "bob", undefined, { cron: mine }))).status).toBe(403);
  expect((await f.call("DELETE", `${crons}/${mine}`, del)).body).toEqual({ id: mine, deleted: true });
  await f.replay("DELETE", `${crons}/${mine}`, del);
}, 60_000);

it.each(["listCrons", "deleteCron"] as const)("%s rejects a body and requires the hash of zero bytes", async op => {
  const f = await fixture();
  const created = await f.call("POST", crons, f.token, cronBody);
  expect(created.status).toBe(201);
  const target = op === "listCrons" ? crons : `${crons}/${created.body.id}`, method = op === "listCrons" ? "GET" : "DELETE";
  const claims = op === "listCrons" ? {} : { cron: created.body.id as string };
  const objectHash = createHash("sha256").update("{}").digest("base64url");
  for (const bh of [objectHash, createHash("sha256").digest("base64url")]) {
    expect((await f.call(method, target, credential(op, "alice", undefined, { ...claims, bh }), {})).status).toBe(400);
  }
  expect(await f.call(method, target, credential(op, "alice", undefined, { ...claims, bh: objectHash })))
    .toMatchObject({ status: 403, body: { error: { code: "dispatch_credential_scope" } } });
  expect((await f.call("GET", `${crons}/${created.body.id}`, f.token)).status).toBe(200);
}, 30_000);

it("keeps the recorded tenant across restart: the same sub in a different tenant does not own the cron", async () => {
  const f = await fixture(), id = await f.create("alice");
  await f.server.close();
  const other = await fixture({ storePath: f.server.storePath, tenant: "another" });
  const page = await other.call("GET", crons, credential("listCrons", "alice", undefined, { ten: "another" }));
  expect(page).toMatchObject({ status: 200, body: { crons: [] } });
  const denied = await other.call("DELETE", `${crons}/${id}`, credential("deleteCron", "alice", undefined, { ten: "another", cron: id }));
  expect(denied.status).toBe(403);
  expect((await other.call("GET", `${crons}/${id}`, other.token)).body.createdBy).toBe("dispatch:alice");
}, 60_000);

it.each(["absent", "unmatched"])('requires an applicable creator decision on create and firing (policy %s)', async policy => {
  const first = await fixture(), id = await first.create("alice");
  await first.server.close();
  const f = await fixture({ storePath: first.server.storePath, auth: policy === "absent" ? undefined : { "threads:read": () => ({ allow: true }) } });
  const denied = await f.call("POST", crons, credential("createCron", "alice", cronBody), cronBody);
  expect.soft(denied).toMatchObject({ status: 403, body: { error: { code: "dispatch_credential_scope" } } });
  const db = await StudioDevStore.open({ location: f.server.storePath });
  cleanup.push(async () => db.close());
  const store = new StudioCronStore(db.sqlite);
  expect.soft(store.list().map(row => row.id)).toEqual([id]);
  f.clock.now += 60_000;
  await expect.poll(() => store.firings(id)[0]?.state, { timeout: 15_000 }).toBe("skipped");
  expect(store.firings(id)[0]).toMatchObject({ runId: null, reason: expect.any(String) });
  expect((await f.call("GET", runs, f.token)).body.runs).toHaveLength(0);
}, 60_000);

it.each(["absent", "unmatched"])("refuses a thread schedule, its threaded firing and a manual run without a creator decision (policy %s)", async policy => {
  const first = await fixture();
  const thread = await first.call("POST", "/studio/v1/threads", first.token, {});
  expect(thread.status).toBe(201);
  const threadId = thread.body.id as string, id = await first.create("alice", threadId);
  await first.server.close();
  const f = await fixture({ storePath: first.server.storePath, auth: policy === "absent" ? undefined : { "threads:read": () => ({ allow: true }) } });
  expect(await f.call("POST", `/studio/v1/threads/${threadId}/crons`, credential("createThreadCron", "alice", cronBody, { thread: threadId }), cronBody))
    .toMatchObject({ status: 403, body: { error: { code: "dispatch_credential_scope" } } });
  expect((await f.call("POST", `${crons}/${id}/run`, f.token, {})).status).toBeGreaterThanOrEqual(400);
  const db = await StudioDevStore.open({ location: f.server.storePath });
  cleanup.push(async () => db.close());
  const store = new StudioCronStore(db.sqlite);
  f.clock.now += 60_000;
  await expect.poll(() => store.firings(id)[0]?.state, { timeout: 15_000 }).toBe("skipped");
  expect((await f.call("GET", runs, f.token)).body.runs).toHaveLength(0);
}, 60_000);

it("authorizes a thread schedule against persisted, server-stamped ownership", async () => {
  const f = await fixture({ auth: {
    "threads:create": () => ({ allow: true, metadata: { owner: "dispatch:alice" } }),
    "threads:create_run": ({ principal, resourceContext: ctx }) => ctx?.kind === "thread" && ctx.state === "found" &&
      principal.kind === "dispatch" && ctx.metadata.owner === principal.id
      ? { allow: true } : { allow: false, status: 403, reason: "Not the thread owner." }
  } });
  const thread = await f.call("POST", "/studio/v1/threads", f.token, {});
  expect(thread).toMatchObject({ status: 201, body: { metadata: { owner: "dispatch:alice" } } });
  const threadId = thread.body.id as string, route = `/studio/v1/threads/${threadId}/crons`;
  expect((await f.call("POST", route, credential("createThreadCron", "bob", cronBody, { thread: threadId }), cronBody)).status).toBe(403);
  await f.create("alice", threadId);
}, 30_000);

it("persists the tenant verified at initialization, independent of later worker environment snapshots", async () => {
  const f = await fixture({ laterTenant: "changed" }), id = await f.create("alice");
  const db = await StudioDevStore.open({ location: f.server.storePath });
  cleanup.push(async () => db.close());
  expect(new StudioCronStore(db.sqlite).get(id)?.dispatchTenant).toBe("tenant");
}, 30_000);

it.each([false, true])("fires through current run authorization and owner-scoped idempotency, then skips the revoked creator (threaded=%s)", async threaded => {
  const seen: ServeAuthRequest[] = []; let revoked = false;
  const f = await fixture({ auth: { "*": req => {
    seen.push(req);
    return revoked && req.principal.kind === "dispatch" && req.principal.id === "dispatch:alice"
      ? { allow: false, status: 403, reason: "Creator access revoked." } : { allow: true };
  } } });
  const thread = threaded ? (await f.call("POST", "/studio/v1/threads", f.token, {})).body.id as string : undefined;
  const id = await f.create("alice", thread), runRoute = threaded ? `/studio/v1/threads/${thread}/runs` : runs;
  const op = threaded ? "createThreadRun" : "createRun", action = threaded ? "create_run" : "create";
  const db = await StudioDevStore.open({ location: f.server.storePath });
  cleanup.push(async () => db.close());
  const store = new StudioCronStore(db.sqlite);
  // A pre-upgrade scheduler reads request_json directly and has only deployment authority.
  const legacyRequest = JSON.parse(String(db.sqlite.prepare("SELECT request_json FROM studio_crons WHERE id=?").get(id)!.request_json));
  expect(() => parseStudioRunRequest(legacyRequest)).toThrow();
  const asOwner = expect.objectContaining({ principal: { kind: "dispatch", id: "dispatch:alice" }, action, pathname: runRoute });
  seen.length = 0; f.clock.now += 60_000;
  await expect.poll(() => store.firings(id)[0]?.state, { timeout: 15_000 }).toBe("started");
  const first = store.firings(id)[0]!;
  expect(seen).toContainEqual(asOwner);
  // Do not race a still-running thread when starting the distinct token-scoped request below.
  await expect.poll(async () => (await f.call("GET", `${runs}/${first.runId}`, f.token)).body.status, { timeout: 15_000 }).toBe("succeeded");
  expect((await f.call("GET", "/studio/v1/receipts", f.token)).body.receipts).toContainEqual(expect.objectContaining({
    actor: "dispatch:alice", action: "run.start", runId: first.runId }));
  const headers = { prefer: "respond-async", "idempotency-key": `omega-cron.${id}.${first.scheduledAt}` };
  const replay = await f.call("POST", runRoute, credential(op, "alice", runBody, thread ? { thread } : {}), runBody, headers);
  expect(replay).toMatchObject({ status: 202, body: { id: first.runId } });
  const unscoped = await f.call("POST", runRoute, f.token, runBody, headers);
  expect(unscoped.status).toBe(202);
  expect(unscoped.body.id).not.toBe(first.runId);
  seen.length = 0; revoked = true; f.clock.now += 60_000;
  await expect.poll(() => store.firings(id)[1]?.state, { timeout: 15_000 }).toBe("skipped");
  expect(seen).toContainEqual(asOwner);
  expect(store.firings(id)[1]).toMatchObject({ runId: null, reason: expect.stringMatching(/forbidden|denied|revoked|403|unauthor/i) });
  expect((await f.call("GET", runs, f.token)).body.runs).toHaveLength(2);
}, 60_000);

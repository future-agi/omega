// DI-7 (deployment-wide interrupt inbox scope) and the inbox P3s. Loopback only: generated Ed25519 keys, a native wait
// workflow, the real front, Studio, receipts and one SQLite store.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson } from "@omega/core";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const keys = generateKeyPairSync("ed25519");
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const LIST = "/studio/v1/interrupts", runBody = { entry: "ask", input: "DI7 private input" };
const resolvePath = (id: string) => `${LIST}/${id}/resolve`;
const SCOPE = { scope: "deployment", deployment: "dep" };
const DENIED = JSON.stringify({ error: { code: "dispatch_credential_scope" } });
const decision = { decision: "answer", answer: { plan: "pro" } }, raw = JSON.stringify(decision);
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const hash = (body?: unknown) => createHash("sha256").update(body === undefined ? "" : canonicalJson(body)).digest("base64url");

function credential(op: string, sub: string, body?: unknown, patch: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ v: 1, ten: "tenant", aud: "dep", rev: 7, op, entry: op.startsWith("create") ? "ask" : null, thread: null, sub,
    iat: now, exp: now + 30, jti: randomBytes(16).toString("base64url"), bh: hash(body), ...patch }));
  return `omega-dispatch.v1.${payload.toString("base64url")}.${sign(null, payload, keys.privateKey).toString("base64url")}`;
}
const jtiOf = (bearer: string) => JSON.parse(Buffer.from(bearer.split(".")[2]!, "base64url").toString()).jti as string;

async function project(entrySource?: string) {
  const root = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "dispatch-di7-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "entries", "ask.ts"), entrySource ?? `
    import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, waitStep } from "@omega/core";
    const answerSchema = { type: "object", properties: { plan: { type: "string", enum: ["basic", "pro"] } }, required: ["plan"], additionalProperties: false };
    export const workflow = defineWorkflow({ id: "ask", name: "Ask", steps: [inputStep("input"),
      waitStep("plan", { resumeKey: "plan", reason: "DI7 secret prompt", config: { answerSchema } }), outputStep("final")] });
    export const app = createOmega({ trace: new InMemoryTraceSink() });
  `);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [{ id: "ask", kind: "workflow", module: "./entries/ask.ts", export: "workflow" }] }));
  return dir;
}

async function fixture(dir: string, tenant = "tenant", storePath?: string) {
  const token = mintServeToken();
  const server = await startAgentServer({ projectPath: dir, port: 0, token, storePath: storePath ?? path.join(dir, "runs.sqlite"),
    managedRuntime: { expectedAdmissionGeneration: storePath ? 1 : 0 },
    env: { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOY_NAME: "dep", OMEGA_DEPLOY_REVISION: "7", OMEGA_DEPLOY_TENANT: tenant,
      OMEGA_DISPATCH_PUBLIC_KEYS: keys.publicKey.export({ format: "jwk" }).x! } });
  cleanup.push(() => server.close());
  const call = async (method: string, route: string, bearer: string, body?: string, extra: Record<string, string> = {}) => {
    const r = await fetch(server.url + route, { method, signal: AbortSignal.timeout(20_000),
      headers: { authorization: `Bearer ${bearer}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra }, ...(body === undefined ? {} : { body }) });
    const text = await r.text();
    let json: any;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    return { status: r.status, text, body: json };
  };
  const sql = async <T>(use: (db: StudioDevStore["sqlite"]) => T) => {
    const store = await StudioDevStore.open({ location: server.storePath });
    try { return use(store.sqlite); } finally { store.close(); }
  };
  const consumed = (bearer: string) => sql(db => db.prepare("SELECT 1 FROM serve_dispatch_jti WHERE jti=?").get(jtiOf(bearer)) !== undefined);
  const start = async (bearer: string, route = "/studio/v1/runs", sent: unknown = runBody) => {
    const r = await call("POST", route, bearer, JSON.stringify(sent));
    expect(r.status, r.text).toBe(200);
    return r.body.id as string;
  };
  const pendingOf = async (runId: string) => {
    for (let i = 0; i < 100; i += 1) {
      const found = (await call("GET", `${LIST}?runId=${runId}`, token)).body.interrupts.find((item: any) => item.status === "pending");
      if (found) return found.id as string;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`no pending interrupt for ${runId}`);
  };
  return { server, token, call, sql, consumed, start, pendingOf };
}

it("DI-7: a deployment-scoped list names every interrupt of the deployment, as metadata only, once per credential", async () => {
  const dir = await project(), f = await fixture(dir);
  const runs = [await f.start(credential("createRun", "alice", runBody)), await f.start(credential("createRun", "bob", runBody)),
    await f.start(f.token), await f.start(credential("createRun", "alice", runBody))];
  const ids = []; for (const run of runs) ids.push(await f.pendingOf(run));

  const bearer = credential("listInterrupts", "manager", undefined, SCOPE), list = await f.call("GET", LIST, bearer);
  expect(list.status, list.text).toBe(200);
  expect(list.body.interrupts.map((item: any) => item.id).sort()).toEqual([...ids].sort());
  expect(list.body).toMatchObject({ pending: 4, lastEventId: null });
  for (const item of list.body.interrupts) {
    expect(Object.keys(item).sort()).toEqual(["createdAt", "id", "kind", "nodeId", "runId"]);
    expect([typeof item.nodeId, typeof item.kind]).toEqual(["string", "string"]);
  }
  for (const secret of ["DI7 private input", "DI7 secret prompt", "answerSchema", "\"pro\""]) expect(list.text).not.toContain(secret);
  expect((await f.call("GET", LIST, bearer)).status).toBe(409);
  // Without the scope the v1 rule is unchanged: the manager started nothing and owns nothing.
  expect((await f.call("GET", LIST, credential("listInterrupts", "manager"))).body).toMatchObject({ interrupts: [], pending: 0 });

  // A run with no deployment record, or another deployment's, is not in scope.
  await f.sql(db => { db.prepare("DELETE FROM serve_run_deployments WHERE run_id=?").run(runs[0]); db.prepare("UPDATE serve_run_deployments SET deployment='other' WHERE run_id=?").run(runs[1]); });
  const after = await f.call("GET", LIST, credential("listInterrupts", "manager", undefined, SCOPE));
  expect(after.body.interrupts.map((item: any) => item.id).sort()).toEqual([ids[2], ids[3]].sort());
}, 120_000);

it("DI-7: scope claims are exact, and no other operation takes one", async () => {
  const dir = await project(), f = await fixture(dir);
  const runId = await f.start(f.token), id = await f.pendingOf(runId);
  const cases: Array<[string, string, string, string | undefined, number]> = [
    ["GET", LIST, credential("listInterrupts", "m", undefined, { scope: "deployment" }), undefined, 401],
    ["GET", LIST, credential("listInterrupts", "m", undefined, { deployment: "dep" }), undefined, 401],
    ["GET", LIST, credential("listInterrupts", "m", undefined, { scope: "tenant", deployment: "dep" }), undefined, 401],
    ["GET", LIST, credential("listInterrupts", "m", undefined, { scope: "deployment", deployment: "" }), undefined, 401],
    ["GET", LIST, credential("listInterrupts", "m", undefined, { ...SCOPE, deployment: "other" }), undefined, 403],
    ["POST", resolvePath(id), credential("resolveInterrupt", "m", decision, { interrupt: id, scope: "deployment" }), raw, 401],
    ["POST", resolvePath(id), credential("resolveInterrupt", "m", decision, { interrupt: id, ...SCOPE, deployment: "other" }), raw, 403],
    ["POST", "/studio/v1/runs", credential("createRun", "m", runBody, SCOPE), JSON.stringify(runBody), 401],
    ["POST", "/studio/v1/runs/stream", credential("createRunStream", "m", runBody, SCOPE), JSON.stringify(runBody), 401],
    ["GET", "/studio/v1/crons", credential("listCrons", "m", undefined, { cron: null, ...SCOPE }), undefined, 401]
  ];
  for (const [method, route, bearer, body, status] of cases) {
    expect((await f.call(method, route, bearer, body)).status, `${method} ${route}`).toBe(status);
    expect(await f.consumed(bearer)).toBe(false);
  }
  expect((await f.call("GET", `${LIST}/${id}`, f.token)).body.status).toBe("pending");
}, 120_000);

it("DI-7: a deployment-scoped resolve is one-use, denies out-of-scope ids uniformly, and is receipted on the run", async () => {
  const dir = await project(), f = await fixture(dir);
  const [mine, foreign, legacy] = [await f.start(credential("createRun", "alice", runBody)), await f.start(f.token), await f.start(f.token)];
  const [a, b, c] = [await f.pendingOf(mine), await f.pendingOf(foreign), await f.pendingOf(legacy)];
  await f.sql(db => { db.prepare("UPDATE serve_run_deployments SET deployment='other' WHERE run_id=?").run(foreign); db.prepare("DELETE FROM serve_run_deployments WHERE run_id=?").run(legacy); });
  const answers = [];
  for (const id of [b, c, "intr-unknown"]) {
    const bearer = credential("resolveInterrupt", "manager", decision, { interrupt: id, ...SCOPE });
    const r = await f.call("POST", resolvePath(id), bearer, raw);
    expect(await f.consumed(bearer)).toBe(false);
    answers.push([r.status, r.text]);
  }
  expect(answers).toEqual(Array(3).fill([403, DENIED]));

  const bearer = credential("resolveInterrupt", "manager", decision, { interrupt: a, ...SCOPE });
  const done = await f.call("POST", resolvePath(a), bearer, raw);
  expect(done.status, done.text).toBe(200);
  expect(done.body.interrupt).toMatchObject({ id: a, status: "resolved" });
  expect((await f.call("POST", resolvePath(a), bearer, raw)).status).toBe(409);
  // The run's own history shows the management resolve: its receipt names the run, the dispatch subject, the scope and the body hash.
  const receipts = (await f.call("GET", `/studio/v1/receipts?runId=${mine}`, f.token)).body.receipts;
  const resolved = receipts.find((item: any) => item.action === "interrupt.resolve");
  expect(resolved).toMatchObject({ actor: "dispatch:manager", runId: mine, interruptId: a,
    detail: expect.objectContaining({ scope: "deployment", bodyHash: hash(decision) }) });
  expect(JSON.stringify(resolved)).not.toContain("\"pro\"");
  expect((await f.call("GET", `${LIST}/${b}`, f.token)).body.status).toBe("pending");
  // A subject's own (unscoped) resolve records no scope.
  const own = await f.start(credential("createRun", "alice", runBody)), o = await f.pendingOf(own);
  expect((await f.call("POST", resolvePath(o), credential("resolveInterrupt", "alice", decision, { interrupt: o }), raw)).status).toBe(200);
  const ownReceipt = (await f.call("GET", `/studio/v1/receipts?interruptId=${o}`, f.token)).body.receipts[0];
  expect(ownReceipt).toMatchObject({ actor: "dispatch:alice", detail: expect.objectContaining({ bodyHash: hash(decision) }) });
  expect(Object.hasOwn(ownReceipt.detail, "scope")).toBe(false);
  // The case the scope exists for: a token-started run's interrupt, which no dispatch subject owns.
  const tokenRun = await f.start(f.token), t = await f.pendingOf(tokenRun);
  expect((await f.call("POST", resolvePath(t), credential("resolveInterrupt", "alice", decision, { interrupt: t }), raw)).status).toBe(403);
  const managed = await f.call("POST", resolvePath(t), credential("resolveInterrupt", "manager", decision, { interrupt: t, ...SCOPE }), raw);
  expect(managed.status, managed.text).toBe(200);
  expect((await f.call("GET", `/studio/v1/receipts?runId=${tokenRun}`, f.token)).body.receipts).toEqual(
    expect.arrayContaining([expect.objectContaining({ actor: "dispatch:manager", action: "interrupt.resolve", detail: expect.objectContaining({ scope: "deployment" }) })]));
}, 120_000);

it("DI-7: another tenant on the same store and deployment name sees none of the deployment's interrupts", async () => {
  const dir = await project(), first = await fixture(dir);
  const run = await first.start(first.token), id = await first.pendingOf(run);
  await first.server.close();
  const other = await fixture(dir, "other", first.server.storePath);
  const list = await other.call("GET", LIST, credential("listInterrupts", "manager", undefined, { ten: "other", ...SCOPE }));
  expect(list.body).toMatchObject({ interrupts: [], pending: 0, lastEventId: null });
  const bearer = credential("resolveInterrupt", "manager", decision, { ten: "other", interrupt: id, ...SCOPE });
  expect(await other.call("POST", resolvePath(id), bearer, raw).then(r => [r.status, r.text])).toEqual([403, DENIED]);
  expect(await other.consumed(bearer)).toBe(false);
  // The conflicting tenant leaves the deployment name in no tenant's scope: its own later runs are attributed to neither.
  const later = await other.start(other.token);
  await other.pendingOf(later);
  expect(await other.sql(db => ({ ...db.prepare("SELECT tenant FROM serve_run_deployments WHERE run_id=?").get(later) }))).toEqual({ tenant: "" });
  expect((await other.call("GET", LIST, credential("listInterrupts", "manager", undefined, { ten: "other", ...SCOPE }))).body.interrupts).toEqual([]);
}, 120_000);

it("P3-1/P3-2: every owned interrupt is reachable, including runs started in a thread", async () => {
  const dir = await project(), f = await fixture(dir);
  const thread = (await f.call("POST", "/studio/v1/threads", f.token, "{}")).body.id as string;
  const threaded = await f.start(credential("createThreadRun", "alice", runBody, { thread }), `/studio/v1/threads/${thread}/runs`);
  const owned = [threaded];
  for (let i = 0; i < 6; i += 1) {
    await f.start(f.token);
    owned.push(await f.start(credential("createRun", "alice", runBody)));
  }
  const ids = []; for (const run of owned) ids.push(await f.pendingOf(run));
  const listed = (await f.call("GET", LIST, credential("listInterrupts", "alice"))).body;
  expect(listed.interrupts.map((item: any) => item.id).sort()).toEqual([...ids].sort());
  expect(listed.pending).toBe(owned.length);
  const r = await f.call("POST", resolvePath(ids[0]!), credential("resolveInterrupt", "alice", decision, { interrupt: ids[0] }), raw);
  expect(r.status, r.text).toBe(200);
}, 180_000);

const SECRETS = ["DI7 private input", "DI7 secret prompt", "answerSchema", "\"pro\"", "\"enterprise\"", "\"input\"", "\"reason\"", "\"run\""];
const METADATA = ["createdAt", "id", "kind", "nodeId", "runId", "status"];

it("DI-7: a deployment-scoped resolve and its replay answer the list's metadata only; owner and token answers are unchanged", async () => {
  const dir = await project(), f = await fixture(dir);
  const scoped = (id: string) => credential("resolveInterrupt", "manager", decision, { interrupt: id, ...SCOPE });
  const projected = (r: { status: number; text: string; body: any }, id: string, runId: string) => {
    expect(r.status, r.text).toBe(200);
    expect(Object.keys(r.body).sort()).toEqual(["interrupt", "receipt"]);
    expect(Object.keys(r.body.interrupt).sort()).toEqual(METADATA);
    expect(r.body.interrupt).toMatchObject({ id, runId, status: "resolved" });
    expect(Object.keys(r.body.receipt)).toEqual(["id"]);
    for (const secret of SECRETS) expect(r.text).not.toContain(secret);
  };
  const plainRun = await f.start(f.token), p = await f.pendingOf(plainRun);
  projected(await f.call("POST", resolvePath(p), scoped(p), raw), p, plainRun);

  const tokenRun = await f.start(f.token), t = await f.pendingOf(tokenRun);
  const key = { "idempotency-key": "di7-scoped-resolve" };
  const done = await f.call("POST", resolvePath(t), scoped(t), raw, key);
  projected(done, t, tokenRun);
  // A replay with a fresh credential and the same key decides nothing again and answers the same projection.
  const replay = await f.call("POST", resolvePath(t), scoped(t), raw, key);
  expect(replay.status, replay.text).toBe(200);
  expect(replay.body).toEqual(done.body);
  for (const secret of SECRETS) expect(replay.text).not.toContain(secret);
  // The stored answer is the projection too.
  const stored = await f.sql(db => JSON.stringify(db.prepare("SELECT body_json FROM studio_write_keys").all()));
  for (const secret of ["DI7 private input", "DI7 secret prompt", "answerSchema"]) expect(stored).not.toContain(secret);

  // An owner's own resolve and a token resolve still answer Studio's full body.
  const own = await f.start(credential("createRun", "alice", runBody)), o = await f.pendingOf(own);
  const owner = await f.call("POST", resolvePath(o), credential("resolveInterrupt", "alice", decision, { interrupt: o }), raw);
  expect(owner.status, owner.text).toBe(200);
  expect(owner.body.run).toMatchObject({ id: own });
  expect(owner.body.interrupt).toMatchObject({ id: o, input: expect.anything(), reason: "DI7 secret prompt" });
  const other = await f.start(f.token), x = await f.pendingOf(other);
  const token = await f.call("POST", resolvePath(x), f.token, raw);
  expect(token.status, token.text).toBe(200);
  expect(token.body.run).toMatchObject({ id: other });
  expect(token.body.interrupt).toMatchObject({ id: x, reason: "DI7 secret prompt" });
}, 120_000);

it("DI-7: a deployment-scoped resolve's error answers carry a fixed code and message only", async () => {
  const dir = await project(), f = await fixture(dir);
  const run = await f.start(f.token), id = await f.pendingOf(run);
  const scoped = (body: unknown) => credential("resolveInterrupt", "manager", body, { interrupt: id, ...SCOPE });
  // 422: the answer does not fit the wait's schema; Studio's own answer names the schema path.
  const wrong = { decision: "answer", answer: { plan: "enterprise" } };
  const mismatch = await f.call("POST", resolvePath(id), scoped(wrong), JSON.stringify(wrong));
  expect(mismatch.status).toBe(422);
  expect(mismatch.body).toEqual({ error: { code: "invalid_answer", message: "The answer does not fit this interrupt's schema." } });
  for (const secret of SECRETS) expect(mismatch.text).not.toContain(secret);
  // 422: a decision this kind does not take.
  const reject = { decision: "reject" };
  const refused = await f.call("POST", resolvePath(id), scoped(reject), JSON.stringify(reject));
  expect(refused.status).toBe(422);
  expect(refused.body).toEqual({ error: { code: "invalid_decision", message: "The decision does not fit this interrupt." } });
  // 409: already decided, by whom and when stays out of the answer.
  expect((await f.call("POST", resolvePath(id), scoped(decision), raw)).status).toBe(200);
  const again = { decision: "answer", answer: { plan: "basic" } };
  const decided = await f.call("POST", resolvePath(id), scoped(again), JSON.stringify(again));
  expect(decided.status).toBe(409);
  expect(decided.body).toEqual({ error: { code: "interrupt_already_resolved", message: "This interrupt is already decided." } });
  expect(decided.text).not.toContain("dispatch:manager");
}, 120_000);

it("P3-1: one inbox list answers at most 200 interrupts, oldest first, and pending counts all of them", async () => {
  const dir = await project(), f = await fixture(dir);
  const runs: string[] = [];
  for (let i = 0; i < 201; i += 1) runs.push(await f.start(f.token));
  const all = (await f.call("GET", `${LIST}?status=pending`, f.token)).body.interrupts;
  expect(all).toHaveLength(201);
  const list = await f.call("GET", LIST, credential("listInterrupts", "manager", undefined, SCOPE));
  expect(list.status, list.text).toBe(200);
  expect(list.body.pending).toBe(201);
  expect(list.body.interrupts.map((item: any) => item.id)).toEqual(all.slice(0, 200).map((item: any) => item.id));
}, 300_000);

it("DI-7: a deployment-scoped replay of a full answer stored by its subject's own resolve answers metadata only", async () => {
  const dir = await project(), f = await fixture(dir);
  const run = await f.start(credential("createRun", "alice", runBody)), id = await f.pendingOf(run);
  const key = { "idempotency-key": "di7-own-then-scoped" };
  const own = await f.call("POST", resolvePath(id), credential("resolveInterrupt", "alice", decision, { interrupt: id }), raw, key);
  expect(own.status, own.text).toBe(200);
  expect(own.body.run).toMatchObject({ id: run });
  // The same subject, key and body under a scoped credential: Studio replays the stored full answer, and the front projects it.
  const replay = await f.call("POST", resolvePath(id), credential("resolveInterrupt", "alice", decision, { interrupt: id, ...SCOPE }), raw, key);
  expect(replay.status, replay.text).toBe(200);
  expect(Object.keys(replay.body).sort()).toEqual(["interrupt", "receipt"]);
  expect(Object.keys(replay.body.interrupt).sort()).toEqual(METADATA);
  expect(replay.body).toMatchObject({ interrupt: { id, runId: run, status: "resolved" }, receipt: { id: own.body.receipt.id } });
  for (const secret of SECRETS) expect(replay.text).not.toContain(secret);
}, 120_000);

it("DI-7: a deployment-scoped resolve that carries an update answers metadata only, and the run that carries on stays in the deployment's scope", async () => {
  const dir = await project(`
    import { createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, waitStep, workflowEdge } from "@omega/core";
    const answerSchema = { type: "string" };
    export const workflow = defineWorkflow({ id: "ask", name: "Ask", steps: [inputStep("input"), decisionStep("draft"),
      waitStep("plan", { resumeKey: "plan", reason: "DI7 secret prompt", config: { answerSchema } }),
      waitStep("confirm", { resumeKey: "confirm", config: { answerSchema } }), outputStep("final")],
      edges: [workflowEdge("input", "draft"), workflowEdge("draft", "plan"), workflowEdge("plan", "confirm"), workflowEdge("confirm", "final")] });
    export const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
  `);
  const f = await fixture(dir);
  const threadId = (await f.call("POST", "/studio/v1/threads", f.token, "{}")).body.id as string;
  const body = { entry: "ask", input: { question: "DI7 private input" } };
  const waiting = await f.start(credential("createThreadRun", "alice", body, { entry: "ask", thread: threadId }), `/studio/v1/threads/${threadId}/runs`, body), plan = await f.pendingOf(waiting);
  const update = { decision: "answer", answer: "pro", update: { note: "DI7 carried secret" } };
  const resolved = await f.call("POST", resolvePath(plan), credential("resolveInterrupt", "bob", update, { interrupt: plan, ...SCOPE }), JSON.stringify(update));
  expect(resolved.status, resolved.text).toBe(200);
  // Only the metadata projection: no run view (which would name the carry-on run), no input, no update content.
  expect(Object.keys(resolved.body).sort()).toEqual(["interrupt", "receipt"]);
  expect(Object.keys(resolved.body.interrupt).sort()).toEqual(["createdAt", "id", "kind", "nodeId", "runId", "status"]);
  expect(Object.keys(resolved.body.receipt)).toEqual(["id"]);
  for (const secret of ["DI7 secret prompt", "DI7 private input", "DI7 carried secret"]) expect(resolved.text).not.toContain(secret);
  // The run that carried on waits at `confirm`; the deployment-scoped list still reaches it (a metadata row), the subject who resolved it (and so carries it on) lists it unscoped too.
  const confirm = (await f.call("GET", `${LIST}?status=pending`, f.token)).body.interrupts.find((item: any) => item.runId !== waiting && item.status === "pending");
  expect(confirm).toBeDefined();
  const scoped = await f.call("GET", LIST, credential("listInterrupts", "carol", undefined, SCOPE));
  expect(scoped.body.interrupts.map((item: any) => item.id)).toEqual([confirm.id]);
  expect((await f.call("GET", LIST, credential("listInterrupts", "bob"))).body.interrupts.map((item: any) => item.id)).toEqual([confirm.id]);
}, 120_000);

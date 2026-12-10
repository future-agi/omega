// Loopback only: generated Ed25519 keys, a native wait workflow, the real front, Studio, receipts and one SQLite store.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson } from "@omega/core";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import type { IncomingMessage } from "node:http";
import { startAgentServer } from "./agent-server.js";
import { configureDispatch } from "./dispatch-credential.js";
import { principalIdempotencyKey } from "./dispatch-principal-key.js";
import { mintServeToken } from "./token.js";

const keys = generateKeyPairSync("ed25519");
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const LIST = "/studio/v1/interrupts", runBody = { entry: "ask", input: "DI private input" };
const resolvePath = (id: string) => `${LIST}/${id}/resolve`;
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const hash = (body?: unknown) => createHash("sha256").update(body === undefined ? "" : canonicalJson(body)).digest("base64url");

type Op = "createRun" | "createThreadRun" | "createRunStream" | "listInterrupts" | "resolveInterrupt";
function credential(op: Op, sub: string, body?: unknown, patch: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ v: 1, ten: "tenant", aud: "dep", rev: 7, op, entry: op === "createRun" ? "ask" : null, thread: null, sub,
    iat: now, exp: now + 30, jti: randomBytes(16).toString("base64url"), bh: hash(body), ...patch }));
  return `omega-dispatch.v1.${payload.toString("base64url")}.${sign(null, payload, keys.privateKey).toString("base64url")}`;
}
const jtiOf = (bearer: string) => JSON.parse(Buffer.from(bearer.split(".")[2]!, "base64url").toString()).jti as string;

async function project(entrySource?: string) {
  const root = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "dispatch-interrupts-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "entries", "ask.ts"), `
    import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, waitStep } from "@omega/core";
    const answerSchema = { type: "object", properties: { plan: { type: "string", enum: ["basic", "pro"] }, note: { type: "string" } },
      required: ["plan"], additionalProperties: false };
    export const workflow = defineWorkflow({ id: "ask", name: "Ask", steps: [inputStep("input"),
      waitStep("plan", { resumeKey: "plan", reason: "Which plan?", config: { answerSchema } }), outputStep("final")] });
    export const app = createOmega({ trace: new InMemoryTraceSink() });
  `);
  if (entrySource !== undefined) await writeFile(path.join(dir, "entries", "ask.ts"), entrySource);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [{ id: "ask", kind: "workflow", module: "./entries/ask.ts", export: "workflow" }] }));
  return dir;
}

async function fixture(dir: string, tenant = "tenant", storePath?: string, allowOrigins?: string[]) {
  const token = mintServeToken();
  const server = await startAgentServer({ projectPath: dir, port: 0, token, storePath: storePath ?? path.join(dir, "runs.sqlite"),
    ...(allowOrigins === undefined ? {} : { allowOrigins }),
    managedRuntime: { expectedAdmissionGeneration: storePath ? 1 : 0 },
    env: { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOY_NAME: "dep", OMEGA_DEPLOY_REVISION: "7", OMEGA_DEPLOY_TENANT: tenant,
      OMEGA_DISPATCH_PUBLIC_KEYS: keys.publicKey.export({ format: "jwk" }).x! } });
  cleanup.push(() => server.close());
  const call = async (method: string, route: string, bearer: string, raw?: string, extra: Record<string, string> = {}) => {
    const r = await fetch(server.url + route, { method, signal: AbortSignal.timeout(20_000),
      headers: { authorization: `Bearer ${bearer}`, ...(raw === undefined ? {} : { "content-type": "application/json" }), ...extra }, ...(raw === undefined ? {} : { body: raw }) });
    const text = await r.text();
    let body: any;
    try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }
    return { status: r.status, text, body, headers: r.headers };
  };
  const consumed = async (bearer: string) => {
    const store = await StudioDevStore.open({ location: server.storePath });
    try { return store.sqlite.prepare("SELECT 1 FROM serve_dispatch_jti WHERE jti=?").get(jtiOf(bearer)) !== undefined; } finally { store.close(); }
  };
  const start = async (bearer: string) => {
    const r = await call("POST", "/studio/v1/runs", bearer, JSON.stringify(runBody));
    expect(r.status).toBe(200);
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
  return { server, token, call, consumed, start, pendingOf };
}

it("lists and resolves only the verified subject's own dispatch-started interrupts, with no existence oracle", async () => {
  const dir = await project(), f = await fixture(dir);
  const alice = await f.start(credential("createRun", "alice", runBody)), bob = await f.start(credential("createRun", "bob", runBody));
  const ui = (await f.call("POST", "/studio/v1/runs", f.token, JSON.stringify(runBody))).body.id as string;
  const [a, b, u] = [await f.pendingOf(alice), await f.pendingOf(bob), await f.pendingOf(ui)];
  expect((await f.call("GET", LIST, f.token)).body.pending).toBe(3);

  // DI-1: the filter precedes totals and cursors; one list credential is one poll.
  const list = credential("listInterrupts", "alice"), first = await f.call("GET", LIST, list);
  expect(first.status).toBe(200);
  expect(first.body.interrupts.map((item: any) => item.id)).toEqual([a]);
  expect(first.body.interrupts[0]).toMatchObject({ runId: alice, status: "pending", answerSchema: expect.objectContaining({ required: ["plan"] }) });
  expect(first.body).toMatchObject({ pending: 1, lastEventId: null });
  expect((await f.call("GET", LIST, list)).status).toBe(409);
  expect((await f.call("GET", LIST, credential("listInterrupts", "bob"))).body.interrupts.map((item: any) => item.id)).toEqual([b]);
  expect((await f.call("GET", LIST, credential("listInterrupts", "carol"))).body).toMatchObject({ interrupts: [], pending: 0, lastEventId: null });

  // DI-5: another subject's, a token-started run's and an unknown interrupt read the same, before consume.
  const decision = { decision: "answer", answer: { plan: "pro" } }, raw = JSON.stringify(decision);
  const answers = [];
  for (const id of [b, u, "intr-unknown"]) {
    const bearer = credential("resolveInterrupt", "alice", decision, { interrupt: id });
    const r = await f.call("POST", resolvePath(id), bearer, raw);
    expect(await f.consumed(bearer)).toBe(false);
    answers.push([r.status, r.text]);
  }
  expect(answers).toEqual(Array(3).fill([403, JSON.stringify({ error: { code: "dispatch_credential_scope" } })]));

  // DI-2: the interrupt claim names the path, and bh the exact decision.
  // A resolve credential without the claim is malformed (401), like any credential missing a required claim.
  for (const [bearer, status] of [[credential("resolveInterrupt", "alice", decision, { interrupt: b }), 403], [credential("resolveInterrupt", "alice", decision), 401],
    [credential("resolveInterrupt", "alice", { decision: "answer", answer: { plan: "basic" } }, { interrupt: a }), 403]] as const) {
    expect((await f.call("POST", resolvePath(a), bearer, raw)).status).toBe(status);
    expect(await f.consumed(bearer)).toBe(false);
  }

  // DI-3: batch and stream stay outside the set: refused before consume.
  const batch = credential("resolveInterrupt", "alice", decision, { interrupt: a });
  expect((await f.call("POST", `${LIST}/resolve`, batch, raw)).status).toBe(403);
  const stream = credential("listInterrupts", "alice");
  expect((await f.call("GET", `${LIST}/stream`, stream)).status).toBe(403);
  expect([await f.consumed(batch), await f.consumed(stream)]).toEqual([false, false]);
  expect((await f.call("POST", `${LIST}/resolve`, credential("resolveInterrupt", "alice", decision, { op: "resolveInterrupts", interrupt: a }), raw)).status).toBe(401);

  // DI-6: schema-invalid and oversized decisions are refused without echo, and the interrupt still waits.
  const invalid = { decision: "answer", answer: { plan: "DI-SECRET-PLAN" } };
  const bad = await f.call("POST", resolvePath(a), credential("resolveInterrupt", "alice", invalid, { interrupt: a }), JSON.stringify(invalid));
  expect(bad.status).toBe(422);
  expect(bad.text).not.toContain("DI-SECRET-PLAN");
  const huge = { decision: "answer", answer: { plan: "pro", note: "DI-SECRET-NOTE".padEnd(70_000, "x") } };
  const hugeBearer = credential("resolveInterrupt", "alice", huge, { interrupt: a });
  const big = await f.call("POST", resolvePath(a), hugeBearer, JSON.stringify(huge));
  expect(big.status).toBe(413);
  expect(big.text).not.toContain("DI-SECRET-NOTE");
  expect(await f.consumed(hugeBearer)).toBe(false);
  expect((await f.call("GET", `${LIST}/${a}`, f.token)).body.status).toBe("pending");

  // The owner resolves; the receipt names dispatch:alice and the body hash, never the raw decision.
  const resolveBearer = credential("resolveInterrupt", "alice", decision, { interrupt: a });
  const done = await f.call("POST", resolvePath(a), resolveBearer, raw);
  expect(done.status).toBe(200);
  expect(done.body.interrupt).toMatchObject({ id: a, status: "resolved" });
  expect((await f.call("POST", resolvePath(a), resolveBearer, raw)).status).toBe(409);
  const receipt = (await f.call("GET", `/studio/v1/receipts?interruptId=${a}`, f.token)).body.receipts[0];
  expect(receipt).toMatchObject({ actor: "dispatch:alice", action: "interrupt.resolve", detail: expect.objectContaining({ bodyHash: hash(decision) }) });
  expect(JSON.stringify(receipt)).not.toContain("\"pro\"");
  expect((await f.call("GET", `${LIST}/${b}`, f.token)).body.status).toBe("pending");
}, 120_000);

it("owns nothing for the same subject under another tenant on the same store", async () => {
  const dir = await project(), first = await fixture(dir);
  const run = await first.start(credential("createRun", "alice", runBody)), id = await first.pendingOf(run);
  await first.server.close();
  const other = await fixture(dir, "other", first.server.storePath);
  const list = await other.call("GET", LIST, credential("listInterrupts", "alice", undefined, { ten: "other" }));
  expect(list.body).toMatchObject({ interrupts: [], pending: 0, lastEventId: null });
  const decision = { decision: "answer", answer: { plan: "pro" } };
  const bearer = credential("resolveInterrupt", "alice", decision, { ten: "other", interrupt: id });
  const r = await other.call("POST", resolvePath(id), bearer, JSON.stringify(decision));
  expect([r.status, r.text]).toEqual([403, JSON.stringify({ error: { code: "dispatch_credential_scope" } })]);
  expect(await other.consumed(bearer)).toBe(false);
}, 120_000);

it("an idempotent replay of another principal's start never records dispatch ownership", async () => {
  const dir = await project(), f = await fixture(dir), raw = JSON.stringify(runBody);
  // A deployment-token caller cannot plant a run under the scoped key a dispatch subject's key becomes: Studio refuses the
  // reserved prefix before anything starts, so that replay path does not exist.
  const planted = await f.call("POST", "/studio/v1/runs", f.token, raw, { "idempotency-key": principalIdempotencyKey("dispatch:alice", "k1", "tenant") });
  expect(planted.status, planted.text).toBe(400);
  expect(planted.text).toContain("reserved");
  // A token-started run under an ordinary key never becomes alice's, even when alice later sends the same caller key.
  const first = await f.call("POST", "/studio/v1/runs", f.token, raw, { "idempotency-key": "k1" });
  // The run id comes from the answer itself: its body id, else its Location (reserved-prefix handling may change the body's shape).
  const runIdOf = (r: Awaited<ReturnType<typeof f.call>>) => typeof r.body?.id === "string" ? r.body.id as string
    : decodeURIComponent(/^\/studio\/v1\/runs\/([^/?]+)$/.exec(r.headers.get("location") ?? "")?.[1] ?? "");
  expect(first.status, first.text).toBeGreaterThanOrEqual(200);
  expect(first.status, first.text).toBeLessThan(300);
  const runId = runIdOf(first);
  expect(runId).not.toBe("");
  const id = await f.pendingOf(runId);
  const replay = await f.call("POST", "/studio/v1/runs", credential("createRun", "alice", runBody), raw, { "idempotency-key": "k1" });
  expect(replay.status, replay.text).toBeLessThan(300);
  // Keys are scoped per principal, so alice's start is her own run, never a replay of the token holder's.
  expect(runIdOf(replay)).not.toBe(runId);
  // Whatever the replay answered, the token-started run and its interrupt never become alice's.
  const listed = (await f.call("GET", LIST, credential("listInterrupts", "alice"))).body.interrupts as Array<{ id: string; runId: string }>;
  expect(listed.filter(item => item.runId === runId || item.id === id)).toEqual([]);
  const decision = { decision: "answer", answer: { plan: "pro" } };
  expect((await f.call("POST", resolvePath(id), credential("resolveInterrupt", "alice", decision, { interrupt: id }), JSON.stringify(decision))).status).toBe(403);
}, 120_000);

it("DI-4: refuses browser-originated dispatch on both inbox paths before consume, and answers ordinary inbox preflights", async () => {
  const origin = "https://console.example", dir = await project(), f = await fixture(dir, "tenant", undefined, [origin]);
  const run = await f.start(credential("createRun", "alice", runBody)), a = await f.pendingOf(run);
  const scope = JSON.stringify({ error: { code: "dispatch_credential_scope" } });

  const list = credential("listInterrupts", "alice");
  const browserList = await f.call("GET", LIST, list, undefined, { origin });
  expect([browserList.status, browserList.text]).toEqual([403, scope]);
  expect(browserList.headers.get("access-control-allow-origin")).toBeNull();
  expect(await f.consumed(list)).toBe(false);

  const decision = { decision: "answer", answer: { plan: "pro" } }, raw = JSON.stringify(decision);
  const resolve = credential("resolveInterrupt", "alice", decision, { interrupt: a });
  const browserResolve = await f.call("POST", resolvePath(a), resolve, raw, { origin });
  expect([browserResolve.status, browserResolve.text]).toEqual([403, scope]);
  expect(browserResolve.headers.get("access-control-allow-origin")).toBeNull();
  expect(await f.consumed(resolve)).toBe(false);
  expect((await f.call("GET", `${LIST}/${a}`, f.token)).body.status).toBe("pending");

  // Ordinary console preflights on the inbox are still answered by the origin policy.
  for (const [pathname, method] of [[LIST, "GET"], [resolvePath(a), "POST"]] as const) {
    const r = await fetch(f.server.url + pathname, { method: "OPTIONS",
      headers: { origin, "access-control-request-method": method, "access-control-request-headers": "authorization, content-type" } });
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-origin")).toBe(origin);
  }

  // Server-side, the same unconsumed credentials still work once.
  const served = await f.call("GET", LIST, list);
  expect(served.status).toBe(200);
  expect(served.body.interrupts.map((item: any) => item.id)).toEqual([a]);
  expect(served.headers.get("access-control-allow-origin")).toBeNull();
  const done = await f.call("POST", resolvePath(a), resolve, raw);
  expect(done.status).toBe(200);
  expect(done.body.interrupt).toMatchObject({ id: a, status: "resolved" });
}, 120_000);

it("an asynchronous (202) dispatch start records ownership from its Location", async () => {
  const dir = await project(), f = await fixture(dir);
  const r = await f.call("POST", "/studio/v1/runs", credential("createRun", "alice", runBody), JSON.stringify(runBody), { prefer: "respond-async" });
  expect(r.status, r.text).toBe(202);
  const runId = decodeURIComponent(/^\/studio\/v1\/runs\/([^/?]+)$/.exec(r.headers.get("location") ?? "")?.[1] ?? "");
  expect(runId).toBe(r.body.id);
  const id = await f.pendingOf(runId);
  expect((await f.call("GET", LIST, credential("listInterrupts", "alice"))).body.interrupts.map((item: any) => item.id)).toEqual([id]);
  expect((await f.call("GET", LIST, credential("listInterrupts", "bob"))).body.interrupts).toEqual([]);
}, 120_000);

it("a waiting dispatch start that asked for the early head records ownership from the head's Location", async () => {
  const dir = await project(), f = await fixture(dir);
  const r = await f.call("POST", "/studio/v1/runs", credential("createRun", "alice", runBody), JSON.stringify(runBody), { prefer: "respond-early" });
  expect(r.status, r.text).toBe(200);
  const runId = decodeURIComponent(/^\/studio\/v1\/runs\/([^/?]+)$/.exec(r.headers.get("location") ?? "")?.[1] ?? "");
  expect(runId).toBe(r.body.id);
  expect(r.headers.get("content-location")).toBe(r.headers.get("location"));
  const id = await f.pendingOf(runId);
  expect((await f.call("GET", LIST, credential("listInterrupts", "alice"))).body.interrupts.map((item: any) => item.id)).toEqual([id]);
  expect((await f.call("GET", LIST, credential("listInterrupts", "bob"))).body.interrupts).toEqual([]);
}, 120_000);

it("owns a start only for the deployment (aud) that recorded it; a pre-aud start record is owned by no one", async () => {
  const dir = await project(), f = await fixture(dir);
  const runId = await f.start(credential("createRun", "alice", runBody));
  await f.pendingOf(runId);
  await f.server.close();
  const store = await StudioDevStore.open({ location: f.server.storePath });
  try {
    const admitFor = (name: string) => {
      const verify = configureDispatch({ OMEGA_DISPATCH_PUBLIC_KEYS: keys.publicKey.export({ format: "jwk" }).x!, OMEGA_DEPLOY_TENANT: "tenant" })(
        store, { name, revision: 7 } as never, write => write())!;
      const bearer = credential("listInterrupts", "alice", undefined, { aud: name });
      const req = { url: LIST, method: "GET", headers: {}, headersDistinct: { authorization: [`Bearer ${bearer}`] } } as unknown as IncomingMessage;
      return verify(bearer, req, LIST, async () => Buffer.alloc(0));
    };
    const same = await admitFor("dep"), other = await admitFor("other");
    if (typeof same === "number" || typeof other === "number") throw new Error("expected admitted list credentials");
    expect([same.owns(runId), other.owns(runId)]).toEqual([true, false]);
    // A row from before the column existed carries no deployment: nobody owns it.
    store.sqlite.prepare("UPDATE serve_dispatch_runs SET aud=NULL WHERE run_id=?").run(runId);
    expect(same.owns(runId)).toBe(false);
  } finally { store.close(); }
}, 120_000);

it("a streaming dispatch start (createRunStream) records ownership from its Location, even if the caller leaves after the first event", async () => {
  const dir = await project(), f = await fixture(dir);
  const r = await fetch(f.server.url + "/studio/v1/runs/stream", { method: "POST", signal: AbortSignal.timeout(20_000),
    headers: { authorization: `Bearer ${credential("createRunStream", "alice", runBody, { entry: "ask" })}`, "content-type": "application/json" }, body: JSON.stringify(runBody) });
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toContain("text/event-stream");
  const runId = decodeURIComponent(/^\/studio\/v1\/runs\/([^/?]+)$/.exec(r.headers.get("location") ?? "")?.[1] ?? "");
  expect(runId).not.toBe("");
  const reader = r.body!.getReader();
  expect((await reader.read()).done).toBe(false);
  await reader.cancel();
  const id = await f.pendingOf(runId);
  expect((await f.call("GET", LIST, credential("listInterrupts", "alice"))).body.interrupts.map((item: any) => item.id)).toEqual([id]);
  expect((await f.call("GET", LIST, credential("listInterrupts", "bob"))).body.interrupts).toEqual([]);
}, 120_000);

it("a dispatch decision with a state update carries ownership to the run that carries on: its next interrupt stays in the subject's inbox", async () => {
  // Two top-level waits after a finished node: the update is written as `draft`'s output at the first wait, in a new run.
  const dir = await project(`
    import { createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, waitStep, workflowEdge } from "@omega/core";
    const answerSchema = { type: "string" };
    export const workflow = defineWorkflow({ id: "ask", name: "Ask",
      steps: [inputStep("input"), decisionStep("draft"), waitStep("plan", { resumeKey: "plan", config: { answerSchema } }),
        waitStep("confirm", { resumeKey: "confirm", config: { answerSchema } }), outputStep("final")],
      edges: [workflowEdge("input", "draft"), workflowEdge("draft", "plan"), workflowEdge("plan", "confirm"), workflowEdge("confirm", "final")] });
    export const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
  `);
  const f = await fixture(dir);
  const threadId = (await f.call("POST", "/studio/v1/threads", f.token, "{}")).body.id as string;
  const body = { entry: "ask", input: { question: "DI private input" } };
  const started = await f.call("POST", `/studio/v1/threads/${threadId}/runs`, credential("createThreadRun", "alice", body, { entry: "ask", thread: threadId }),
    JSON.stringify(body));
  expect(started.status, started.text).toBe(200);
  const waiting = started.body.id as string, plan = await f.pendingOf(waiting);

  const decision = { decision: "answer", answer: "pro", update: { note: "carried" } };
  const resolved = await f.call("POST", resolvePath(plan), credential("resolveInterrupt", "alice", decision, { interrupt: plan }), JSON.stringify(decision));
  expect(resolved.status, resolved.text).toBe(200);
  const carriedOn = resolved.body.run.id as string;
  expect(carriedOn).not.toBe(waiting);

  // The new run waits at `confirm`: alice (who owned the waiting run) sees and resolves it; bob does not see it.
  const confirm = await f.pendingOf(carriedOn);
  expect((await f.call("GET", LIST, credential("listInterrupts", "alice"))).body.interrupts.map((item: any) => item.id)).toEqual([confirm]);
  expect((await f.call("GET", LIST, credential("listInterrupts", "bob"))).body.interrupts).toEqual([]);
  const yes = { decision: "answer", answer: "yes" };
  expect((await f.call("POST", resolvePath(confirm), credential("resolveInterrupt", "bob", yes, { interrupt: confirm }), JSON.stringify(yes))).status).toBe(403);
  const done = await f.call("POST", resolvePath(confirm), credential("resolveInterrupt", "alice", yes, { interrupt: confirm }), JSON.stringify(yes));
  expect(done.status, done.text).toBe(200);
  expect(done.body.interrupt).toMatchObject({ id: confirm, status: "resolved" });
}, 120_000);

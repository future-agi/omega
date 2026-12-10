// SOURCE_ONLY_UNRUN. Execute on the rig, not the authoring host.
// Real in-process Studio + file-backed SQLite + front/MCP + sender + loopback receiver.
// No worker/IPC or Omega Agent coverage. MCP cases require the parent's pending
// catalog/cancellation composition; frozen 9f20db3f still rejects negative answers.
import { createHash, webcrypto } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, workflowRunClaimId, type AgentWorkflow, type Sandbox } from "@omega/core";
import { startStudioServer, StudioDevStore } from "@omega/studio";
import { StudioClient, StudioClientError } from "@omega/studio-protocol/client";
import type { ServeAuthHandler, ServeAuthRequest } from "../auth/actions.js";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import type { ServeRunEventsCredential } from "../run-events/config.js";
import { ServeRunEventsSender } from "../run-events/sender.js";

const TOKEN = Buffer.alloc(32, 31).toString("base64url");
const STUDIO_TOKEN = Buffer.alloc(32, 32).toString("base64url");
const SECRET = "synthetic-cancel-callback-signing-secret";
const WEBHOOK = "https://hooks.example.com/omega/cancelled";
const ORIGIN = new URL(WEBHOOK).origin;
const CONTEXT = { ticket: "synthetic-host-owned-policy" };
const VERSION = "2026-07-28";
const CALL = {
  name: "greet", arguments: { input: { name: "Ada" } },
  _meta: {
    "io.modelcontextprotocol/protocolVersion": VERSION,
    "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
  },
};
const ACTIONS = ["decline", "cancel"] as const;
type Action = typeof ACTIONS[number];
interface Received {
  body: Buffer;
  headers: IncomingMessage["headers"];
  method: string | undefined;
  url: string | undefined;
  responseStatus: number;
}
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  const errors: unknown[] = [];
  try {
    for (const close of cleanups.splice(0).reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
  } finally { vi.unstubAllGlobals(); }
  if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
});

async function fixture(options: { denyCancel?: boolean; retryTerminal?: boolean } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-cancel-webhooks-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({
    location: path.join(dir, "studio.sqlite"),
    runEvents: { environment: "production", revision: 5, directOrigins: [ORIGIN] },
  });
  cleanups.push(async () => { store.close(); });
  const unavailable = () => { throw new Error("No sandbox I/O in this fixture"); };
  const sandbox: Sandbox = { mode: "local", run: unavailable, readFile: unavailable, writeFile: unavailable, listFiles: unavailable };
  const runtime = new OmegaRuntime({ autoTracing: false, providers: new ProviderRegistry(), sandboxFactory: () => sandbox });
  const workflow: AgentWorkflow = {
    id: "greet", name: "Ordinary workflow cancellation callback fixture",
    entryNodeIds: ["approve"], outputNodeId: "final",
    nodes: [{ id: "approve", kind: "approval", config: { reason: "Synthetic approval" } }, { id: "final", kind: "output" }],
    edges: [{ id: "approved-final", source: "approve", target: "final" }],
  };
  const studio = await startStudioServer({
    fixture: { workflow, runnerOptions: { runtime } }, devStore: store,
    host: "127.0.0.1", port: 0, token: STUDIO_TOKEN,
  });
  cleanups.push(() => studio.close());
  const auth: ServeAuthRequest[] = [];
  const authorize: ServeAuthHandler = (request) => {
    auth.push(request);
    return options.denyCancel && request.resource === "runs" && request.action === "cancel"
      ? { allow: false, status: 403, reason: "Synthetic cancellation denial" } : { allow: true };
  };
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: studio.host, port: studio.port, token: STUDIO_TOKEN },
    studioPage: false, draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"],
    auth: { "*": authorize, "runs:read": authorize, "runs:update": authorize, "runs:cancel": authorize },
  });
  cleanups.push(() => front.close(100));
  const baseUrl = `http://127.0.0.1:${front.port}`;
  const received: Received[] = [];
  let failedTerminal = false;
  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      let responseStatus = 204;
      try {
        const notice = JSON.parse(body.toString("utf8"));
        if (options.retryTerminal && !failedTerminal && notice.run?.status === "cancelled") {
          failedTerminal = true;
          responseStatus = 503;
        }
      } catch { responseStatus = 400; }
      received.push({ body, headers: req.headers, method: req.method, url: req.url, responseStatus });
      res.writeHead(responseStatus);
      res.end();
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { receiver.closeAllConnections(); receiver.close(() => resolve()); }));
  const destination = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/callback`;
  const nativeFetch = globalThis.fetch;
  const forwarded: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
  const blocked: string[] = [];
  // Only the approved synthetic HTTPS destination maps to real loopback HTTP.
  // The real queue policy, sender revalidation, body, signature and redirect mode stay intact.
  vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === WEBHOOK) {
      forwarded.push({ url, redirect: init?.redirect });
      return nativeFetch(destination, init);
    }
    const parsed = new URL(url);
    if (parsed.origin !== baseUrl && parsed.origin !== `http://127.0.0.1:${studio.port}`) {
      blocked.push(url);
      throw new Error("Fixture refuses non-loopback transport");
    }
    return nativeFetch(input, init);
  });
  const credential: ServeRunEventsCredential = { url: "", keyId: "", secret: SECRET, directOrigins: [ORIGIN] };
  const sender = new ServeRunEventsSender({
    notices: store.notices, credential, retry: { firstMs: 10, maxMs: 10 }, pollMs: 5, log: () => {},
  });
  cleanups.push(() => sender.stop());
  const http = (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => fetch(baseUrl + route, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const post = (params: Record<string, unknown>) => http("POST", "/mcp", {
    jsonrpc: "2.0", id: 1, method: "tools/call", params,
  }, { "MCP-Protocol-Version": VERSION, "Mcp-Method": "tools/call", "Mcp-Name": "greet" });
  const client = new StudioClient({ baseUrl, token: TOKEN });
  const deliver = async () => {
    // Deliberately start after settlement so pending and sent are independently observed.
    sender.start();
    try { expect(await sender.flush(4_000)).toBe(0); }
    finally { await sender.stop(); }
    expect(blocked).toEqual([]);
    expect(forwarded.every((request) => request.url === WEBHOOK && request.redirect === "error")).toBe(true);
  };
  return { store, client, auth, http, post, received, deliver };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

function runIds(f: Fixture): string[] {
  // Read both durable tables; do not depend on an optional caller-store list API.
  const indexed = f.store.sqlite.prepare("SELECT id FROM studio_runs ORDER BY id").all().map((row) => String(row.id));
  const core = f.store.sqlite.prepare("SELECT id FROM omega_workflow_runs ORDER BY id").all().map((row) => String(row.id));
  expect(core).toEqual(indexed);
  return indexed;
}

async function waiting(f: Fixture, runId: string) {
  const view = await f.client.getRun(runId);
  const record = await f.store.runs.get(runId);
  const index = f.store.index.get(runId);
  expect(view).toMatchObject({ id: runId, status: "waiting" });
  expect(record?.status).toBe("waiting");
  expect(index).toMatchObject({ id: runId, status: "waiting", attempt: 1 });
  if (!record || !index || !view.lastCheckpointId) throw new Error("Missing real waiting workflow state");
  expect(index.owner).toBeUndefined();
  expect(workflowRunClaimId(record)).toBeUndefined();
  expect(view.checkpoints.length).toBeGreaterThan(0);
  expect(record.run.steps.some((step) => step.nodeId === "final")).toBe(false);
  expect(runIds(f)).toEqual([runId]);
  return { runId, key: view.lastCheckpointId, view: structuredClone(view), record: structuredClone(record), index: structuredClone(index) };
}
type Waiting = Awaited<ReturnType<typeof waiting>>;

async function issued(f: Fixture, context?: Record<string, unknown>) {
  const params = { ...CALL, ...(context === undefined ? {} : { context }) };
  const response = await f.post(params);
  expect(response.status).toBe(200);
  const { result } = await response.json();
  expect(result.resultType).toBe("input_required");
  expect(result.requestState).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(Object.keys(result.inputRequests)).toHaveLength(1);
  const ids = runIds(f);
  expect(ids).toHaveLength(1);
  const before = await waiting(f, ids[0]!);
  expect(Object.keys(result.inputRequests)).toEqual([before.key]);
  // MCP admits no webhook field. A later host policy write is explicit test setup,
  // not a cancellation/notice producer, and does not backfill the settled wait.
  expect(f.store.notices.forRun(before.runId)).toEqual([]);
  return { ...before, params, token: result.requestState as string };
}
type Issued = Awaited<ReturnType<typeof issued>>;
function negative(before: Issued, action: Action) {
  return { ...before.params, requestState: before.token, inputResponses: { [before.key]: { action } } };
}
function registerHostPolicy(f: Fixture, before: Waiting) {
  expect(f.store.notices.allowsWebhook(WEBHOOK)).toBe(true);
  expect(f.store.notices.allowsWebhook("http://hooks.example.com/omega/cancelled")).toBe(false);
  expect(f.store.notices.allowsWebhook("https://other.example.com/omega/cancelled")).toBe(false);
  f.store.policies.setWebhook(before.runId, { webhook: WEBHOOK, webhookContext: CONTEXT });
}
async function terminated(response: Response, before: Waiting, action: Action) {
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.error).toBeUndefined();
  expect(body.result).toMatchObject({ resultType: "complete", isError: false });
  expect(body.result.content).toHaveLength(1);
  expect(body.result.content[0].type).toBe("text");
  expect(JSON.parse(body.result.content[0].text)).toEqual({ status: action === "decline" ? "declined" : "cancelled", runId: before.runId });
  expect(body.result.requestState).toBeUndefined();
  expect(body.result.inputRequests).toBeUndefined();
}
async function invalidState(response: Response) {
  expect(response.status).toBe(400);
  const body = await response.json();
  expect(body).toMatchObject({ error: { code: -32602, message: "Invalid or expired requestState" } });
  expect(body.result).toBeUndefined();
}
const ends = (f: Fixture, runId: string) => f.store.notices.forRun(runId).filter((row) => row.kind === "end");
const identities = (f: Fixture, runId: string) => f.store.notices.forRun(runId)
  .map(({ noticeId, kind, attempt, body }) => ({ noticeId, kind, attempt, body }));

function pendingEnd(f: Fixture, before: Waiting) {
  const rows = ends(f, before.runId);
  expect(rows).toHaveLength(1);
  const row = rows[0]!;
  expect(row).toMatchObject({ runId: before.runId, attempt: before.index.attempt, kind: "end", state: "pending", tries: 0 });
  const body = JSON.parse(row.body);
  expect(body).toMatchObject({
    protocol: "omega-run-callback/v1", notice_id: row.noticeId, event: "run.failed",
    run: {
      id: before.runId, thread_id: null, workflow_id: before.index.workflowId,
      revision: 5, environment: "production", attempt: before.index.attempt,
      status: "cancelled", output: null, webhook: WEBHOOK, webhook_context: CONTEXT,
      created_at: before.index.createdAt, started_at: before.index.startedAt,
    },
  });
  expect(body.run.error).toEqual({ type: "RunCancelled", code: "cancelled" });
  expect(f.store.notices.forRun(before.runId).some((item) => JSON.parse(item.body).event === "run.cancelled")).toBe(false);
  return row;
}

async function verifyReceipts(f: Fixture, before: Waiting, end: ReturnType<typeof pendingEnd>) {
  const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  for (const received of f.received) {
    expect(received.method).toBe("POST");
    expect(received.url).toBe("/callback");
    expect(received.headers["content-type"]).toBe("application/json");
    const body = JSON.parse(received.body.toString("utf8"));
    const row = f.store.notices.get(body.notice_id);
    expect(row).toBeDefined();
    expect(received.body.toString("utf8")).toBe(row!.body);
    expect(body.run.id).toBe(before.runId);
    expect(body.run.attempt).toBe(before.index.attempt);
    expect(received.headers["idempotency-key"]).toBe(row!.noticeId);
    const signature = String(received.headers["x-omega-signature"] ?? "");
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(await webcrypto.subtle.verify("HMAC", key, Buffer.from(signature.slice(7), "hex"), received.body)).toBe(true);
    expect(received.headers["x-api-key"]).toBeUndefined();
    expect(received.headers["x-secret-key"]).toBeUndefined();
    expect(body.event).not.toBe("run.cancelled");
  }
  const terminal = f.received.filter((item) => item.headers["idempotency-key"] === end.noticeId);
  expect(terminal.length).toBeGreaterThan(0);
  expect(new Set(terminal.map((item) => item.body.toString("utf8")))).toEqual(new Set([end.body]));
  expect(f.store.notices.get(end.noticeId)).toMatchObject({ state: "sent", lastStatus: 204, body: end.body });
  expect(ends(f, before.runId).map((row) => row.noticeId)).toEqual([end.noticeId]);
  return terminal;
}

async function retainedAndUnresumable(f: Fixture, before: Waiting) {
  const view = await f.client.getRun(before.runId);
  const retained = await f.store.runs.get(before.runId);
  expect(view).toMatchObject({ id: before.runId, status: "cancelled", lastCheckpointId: before.key });
  expect(view.checkpoints).toEqual(before.view.checkpoints);
  expect(retained).toBeDefined();
  expect(retained!.status).toBe("waiting");
  expect(retained!.run.steps).toEqual(before.record.run.steps);
  expect(retained!.run.checkpoints).toEqual(before.record.run.checkpoints);
  const claim = workflowRunClaimId(retained!);
  expect(claim).toEqual(expect.any(String));
  let failure: unknown;
  try { await f.client.resume(before.runId, { checkpointId: before.key, approval: { nodeId: "approve", approved: true } }, { background: true }); }
  catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(StudioClientError);
  expect((failure as StudioClientError).status).toBeGreaterThanOrEqual(400);
  expect((failure as StudioClientError).status).toBeLessThan(500);
  expect(f.auth.at(-1)).toMatchObject({ operationId: "resumeRun", resource: "runs", action: "update" });
  expect(f.store.index.get(before.runId)).toMatchObject({ status: "cancelled", attempt: before.index.attempt });
  const finalRecord = (await f.store.runs.get(before.runId))!;
  expect(workflowRunClaimId(finalRecord)).toBe(claim);
  expect(finalRecord.run.steps).toEqual(before.record.run.steps);
  expect(finalRecord.run.checkpoints).toEqual(before.record.run.checkpoints);
  expect(finalRecord.run.steps.some((step) => step.nodeId === "final")).toBe(false);
  expect(runIds(f)).toEqual([before.runId]);
  expect(f.auth.filter((request) => request.operationId === "createRun")).toHaveLength(1);
}

describe("canonical ordinary waiting cancellation callbacks (no MCP adapter dependency)", () => {
  it.each([false, true])("delivers the authorized Studio interrupt cancellation, retry=%s", async (retryTerminal) => {
    const f = await fixture({ retryTerminal });
    const started = await f.http("POST", "/studio/v1/runs", {
      entry: "greet", input: { name: "Ada" }, webhook: WEBHOOK, webhookContext: CONTEXT,
    }, { Prefer: "respond-async" });
    expect(started.status).toBe(202);
    const { id } = await started.json();
    expect((await f.client.join(id)).status).toBe("waiting");
    const before = await waiting(f, id);
    const wait = f.store.notices.forRun(id);
    expect(wait).toHaveLength(1);
    expect(wait[0]).toMatchObject({ kind: "wait", attempt: before.index.attempt, state: "pending" });
    expect(JSON.parse(wait[0]!.body).event).toBe("run.waiting");
    const response = await f.http("POST", `/studio/v1/runs/${encodeURIComponent(id)}/cancel?action=interrupt`, {});
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id, status: "cancelled" });
    const end = pendingEnd(f, before);
    expect(end.noticeId).not.toBe(wait[0]!.noticeId);
    await f.deliver();
    const terminal = await verifyReceipts(f, before, end);
    // Two logical identities (wait/end), not an HTTP exactly-once assertion or arrival-order promise.
    expect(new Set(f.received.map((item) => item.headers["idempotency-key"]))).toEqual(new Set([wait[0]!.noticeId, end.noticeId]));
    if (retryTerminal) {
      expect(terminal.map((item) => item.responseStatus)).toEqual([503, 204]);
      expect(new Set(terminal.map((item) => item.headers["x-omega-signature"])).size).toBe(1);
      expect(f.store.notices.get(end.noticeId)?.tries).toBe(2);
    }
    expect(f.auth.filter((request) => request.operationId === "cancelRun")).toHaveLength(1);
    await retainedAndUnresumable(f, before);
  }, 20_000);
});

describe.each(ACTIONS)("real MCP %s to canonical cancellation callback", (action) => {
  it("receives the signed terminal body, retains history and refuses negative replay without a second cancel/end identity", async () => {
    const f = await fixture(), before = await issued(f);
    registerHostPolicy(f, before);
    expect(f.store.notices.forRun(before.runId)).toEqual([]);
    const authOffset = f.auth.length;
    await terminated(await f.post(negative(before, action)), before, action);
    expect(f.auth.slice(authOffset).map(({ operationId, resource, action: permission }) => [operationId, resource, permission])).toEqual([
      ["getRun", "runs", "read"], ["cancelRun", "runs", "cancel"], ["getRun", "runs", "read"],
    ]);
    const end = pendingEnd(f, before);
    await f.deliver();
    await verifyReceipts(f, before, end);
    const logical = identities(f, before.runId);
    await invalidState(await f.post(negative(before, action)));
    expect(f.auth.filter((request) => request.operationId === "cancelRun")).toHaveLength(1);
    expect(f.auth.filter((request) => request.operationId === "resumeRun")).toEqual([]);
    expect(identities(f, before.runId)).toEqual(logical);
    await retainedAndUnresumable(f, before);
    await f.deliver();
    await verifyReceipts(f, before, end);
    expect(identities(f, before.runId)).toEqual(logical);
    // Scoped to this retained dedup row: no permanent/exactly-once delivery claim.
    expect(new Set(f.received.map((item) => item.headers["idempotency-key"]))).toEqual(new Set([end.noticeId]));
  }, 20_000);

  it("cancels without a callback when no host destination exists, even with webhook-shaped MCP context", async () => {
    const f = await fixture();
    const before = await issued(f, { webhook: WEBHOOK, webhookContext: CONTEXT });
    await terminated(await f.post(negative(before, action)), before, action);
    await retainedAndUnresumable(f, before);
    expect(f.store.notices.forRun(before.runId)).toEqual([]);
    await f.deliver();
    expect(f.store.notices.pendingCount()).toBe(0);
    expect(f.received).toEqual([]);
    expect(f.auth.filter((request) => request.operationId === "cancelRun")).toHaveLength(1);
  }, 20_000);

  it("honors runs:cancel denial while read/update stay allowed, without a claim, terminal notice or callback", async () => {
    const f = await fixture({ denyCancel: true }), before = await issued(f);
    registerHostPolicy(f, before);
    await invalidState(await f.post(negative(before, action)));
    const denied = f.auth.filter((request) => request.operationId === "cancelRun");
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ resource: "runs", action: "cancel" });
    expect(f.auth.filter((request) => request.operationId === "resumeRun")).toEqual([]);
    expect(await f.client.getRun(before.runId)).toMatchObject({ status: "waiting", lastCheckpointId: before.key });
    expect(f.store.index.get(before.runId)).toMatchObject({ status: "waiting", attempt: before.index.attempt });
    const record = (await f.store.runs.get(before.runId))!;
    expect(workflowRunClaimId(record)).toBeUndefined();
    expect(record.run.steps).toEqual(before.record.run.steps);
    expect(record.run.checkpoints).toEqual(before.record.run.checkpoints);
    expect(runIds(f)).toEqual([before.runId]);
    expect(f.auth.filter((request) => request.operationId === "createRun")).toHaveLength(1);
    expect(f.store.notices.forRun(before.runId)).toEqual([]);
    await f.deliver();
    expect(f.store.notices.pendingCount()).toBe(0);
    expect(f.received).toEqual([]);
  }, 20_000);
});

// Run webhooks through `omega serve` (the real front server, Studio, worker and SQLite store, on the serve fixture),
// against a loopback stand-in for the run events route that checks the credential and every notice with the
// contract's own schema and rules. A server with no run events address refuses a run that names a webhook, at
// request time, with a plain sentence. A server with one accepts it, queues one notice per attempt in the same write as
// the attempt's final state, and sends it; the notice survives a restart and waits for a fresh secret. A server with an
// events address but no credential it can use accepts the run, says on it that its notices are held and why, and a
// restart with a valid credential sends them; a run whose notices all went out says nothing of it. A server with an
// events address that queues nothing (a check run, or a revision or an environment no notice can carry) refuses such a
// run at request time. No run view, list, thread view or stream ever shows the webhook or its context.
import { createHash, randomBytes, webcrypto } from "node:crypto";
import { vi } from "vitest";
import { StudioWorkerHost } from "@omega/studio";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { checkNoticeBytes, type NoticeCheck } from "./run-events/notice-contract.fixture.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const WEBHOOK = "https://hooks.example.com/omega/run-done";
const ENDPOINT = "whep_01M5FFQV9R5CY4TQKFE20S58XM";
const CONTEXT = { ticket: "T-1042", note: "context-value-never-shown" };
const KEY_ID = "test-run-events-key-id";
const SECRET = "test-run-events-secret";
const GENERAL_REFUSAL = "Run webhooks are not available on this deployment. They are delivered by Future AGI: deploy this agent on Future AGI to use them, or send the run again with \"webhook\": null.";
const REVISION_REFUSAL = "Run webhooks are off: OMEGA_DEPLOY_REVISION is missing or invalid, so run events are disabled. Set it, or send webhook null.";
const DIRECT_ENDPOINT_REFUSAL = "This server sends a run's webhook straight to its https URL, so it cannot use a webhook endpoint id (whep_...), which only Future AGI resolves. Send the run again with an https webhook URL.";
const ENDPOINT_REFUSAL = "This server cannot use a webhook endpoint id (whep_...) because endpoint ids are resolved by Future AGI and this server sends no run events; send the run without webhook and webhookContext.";

interface Received { readonly headers: IncomingMessage["headers"]; readonly body: Buffer; readonly check: NoticeCheck; readonly notice: Record<string, any> | undefined }

/** The stand-in route: 401 without the credential; the contract check's answer otherwise, unless told to answer 503. */
async function eventsRoute(): Promise<{ url: string; received: Received[]; mode: { unavailable: boolean }; close(): Promise<void> }> {
  const received: Received[] = [];
  const mode = { unavailable: false };
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const reply = (status: number, payload: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); };
      if (req.headers["x-api-key"] !== KEY_ID || req.headers["x-secret-key"] !== SECRET) {
        reply(401, { error: { code: "invalid_relay_credential", message: "The run events credential was not accepted." } });
        return;
      }
      if (body.length > 16 * 1024) { reply(413, { error: { code: "payload_too_large", message: "too large" } }); return; }
      const check = checkNoticeBytes(body);
      let notice: Record<string, any> | undefined;
      try { notice = JSON.parse(body.toString("utf8")) as Record<string, any>; } catch { notice = undefined; }
      received.push({ headers: req.headers, body, check, notice });
      if (mode.unavailable) { reply(503, { error: { code: "relay_unavailable", message: "later", reason: "target_unavailable" } }); return; }
      if (check.status !== 202) { reply(check.status, { error: { code: "code" in check ? check.code : "invalid_field", message: "refused" } }); return; }
      if (req.headers["idempotency-key"] !== notice?.notice_id) { reply(400, { error: { code: "idempotency_key_mismatch", message: "mismatch" } }); return; }
      reply(202, { event_id: "evt_01M5HJ03YMFHNNMJ9R4WB0BX73", duplicate: false, webhook: notice?.run?.webhook === null ? "none" : "targeted" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/deploy-telemetry/v1/dep-0123456789abcdef/run-events`, received, mode,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })
  };
}

let dir: string;
beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-run-webhooks-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

let counter = 0;
function secretFile(): string {
  const file = path.join(dir, `secret-${++counter}`);
  writeFileSync(file, SECRET);
  chmodSync(file, 0o400);
  return file;
}

function wiring(url: string, file: string): NodeJS.ProcessEnv {
  return {
    ...process.env, OMEGA_RUN_EVENTS_URL: url, OMEGA_RUN_EVENTS_KEY_ID: KEY_ID, OMEGA_RUN_EVENTS_SECRET_FILE: file,
    OMEGA_DEPLOY_NAME: "support", OMEGA_DEPLOY_REVISION: "5", OMEGA_DEPLOY_ENV: "production"
  };
}

interface Served {
  readonly handle: AgentServerHandle;
  call(method: string, route: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: any; text: string }>;
}

async function serve(env: NodeJS.ProcessEnv, storePath: string, graceMs?: number): Promise<Served> {
  const token = mintServeToken();
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath, env, ...(graceMs === undefined ? {} : { graceMs }) });
  return {
    handle,
    call: async (method, route, body, headers = {}) => {
      const response = await fetch(handle.url + route, {
        method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      const text = await response.text();
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { parsed = text; }
      return { status: response.status, body: parsed, text };
    }
  };
}

async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean, label: string, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const noticesOf = (received: readonly Received[], runId: string) => received.filter((item) => item.notice?.run?.id === runId);

describe("direct callbacks through the real worker and SQLite (HTTPS mapped to a loopback HTTP receiver)", () => {
  let served: Served;
  let receiver: Server;
  let file: string;
  let key: string;
  let workerEnv: NodeJS.ProcessEnv | undefined;
  const received: Array<{ body: Buffer; headers: IncomingMessage["headers"] }> = [];
  let redirect = false;
  let escaped = 0;
  beforeAll(async () => {
    receiver = createServer((req, res) => {
      if (req.url === "/escape") escaped++;
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push({ body: Buffer.concat(chunks), headers: req.headers });
        res.writeHead(redirect ? 302 : 204, redirect ? { location: "/escape" } : {});
        res.end();
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
    const destination = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/callback`;
    const nativeFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => nativeFetch(String(input) === WEBHOOK ? destination : input, init));
    key = randomBytes(32).toString("hex");
    file = path.join(dir, "direct-signing-key");
    writeFileSync(file, key, { mode: 0o400 });
    const spawn = vi.spyOn(StudioWorkerHost, "start");
    try {
      served = await serve({ OMEGA_DEPLOY_REVISION: "5", OMEGA_RUN_CALLBACK_ORIGINS: new URL(WEBHOOK).origin, OMEGA_RUN_CALLBACK_SECRET_FILE: file }, path.join(dir, "direct.sqlite"));
      workerEnv = spawn.mock.calls[0]?.[0].env;
    } finally { spawn.mockRestore(); }
  }, 60_000);
  afterAll(async () => {
    try { await served?.handle.close(); }
    finally {
      vi.unstubAllGlobals();
      if (receiver) await new Promise<void>((resolve) => { receiver.closeAllConnections(); receiver.close(() => resolve()); });
    }
  });

  it("delivers status and the actual run output to the requested destination with an independently verified signature", async () => {
    const answer = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook: WEBHOOK });
    expect(answer.status).toBe(200);
    expect(answer.body.output).not.toBeNull();
    const item = await until(() => received.find((row) => JSON.parse(row.body.toString()).run.id === answer.body.id), (row) => row !== undefined, "callback receipt");
    const body = JSON.parse(item!.body.toString());
    expect(body).toMatchObject({ protocol: "omega-run-callback/v1", run: { status: "succeeded", output: answer.body.output } });
    const signingKey = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const signature = String(item!.headers["x-omega-signature"] ?? "");
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(await webcrypto.subtle.verify("HMAC", signingKey, Buffer.from(signature.slice(7), "hex"), item!.body)).toBe(true);
    expect(item!.headers["x-api-key"] === undefined && item!.headers["x-secret-key"] === undefined).toBe(true);
    await until(() => served.call("GET", `/studio/v1/runs/${answer.body.id}`), (view) => view.body.policy?.runEvents?.[0]?.state === "sent", "callback acknowledgement");
  }, 30_000);

  it("strips the callback credential before worker startup and never exposes it through health or run views", async () => {
    expect(existsSync(file)).toBe(false);
    expect(workerEnv !== undefined).toBe(true);
    expect(workerEnv?.OMEGA_RUN_CALLBACK_SECRET_FILE === undefined && workerEnv?.OMEGA_RUN_CALLBACK_ORIGINS === undefined).toBe(true);
    const health = await served.call("GET", "/health");
    expect(health.body.run_events).toBe("on");
    const runs = await served.call("GET", "/studio/v1/runs");
    for (const text of [health.text, runs.text, ...received.map((row) => row.body.toString())]) {
      expect(text.includes(key) || text.includes(file)).toBe(false);
    }
  });

  it("rejects endpoint IDs and destinations outside the exact allowlist before starting a run", async () => {
    const before = (await served.call("GET", "/studio/v1/runs")).body.runs.length;
    for (const webhook of [ENDPOINT, "https://other.example.com/done", "https://hooks.example.com.attacker.invalid/done"]) {
      const answer = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook });
      expect(answer.status).toBe(400);
      expect(answer.body.error.code).toBe("webhook_unavailable");
      if (webhook === ENDPOINT) expect(answer.body.error.message).toBe(DIRECT_ENDPOINT_REFUSAL);
      else expect(answer.body.error.message).toMatch(/direct callback.*allowlist/i);
    }
    for (const webhook of ["https://u@hooks.example.com/done", `${WEBHOOK}#fragment`]) {
      expect((await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook })).body.error.code).toBe("invalid_run");
    }
    expect((await served.call("GET", "/studio/v1/runs")).body.runs.length).toBe(before);
  });

  it("runs without a webhook in direct mode without inventing a destination or queueing a callback", async () => {
    expect((await served.call("GET", "/health")).body.run_events).toBe("on");
    const answer = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada" });
    expect(answer.status).toBe(200);
    expect(answer.body.policy?.runEvents ?? []).toEqual([]);
    expect(received.some((row) => JSON.parse(row.body.toString()).run.id === answer.body.id)).toBe(false);
  }, 30_000);

  it("refuses redirect following at the destination and retains the notice for retry", async () => {
    redirect = true;
    try {
      const answer = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook: WEBHOOK });
      expect(answer.status).toBe(200);
      await until(() => served.call("GET", `/studio/v1/runs/${answer.body.id}`), (view) => view.body.policy?.runEvents?.[0]?.code === "no_answer", "redirect refusal");
      expect(escaped).toBe(0);
      expect((await served.call("GET", `/studio/v1/runs/${answer.body.id}`)).body.policy.runEvents[0].state).toBe("pending");
    } finally { redirect = false; }
  }, 30_000);
});

describe("omega serve with no run events address", () => {
  let served: Served;
  beforeAll(async () => { served = await serve({ ...process.env }, path.join(dir, "standalone.sqlite")); }, 60_000);
  afterAll(async () => { await served?.handle.close(); });

  it("refuses a run that names a webhook, at request time, with a plain sentence, and starts nothing", async () => {
    const before = (await served.call("GET", "/studio/v1/runs")).body.runs.length;
    for (const [body, sentence] of [
      [{ entry: "greet", input: "Ada", webhook: WEBHOOK }, GENERAL_REFUSAL],
      [{ entry: "greet", input: "Ada", webhook: WEBHOOK, webhookContext: CONTEXT }, GENERAL_REFUSAL],
      [{ entry: "greet", input: "Ada", webhookContext: CONTEXT }, GENERAL_REFUSAL],
      [{ entry: "greet", input: "Ada", webhook: ENDPOINT }, ENDPOINT_REFUSAL]
    ] as const) {
      const answer = await served.call("POST", "/studio/v1/runs", body);
      expect(answer.status).toBe(400);
      expect(answer.body.error.code).toBe("webhook_unavailable");
      expect(answer.body.error.message).toBe(sentence);
      expect(answer.text).not.toContain(WEBHOOK);
      expect(answer.text).not.toContain(CONTEXT.note);
    }
    expect((await served.call("GET", "/studio/v1/runs")).body.runs.length).toBe(before);
    const thread = await served.call("POST", "/studio/v1/threads", { entryId: "greet" });
    const onThread = await served.call("POST", `/studio/v1/threads/${thread.body.id}/runs`, { input: "Ada", webhook: WEBHOOK });
    expect(onThread.body.error.code).toBe("webhook_unavailable");
  }, 30_000);

  it("refuses a malformed webhook as an invalid run, naming the field and not the value", async () => {
    const answer = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook: "http://hooks.example.com/plain-http" });
    expect(answer.status).toBe(400);
    expect(answer.body.error).toMatchObject({ code: "invalid_run", details: { field: "webhook" } });
    expect(answer.text).not.toContain("plain-http");
  });

  it("still runs, and reruns, a run that names no webhook; webhook null on a rerun is accepted", async () => {
    const run = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook: null });
    expect(run.status).toBe(200);
    expect(run.body.policy).not.toHaveProperty("webhook");
    expect((await served.call("POST", `/studio/v1/runs/${run.body.id}/rerun`, { webhook: null })).status).toBe(200);
    const health = await fetch(`${served.handle.url}/health`);
    expect(await health.json()).not.toHaveProperty("run_events");
  }, 30_000);
});

describe("omega serve with run events", () => {
  let route: Awaited<ReturnType<typeof eventsRoute>>;
  let served: Served;
  let env: NodeJS.ProcessEnv;
  let file: string;
  beforeAll(async () => {
    route = await eventsRoute();
    file = secretFile();
    env = wiring(route.url, file);
    served = await serve(env, path.join(dir, "events.sqlite"));
  }, 60_000);
  afterAll(async () => { await served?.handle.close(); await route?.close(); });

  it("reads the secret once and removes it; the key id and the file's path leave the environment; /health says run events are on", async () => {
    expect(existsSync(file)).toBe(false);
    expect(env.OMEGA_RUN_EVENTS_KEY_ID).toBeUndefined();
    expect(env.OMEGA_RUN_EVENTS_SECRET_FILE).toBeUndefined();
    expect(process.env.OMEGA_RUN_EVENTS_KEY_ID).toBeUndefined();
    const health = await (await fetch(`${served.handle.url}/health`)).json() as Record<string, unknown>;
    expect(health).toMatchObject({ status: "ok", run_events: "on", deployment: { name: "support", revision: 5 } });
    expect(JSON.stringify(health)).not.toContain(SECRET);
  });

  it("sends one notice for a run that names a webhook, which the route accepts, and the run shows it sent", async () => {
    const answer = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook: WEBHOOK, webhookContext: CONTEXT });
    expect(answer.status).toBe(200);
    expect(answer.body.status).toBe("succeeded");
    expect(answer.body.policy).toMatchObject({ webhook: true });
    const runId = answer.body.id as string;
    const [notice] = await until(() => noticesOf(route.received, runId), (list) => list.length > 0, "the notice");
    expect(notice!.check).toEqual({ status: 202, step: "accepted" });
    expect(notice!.headers["idempotency-key"]).toBe(notice!.notice!.notice_id);
    expect(notice!.notice).toMatchObject({
      protocol: "omega-deploy-run-event/v1", event: "run.completed", usage: null,
      run: {
        id: runId, workflow_id: "greet", revision: 5, environment: "production", status: "succeeded", attempt: 1, error: null,
        trigger: { kind: "api", cron_id: null }, webhook: WEBHOOK, webhook_context: CONTEXT, assistant_id: null
      }
    });
    const shown = await until(() => served.call("GET", `/studio/v1/runs/${runId}`), (view) => view.body.policy?.runEvents?.[0]?.state === "sent", "sent");
    expect(shown.body.policy.runEvents).toEqual([
      { noticeId: notice!.notice!.notice_id, attempt: 1, event: "run.completed", state: "sent", code: null, webhookStatus: "targeted" }
    ]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(noticesOf(route.received, runId)).toHaveLength(1);
  }, 30_000);

  it("notifies a run that names no webhook too, with webhook null; an endpoint id is accepted here", async () => {
    const plain = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada" });
    const [notice] = await until(() => noticesOf(route.received, plain.body.id), (list) => list.length > 0, "the notice");
    expect(notice!.notice!.run).toMatchObject({ webhook: null, webhook_context: null });
    expect(plain.body.policy).not.toHaveProperty("webhook");
    const byId = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook: ENDPOINT });
    expect(byId.status).toBe(200);
    const [idNotice] = await until(() => noticesOf(route.received, byId.body.id), (list) => list.length > 0, "the id notice");
    expect(idNotice!.notice!.run.webhook).toBe(ENDPOINT);
  }, 30_000);

  it("never shows the webhook or its context in a run view, the run list, a thread view or a run's stream", async () => {
    const thread = await served.call("POST", "/studio/v1/threads", { entryId: "greet" });
    const run = await served.call("POST", `/studio/v1/threads/${thread.body.id}/runs`, { input: "Ada", webhook: WEBHOOK, webhookContext: CONTEXT });
    expect(run.status).toBe(200);
    const texts = [
      run.text,
      (await served.call("GET", `/studio/v1/runs/${run.body.id}`)).text,
      (await served.call("GET", "/studio/v1/runs")).text,
      (await served.call("GET", `/studio/v1/threads/${thread.body.id}`)).text,
      (await served.call("GET", `/studio/v1/threads/${thread.body.id}/runs`)).text,
      (await served.call("GET", `/studio/v1/runs/${run.body.id}/stream`)).text
    ];
    for (const text of texts) {
      expect(text).not.toContain(WEBHOOK);
      expect(text).not.toContain("hooks.example.com");
      expect(text).not.toContain(CONTEXT.note);
    }
  }, 30_000);

  it("the same Idempotency-Key with a different webhook is the existing conflict", async () => {
    const key = `webhook-key-${Date.now()}`;
    const first = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook: WEBHOOK }, { "idempotency-key": key });
    expect(first.status).toBe(200);
    const second = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook: ENDPOINT }, { "idempotency-key": key });
    expect(second.status).toBe(422);
    expect(second.body.error.code).toBe("idempotency_conflict");
    expect(second.text).not.toContain(ENDPOINT);
  }, 30_000);

  it("a rerun carries the run's webhook, unless the rerun sets webhook to null; any other webhook on a rerun is refused", async () => {
    const original = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook: WEBHOOK, webhookContext: CONTEXT });
    const again = await served.call("POST", `/studio/v1/runs/${original.body.id}/rerun`, {});
    expect(again.status).toBe(200);
    expect(again.body.policy).toMatchObject({ webhook: true, rerunOf: original.body.id });
    const [carried] = await until(() => noticesOf(route.received, again.body.id), (list) => list.length > 0, "the rerun's notice");
    expect(carried!.notice!.run).toMatchObject({ webhook: WEBHOOK, webhook_context: CONTEXT });
    const none = await served.call("POST", `/studio/v1/runs/${original.body.id}/rerun`, { webhook: null });
    expect(none.status).toBe(200);
    const [dropped] = await until(() => noticesOf(route.received, none.body.id), (list) => list.length > 0, "the rerun's notice");
    expect(dropped!.notice!.run).toMatchObject({ webhook: null, webhook_context: null });
    const refused = await served.call("POST", `/studio/v1/runs/${original.body.id}/rerun`, { webhook: ENDPOINT });
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toBe("a rerun keeps the original run's webhook; set webhook to null to send none.");
  }, 30_000);
});

describe("a run cut off by the server's shutdown", () => {
  it("is notified as interrupted by the shutdown, and the notice is sent before the server exits", async () => {
    const route = await eventsRoute();
    try {
      const served = await serve(wiring(route.url, secretFile()), path.join(dir, "shutdown.sqlite"), 100);
      const started = await served.call("POST", "/studio/v1/runs", { entry: "wait", input: "hold", webhook: WEBHOOK }, { prefer: "respond-async" });
      expect(started.status).toBe(202);
      await served.handle.close();
      const [notice] = noticesOf(route.received, started.body.id);
      expect(notice?.check).toEqual({ status: 202, step: "accepted" });
      expect(notice?.notice?.run).toMatchObject({ status: "interrupted", error: { code: "shutdown" }, webhook: WEBHOOK, attempt: 1 });
      expect(notice?.notice?.event).toBe("run.failed");
    } finally { await route.close(); }
  }, 60_000);
});

describe("a notice across restarts", () => {
  const servers: Served[] = [];
  afterEach(async () => { await Promise.all(servers.splice(0).map((served) => served.handle.close())); });

  it("stays pending through a restart with no secret, then goes out with the same id and the same bytes once a secret is issued again", async () => {
    const route = await eventsRoute();
    try {
      route.mode.unavailable = true;
      const store = path.join(dir, "restart.sqlite");
      const first = await serve(wiring(route.url, secretFile()), store, 100);
      servers.push(first);
      const run = await first.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook: WEBHOOK });
      const runId = run.body.id as string;
      await until(() => noticesOf(route.received, runId), (list) => list.length > 0, "a first try");
      await first.handle.close();
      servers.splice(0);
      const tried = noticesOf(route.received, runId);
      const firstBytes = tried[0]!.body;

      // A restart inside the same container: the one-shot file is gone.
      const missing = path.join(dir, "never-written-secret");
      const second = await serve(wiring(route.url, missing), store, 100);
      servers.push(second);
      expect(await (await fetch(`${second.handle.url}/health`)).json()).toMatchObject({ run_events: "no_secret" });
      const view = await second.call("GET", `/studio/v1/runs/${runId}`);
      expect(view.body.policy.runEvents).toMatchObject([{ attempt: 1, state: "pending" }]);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(noticesOf(route.received, runId)).toHaveLength(tried.length);
      await second.handle.close();
      servers.splice(0);

      // The secret is issued again: the queued notice goes out, byte for byte.
      route.mode.unavailable = false;
      const third = await serve(wiring(route.url, secretFile()), store, 100);
      servers.push(third);
      const sent = await until(() => noticesOf(route.received, runId), (list) => list.some((item) => item.check.status === 202 && list.indexOf(item) >= tried.length), "the resend");
      const last = sent.at(-1)!;
      expect(last.headers["idempotency-key"]).toBe(tried[0]!.headers["idempotency-key"]);
      expect(sha256(last.body)).toBe(sha256(firstBytes));
      await until(() => third.call("GET", `/studio/v1/runs/${runId}`), (shown) => shown.body.policy?.runEvents?.[0]?.state === "sent", "sent");
    } finally { await route.close(); }
  }, 90_000);
});

/**
 * Four ways the wiring gives a server an events address but no credential it can use: no key id, a secret file the
 * server cannot remove (a procfs file: readable, never removable, whatever the user; Linux only), the retired wiring
 * that puts the secret in the environment, and no secret file (a restart inside the same container, which finds the
 * one-shot file gone). Such a server accepts a run that names a webhook and queues its notices. Each sentence names
 * settings by name only, never a value, and ends with what the person does next.
 */
const PROC_FILE = "/proc/self/comm";
const HELD: ReadonlyArray<{ readonly state: string; env(url: string): NodeJS.ProcessEnv; readonly sentence: string }> = [
  {
    state: "no_key_id",
    env: (url) => { const env = wiring(url, secretFile()); delete env.OMEGA_RUN_EVENTS_KEY_ID; return env; },
    sentence: "Run events are held: this server started without a run events key id (OMEGA_RUN_EVENTS_KEY_ID). The run's notices wait in the deployment's store and are sent if the server starts with one within 72 hours of the run's end. Restart the deployment so that its server is given the key id."
  },
  {
    state: "secret_not_removed",
    env: (url) => wiring(url, PROC_FILE),
    sentence: "Run events are held: this server read its run events secret file (OMEGA_RUN_EVENTS_SECRET_FILE) but could not remove it, so it does not use the secret. The run's notices wait in the deployment's store and are sent if the server starts with a secret file it can remove within 72 hours of the run's end. Give the secret in a file the server can remove, and restart the deployment."
  },
  {
    state: "secret_in_env_refused",
    env: (url) => ({ ...wiring(url, secretFile()), OMEGA_RUN_EVENTS_SECRET: "test-retired-run-events-secret" }),
    sentence: "Run events are held: the deployment gives the run events secret in OMEGA_RUN_EVENTS_SECRET, which this server refuses. The run's notices wait in the deployment's store and are sent if the server starts with the secret in a file instead within 72 hours of the run's end. Remove OMEGA_RUN_EVENTS_SECRET, give the secret in the file OMEGA_RUN_EVENTS_SECRET_FILE names, and restart the deployment."
  },
  {
    state: "no_secret",
    env: (url) => wiring(url, path.join(dir, `never-written-secret-${++counter}`)),
    sentence: "Run events are held: this server started without its run events secret file (OMEGA_RUN_EVENTS_SECRET_FILE), as it does after a restart inside its container. The run's notices wait in the deployment's store and are sent if the server starts with a new secret file within 72 hours of the run's end. If the deployment does not restart on its own, restart it."
  }
];

describe("notices queued while the server cannot use its run events credential", () => {
  const servers: Served[] = [];
  afterEach(async () => { await Promise.all(servers.splice(0).map((served) => served.handle.close())); });

  for (const held of HELD) {
    it.skipIf(held.state === "secret_not_removed" && !existsSync(PROC_FILE))(
      `${held.state}, measured: the run is accepted, its notice waits unsent, and a restart with a valid credential sends it with the same bytes`,
      async () => {
        const route = await eventsRoute();
        try {
          const store = path.join(dir, `held-measured-${held.state}.sqlite`);
          const first = await serve(held.env(route.url), store, 100);
          servers.push(first);
          expect(await (await fetch(`${first.handle.url}/health`)).json()).toMatchObject({ run_events: held.state });
          const run = await first.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook: WEBHOOK });
          const runId = run.body.id as string;
          const queued = await first.call("GET", `/studio/v1/runs/${runId}`);
          await new Promise((resolve) => setTimeout(resolve, 500));
          const sentBefore = noticesOf(route.received, runId).length;
          const noticeId = queued.body.policy?.runEvents?.[0]?.noticeId as string | undefined;
          await first.handle.close();
          servers.splice(0);

          const second = await serve(wiring(route.url, secretFile()), store, 100);
          servers.push(second);
          const delivered = await until(() => noticesOf(route.received, runId), (list) => list.some((item) => item.check.status === 202), "the notice", 15_000)
            .then(() => true, () => false);
          const after = await second.call("GET", `/studio/v1/runs/${runId}`);
          const states = (after.body.policy?.runEvents ?? []).map((event: { state: string }) => event.state).join(",");
          console.log(`held run events, measured, ${held.state}: run answered ${run.status}; notices queued ${String(queued.body.policy?.runEvents?.length ?? 0)} (${String(queued.body.policy?.runEvents?.[0]?.state)}); ` +
            `tries before the fix ${sentBefore}; after a restart with a valid credential: ${delivered ? "delivered (202)" : "not delivered"}, state ${states}`);
          expect(run.status).toBe(200);
          expect(queued.body.policy.runEvents).toMatchObject([{ attempt: 1, state: "pending" }]);
          expect(sentBefore).toBe(0);
          expect(delivered).toBe(true);
          const sent = noticesOf(route.received, runId).find((item) => item.check.status === 202)!;
          expect(sent.headers["idempotency-key"]).toBe(noticeId);
          expect(sent.notice?.run).toMatchObject({ id: runId, status: "succeeded", webhook: WEBHOOK, attempt: 1 });
          await until(() => second.call("GET", `/studio/v1/runs/${runId}`), (shown) => shown.body.policy?.runEvents?.[0]?.state === "sent", "sent");
          expect((await second.call("GET", `/studio/v1/runs/${runId}`)).body.policy).not.toHaveProperty("runEventsHeld");
        } finally { await route.close(); }
      }, 90_000);

    it.skipIf(held.state === "secret_not_removed" && !existsSync(PROC_FILE))(
      `${held.state}: the run's answer says its notices are held and why, and its view keeps saying so while they wait`,
      async () => {
        const route = await eventsRoute();
        try {
          const served = await serve(held.env(route.url), path.join(dir, `held-answer-${held.state}.sqlite`), 100);
          servers.push(served);
          const answer = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook: WEBHOOK, webhookContext: CONTEXT });
          expect(answer.status).toBe(200);
          expect(answer.body.policy).toMatchObject({ webhook: true, runEventsHeld: held.sentence, runEvents: [{ attempt: 1, state: "pending" }] });
          const view = await served.call("GET", `/studio/v1/runs/${answer.body.id}`);
          expect(view.body.policy.runEventsHeld).toBe(held.sentence);
          for (const text of [answer.text, view.text]) {
            expect(text).not.toContain(WEBHOOK);
            expect(text).not.toContain(CONTEXT.note);
            expect(text).not.toContain(SECRET);
            expect(text).not.toContain(KEY_ID);
            expect(text).not.toContain("test-retired-run-events-secret");
            expect(text).not.toContain(dir);
          }
        } finally { await route.close(); }
      }, 60_000);
  }
});

describe("a run whose notices all went out, on a server restarted into a state that holds notices", () => {
  const servers: Served[] = [];
  afterEach(async () => { await Promise.all(servers.splice(0).map((served) => served.handle.close())); });

  it("says nothing of held notices, while a new run that names a webhook on that server does", async () => {
    const route = await eventsRoute();
    try {
      const store = path.join(dir, "held-after-sent.sqlite");
      const first = await serve(wiring(route.url, secretFile()), store, 100);
      servers.push(first);
      const run = await first.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook: WEBHOOK });
      const runId = run.body.id as string;
      await until(() => first.call("GET", `/studio/v1/runs/${runId}`), (view) => view.body.policy?.runEvents?.[0]?.state === "sent", "sent");
      await first.handle.close();
      servers.splice(0);

      const held = HELD[0]!;
      const second = await serve(held.env(route.url), store, 100);
      servers.push(second);
      expect(await (await fetch(`${second.handle.url}/health`)).json()).toMatchObject({ run_events: held.state });
      const old = await second.call("GET", `/studio/v1/runs/${runId}`);
      expect(old.body.policy).toMatchObject({ webhook: true, runEvents: [{ attempt: 1, state: "sent" }] });
      expect(old.body.policy).not.toHaveProperty("runEventsHeld");
      const fresh = await second.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook: WEBHOOK });
      expect(fresh.status).toBe(200);
      expect(fresh.body.policy).toMatchObject({ webhook: true, runEventsHeld: held.sentence, runEvents: [{ attempt: 1, state: "pending" }] });
    } finally { await route.close(); }
  }, 90_000);
});

/**
 * The wiring states with an events address in which the server queues nothing: a check run (OMEGA_RUN_SOURCE=check), a
 * revision that is not an integer of at least 1, and an environment name a notice cannot carry. With nothing queued no
 * notice can be held, so a run that names a webhook is refused at request time.
 */
const QUEUES_NOTHING: ReadonlyArray<{ readonly state: string; env(url: string): NodeJS.ProcessEnv }> = [
  { state: "check_run", env: (url) => ({ ...wiring(url, secretFile()), OMEGA_RUN_SOURCE: "check" }) },
  { state: "invalid_revision", env: (url) => ({ ...wiring(url, secretFile()), OMEGA_DEPLOY_REVISION: "0" }) },
  { state: "invalid_environment", env: (url) => ({ ...wiring(url, secretFile()), OMEGA_DEPLOY_ENV: "Not A Valid Environment" }) }
];

describe("an events address with which the server queues nothing", () => {
  for (const wired of QUEUES_NOTHING) {
    it(`${wired.state}, measured: a run that names a webhook is refused at request time, and a run with none queues no notice`, async () => {
      const route = await eventsRoute();
      try {
        const served = await serve(wired.env(route.url), path.join(dir, `queues-nothing-${wired.state}.sqlite`), 100);
        try {
          expect(await (await fetch(`${served.handle.url}/health`)).json()).toMatchObject({ run_events: wired.state });
          const before = (await served.call("GET", "/studio/v1/runs")).body.runs.length as number;
          const named = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook: WEBHOOK });
          const after = (await served.call("GET", "/studio/v1/runs")).body.runs.length as number;
          const plain = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada" });
          console.log(`other run events state, measured, ${wired.state}: a run that names a webhook answered ${named.status} ` +
            `${String(named.body.error?.code)}, runs started ${after - before}; a run with no webhook answered ${plain.status}, ` +
            `notices ${String(plain.body.policy?.runEvents?.length ?? 0)}`);
          // An invalid revision is the cause the operator can fix, so the refusal names it; every other state keeps the general one.
          expect([named.status, named.body.error?.code, named.body.error?.message])
            .toEqual([400, "webhook_unavailable", wired.state === "invalid_revision" ? REVISION_REFUSAL : GENERAL_REFUSAL]);
          expect(named.text).not.toContain(WEBHOOK);
          expect(after).toBe(before);
          expect(plain.status).toBe(200);
          expect(plain.body.policy ?? {}).not.toHaveProperty("runEvents");
          expect(plain.body.policy ?? {}).not.toHaveProperty("runEventsHeld");
        } finally { await served.handle.close(); }
      } finally { await route.close(); }
    }, 60_000);
  }
});

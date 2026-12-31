// Crons through `omega serve` (the real front server, Studio, worker and SQLite store, on the serve fixture), with the
// cron loop on a set clock. The routes need the bearer token and pass the auth action table's handlers as runs do; a
// cron's view names its maker by a short token digest and never shows the token or the input. Every refusal is one
// sentence. A firing starts a run exactly as an API run would, and the same start sent again returns that run. After a
// restart, missed firings are skipped and the latest shows; a check container fires nothing; deleting a thread deletes
// its crons.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { studioCronCreatedBy } from "@omega/studio-protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken, serveTokenDigest } from "./token.js";
import { serveCronFire } from "./crons.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const INPUT_VALUE = "cron-input-never-shown";
const START = "2026-11-12T10:00:30.000Z";

let dir: string;
beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-crons-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

const handles: AgentServerHandle[] = [];
afterEach(async () => { for (const handle of handles.splice(0)) await handle.close(); });

let counter = 0;
const storePath = () => path.join(dir, `crons-${++counter}.sqlite`);

interface Served {
  readonly handle: AgentServerHandle;
  readonly token: string;
  call(method: string, route: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: any; text: string; headers: Headers }>;
}

async function serve(store: string, time: { now: number }, extra: Partial<AgentServerOptions> = {}): Promise<Served> {
  const token = mintServeToken();
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath: store, crons: { clock: () => time.now, tickMs: 25 }, ...extra });
  handles.push(handle);
  return {
    handle, token,
    call: async (method, route, body, headers = {}) => {
      const response = await fetch(handle.url + route, {
        method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) })
      });
      const text = await response.text();
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { parsed = text; }
      return { status: response.status, body: parsed, text, headers: response.headers };
    }
  };
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const CRON = { schedule: "* * * * *", entry: "greet", input: { name: INPUT_VALUE } };

describe("the cron routes", () => {
  it("create, list, read, pause, resume and delete; the view names the token by a short digest and never shows it or the input", async () => {
    const time = { now: Date.parse(START) };
    const served = await serve(storePath(), time);
    const created = await served.call("POST", "/studio/v1/crons", { ...CRON, schedule: "*/5 * * * *", timezone: "Europe/Berlin" });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    expect(created.headers.get("location")).toBe(`/studio/v1/crons/${encodeURIComponent(id)}`);
    expect(created.body).toEqual({
      id, schedule: "*/5 * * * *", timezone: "Europe/Berlin", entry: "greet", threadId: null, paused: false, nextRunAt: "2026-11-12T10:05:00.000Z",
      lastRunAt: null, lastRunId: null, lastSkippedAt: null, createdAt: START, createdBy: studioCronCreatedBy(serveTokenDigest(served.token))
    });
    expect(created.body.createdBy).toMatch(/^sha256:[0-9a-f]{12}$/);
    const listed = await served.call("GET", "/studio/v1/crons");
    expect(listed.body).toEqual({ crons: [created.body], limit: 50 });
    expect((await served.call("GET", `/studio/v1/crons/${id}`)).body).toEqual(created.body);
    const paused = await served.call("PATCH", `/studio/v1/crons/${id}`, { paused: true });
    expect(paused.body).toMatchObject({ paused: true, nextRunAt: null });
    const resumed = await served.call("PATCH", `/studio/v1/crons/${id}`, { paused: false });
    expect(resumed.body).toMatchObject({ paused: false, nextRunAt: "2026-11-12T10:05:00.000Z" });
    for (const answer of [created, listed, paused, resumed]) {
      expect(answer.text).not.toContain(served.token);
      expect(answer.text).not.toContain(INPUT_VALUE);
    }
    expect((await served.call("DELETE", `/studio/v1/crons/${id}`)).body).toEqual({ id, deleted: true });
    const gone = await served.call("GET", `/studio/v1/crons/${id}`);
    expect(gone.status).toBe(404);
    expect(gone.body.error).toEqual({ code: "not_found", message: `No cron has the id ${JSON.stringify(id)} on this deployment.`, details: { cronId: id } });
    expect((await served.call("DELETE", `/studio/v1/crons/${id}`)).status).toBe(404);
  });

  it("refuses with one sentence each, before anything is stored", async () => {
    const served = await serve(storePath(), { now: Date.parse(START) });
    const refused = async (body: unknown, route = "/studio/v1/crons", method = "POST") => {
      const answer = await served.call(method, route, body);
      return { status: answer.status, code: answer.body?.error?.code, message: answer.body?.error?.message };
    };
    expect(await refused({ ...CRON, schedule: "0 * * * * *" })).toEqual({
      status: 400, code: "invalid_cron", message: "schedule has six fields; a cron takes five (minute, hour, day of month, month and day of week) and no seconds field."
    });
    expect(await refused({ ...CRON, schedule: "*/10 * * * * *" })).toEqual({
      status: 400, code: "invalid_cron", message: "schedule fires more than once a minute; the shortest interval a cron takes is one minute (* * * * *)."
    });
    expect(await refused({ ...CRON, schedule: "@yearly" })).toEqual({
      status: 400, code: "invalid_cron", message: "schedule names an alias a cron does not take; use @hourly, @daily, @weekly or @monthly, or five fields."
    });
    expect(await refused({ ...CRON, timezone: "Mars/Olympus_Mons" })).toEqual({
      status: 400, code: "invalid_cron", message: "timezone must be an IANA time zone name, such as Europe/Berlin."
    });
    expect(await refused({ ...CRON, endAt: "2027-01-01T00:00:00Z" })).toEqual({ status: 400, code: "invalid_cron", message: "cron request has no field endAt" });
    expect(await refused({ ...CRON, afterSeconds: 10 })).toEqual({
      status: 400, code: "invalid_cron", message: "A cron cannot set afterSeconds or onDisconnect: it starts its runs at its schedule, with no client attached."
    });
    expect(await refused("{")).toEqual({ status: 400, code: "invalid_cron", message: "cron request must be a JSON object." });
    expect(await refused({ ...CRON, entry: "nope" })).toEqual({ status: 404, code: "entry_not_found", message: "No entry has the id \"nope\"" });
    expect(await refused(CRON, "/studio/v1/threads/thread_missing/crons")).toEqual({ status: 404, code: "thread_not_found", message: "No thread has the id \"thread_missing\"" });
    expect(await refused({ ...CRON, webhook: "https://hooks.example.com/done" })).toEqual({
      status: 400, code: "webhook_unavailable",
      message: "This server sends no run events, so its crons cannot call a webhook. Set OMEGA_RUN_CALLBACK_ORIGINS, OMEGA_RUN_CALLBACK_SECRET_FILE and OMEGA_DEPLOY_REVISION and start omega serve again, or deploy this agent on Future AGI, or send the cron again with \"webhook\": null."
    });
    // An unknown id answers 404 before the body is read, so no body can tell it from a cron the caller cannot see.
    expect(await refused({ paused: "yes" }, "/studio/v1/crons/cron_missing", "PATCH")).toEqual({
      status: 404, code: "cron_not_found", message: "No cron has the id \"cron_missing\" on this deployment."
    });
    const own = (await served.call("POST", "/studio/v1/crons", CRON)).body;
    expect(await refused({ paused: "yes" }, `/studio/v1/crons/${own.id}`, "PATCH")).toEqual({
      status: 400, code: "invalid_cron", message: "paused must be true or false."
    });
    expect((await served.call("DELETE", `/studio/v1/crons/${own.id}`)).status).toBe(200);
    expect(await refused({ paused: true }, "/studio/v1/crons/cron_missing", "PATCH")).toEqual({
      status: 404, code: "cron_not_found", message: "No cron has the id \"cron_missing\" on this deployment."
    });
    expect((await served.call("PUT", "/studio/v1/crons", CRON)).status).toBe(405);
    expect((await served.call("GET", "/studio/v1/crons")).body).toEqual({ crons: [], limit: 50 });
  });

  it("refuses newThread together with a selected thread before storing a cron", async () => {
    const served = await serve(storePath(), { now: Date.parse(START) });
    const thread = (await served.call("POST", "/studio/v1/threads", { entryId: "greet" })).body;
    const answer = await served.call("POST", `/studio/v1/threads/${thread.id}/crons`, { ...CRON, newThread: true });
    expect(answer.status).toBe(400);
    expect(answer.body.error).toMatchObject({ code: "invalid_cron", message: "newThread cannot be combined with an existing thread." });
    expect((await served.call("GET", "/studio/v1/crons")).body.crons).toEqual([]);
  });

  it.each(["create", "create_run"] as const)("newThread requires threads:%s permission before storing a cron", async (denied) => {
    const asked: string[] = [];
    const served = await serve(storePath(), { now: Date.parse(START) }, {
      auth: {
        threads: (request) => {
          asked.push(`${request.action} ${request.operationId}`);
          return request.action === denied ? { allow: false, status: 403, reason: "Thread action denied." } : { allow: true };
        }
      }
    });
    const answer = await served.call("POST", "/studio/v1/crons", { ...CRON, newThread: true });
    expect(answer.status).toBe(403);
    expect(answer.body.error).toEqual({ code: "forbidden", message: "Thread action denied." });
    expect(asked).toContain(`${denied} createCron`);
    expect((await served.call("GET", "/studio/v1/crons")).body.crons).toEqual([]);
    expect((await served.call("GET", "/studio/v1/threads")).body.threads).toEqual([]);
    expect((await served.call("GET", "/studio/v1/runs")).body.runs).toEqual([]);
  });

  it("takes 50 crons and refuses the 51st with 409", async () => {
    const served = await serve(storePath(), { now: Date.parse(START) });
    for (let index = 0; index < 50; index += 1) expect((await served.call("POST", "/studio/v1/crons", { ...CRON, schedule: "@daily" })).status).toBe(201);
    const refused = await served.call("POST", "/studio/v1/crons", CRON);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({ code: "cron_limit", message: "This deployment has 50 crons, its limit; delete one first." });
  });

  it("need the bearer token, and ask the auth handlers as a run would", async () => {
    const asked: string[] = [];
    const served = await serve(storePath(), { now: Date.parse(START) }, {
      auth: {
        "runs:create": (request) => { asked.push(request.operationId); return { allow: false, status: 403, reason: "Crons are read-only here." }; },
        "threads:create_run": (request) => { asked.push(request.operationId); return { allow: false, status: 403, reason: "Crons are read-only here." }; },
        "runs:delete": (request) => { asked.push(request.operationId); return { allow: false, status: 404, reason: "No such cron for you." }; }
      }
    });
    const anonymous = await fetch(`${served.handle.url}/studio/v1/crons`);
    expect(anonymous.status).toBe(401);
    const created = await served.call("POST", "/studio/v1/crons", CRON);
    expect(created.status).toBe(403);
    expect(created.body.error).toEqual({ code: "forbidden", message: "Crons are read-only here." });
    expect((await served.call("POST", "/studio/v1/threads/thread_x/crons", CRON)).status).toBe(403);
    // A policy's 404 on one cron answers exactly as an unknown cron does, not with the policy's text.
    expect((await served.call("DELETE", "/studio/v1/crons/cron_x")).body.error).toEqual({
      code: "not_found", message: "No cron has the id \"cron_x\" on this deployment.", details: { cronId: "cron_x" }
    });
    expect((await served.call("GET", "/studio/v1/crons")).status).toBe(200);
    expect(asked).toEqual(["createCron", "createThreadCron", "deleteCron"]);
  });

  it("ask a cron on a thread as a run on that thread: threads:create_run", async () => {
    const asked: string[] = [];
    const served = await serve(storePath(), { now: Date.parse(START) }, {
      auth: {
        "runs:create": (request) => { asked.push(`${request.resource}:${request.action} ${request.operationId}`); return { allow: true }; },
        "threads:create_run": (request) => {
          asked.push(`${request.resource}:${request.action} ${request.operationId}`);
          return { allow: false, status: 403, reason: "No runs on this thread here." };
        }
      }
    });
    const thread = (await served.call("POST", "/studio/v1/threads", { entryId: "greet" })).body as { id: string };
    expect((await served.call("POST", "/studio/v1/crons", { ...CRON, schedule: "@daily" })).status).toBe(201);
    const onThread = await served.call("POST", `/studio/v1/threads/${thread.id}/crons`, { schedule: "@daily", input: { name: "x" } });
    expect(onThread.status).toBe(403);
    expect(onThread.body.error).toEqual({ code: "forbidden", message: "No runs on this thread here." });
    expect(asked).toEqual(["runs:create createCron", "threads:create_run createThreadCron"]);
    expect(((await served.call("GET", "/studio/v1/crons")).body.crons as Array<{ threadId: string | null }>).map((cron) => cron.threadId)).toEqual([null]);
  });
});

describe("manual cron runs through Studio", () => {
  it.each([false, true])("starts a paused cron without changing its schedule, with durable replay (newThread=%s)", async newThread => {
    const time = { now: Date.parse(START) };
    const location = storePath();
    const served = await serve(location, time, { env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
    const created = await served.call("POST", "/studio/v1/crons", { ...CRON, newThread });
    expect(created.status).toBe(201);
    const route = `/studio/v1/crons/${created.body.id}`;
    const updated = await served.call("PATCH", route, { paused: true, input: { name: "updated" }, metadata: { source: "manual" } });
    expect(updated.status).toBe(200);
    const key = { "idempotency-key": "manual-key" };
    const first = await served.call("POST", route + "/run", undefined, key);
    expect(first.status).toBe(202);
    expect(first.body.id).toEqual(expect.any(String));
    expect((await served.call("POST", route + "/run", {}, key)).body.id).toBe(first.body.id);
    expect((await served.call("GET", "/studio/v1/runs")).body.runs).toHaveLength(1);
    expect((await served.call("GET", "/studio/v1/threads")).body.threads).toHaveLength(newThread ? 1 : 0);
    expect((await served.call("GET", route)).body).toEqual(updated.body);
    const anonymous = await fetch(served.handle.url + route + "/run", { method: "POST" });
    expect(anonymous.status).toBe(401);
    await served.handle.close();
    const restarted = await serve(location, time, { env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
    expect((await restarted.call("POST", route + "/run", {}, key)).body.id).toBe(first.body.id);
    const second = await restarted.call("POST", route + "/run", {}, { "idempotency-key": "different-key" });
    expect(second.status).toBe(202);
    expect(second.body.id).not.toBe(first.body.id);
    expect((await restarted.call("GET", "/studio/v1/runs")).body.runs).toHaveLength(2);
    expect((await restarted.call("GET", "/studio/v1/threads")).body.threads).toHaveLength(newThread ? 2 : 0);
    expect((await restarted.call("GET", route)).body).toEqual(updated.body);
  });
});

describe("firing", () => {
  it("newThread makes distinct durable threads for two firings and replay makes no extra thread or run", async () => {
    const time = { now: Date.parse(START) };
    const served = await serve(storePath(), time);
    const created = await served.call("POST", "/studio/v1/crons", { ...CRON, newThread: true });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ newThread: true, threadId: null });
    const id = created.body.id as string;
    const runIds: string[] = [];
    for (const minute of ["01", "02"]) {
      time.now = Date.parse(`2026-11-12T10:${minute}:05.000Z`);
      const view = await until(async () => (await served.call("GET", `/studio/v1/crons/${id}`)).body,
        (body) => typeof body.lastRunId === "string" && !runIds.includes(body.lastRunId), "a new-thread cron firing");
      runIds.push(view.lastRunId);
    }
    const runs = (await served.call("GET", "/studio/v1/runs")).body.runs as Array<{ id: string; threadId: string | null }>;
    expect(runs).toHaveLength(2);
    expect(runs.map((run) => run.id).sort()).toEqual([...runIds].sort());
    expect(new Set(runs.map((run) => run.threadId)).size).toBe(2);
    for (const run of runs) {
      expect(run.threadId).toEqual(expect.any(String));
      const thread = await served.call("GET", `/studio/v1/threads/${run.threadId}`);
      expect(thread.status).toBe(200);
      expect(thread.body).toMatchObject({ id: run.threadId, entryId: "greet" });
    }
    expect((await served.call("GET", "/studio/v1/threads")).body.threads).toHaveLength(2);
    const url = new URL(served.handle.url);
    const fire = serveCronFire({ host: url.hostname, port: Number(url.port), token: served.token });
    const replay = await fire({
      cron: { ...created.body, entryId: "greet", updatedAt: START, request: { entry: "greet", input: CRON.input, newThread: true } },
      scheduledAt: "2026-11-12T10:01:00.000Z", idempotencyKey: `omega-cron.${id}.2026-11-12T10:01:00.000Z`
    });
    expect(replay).toEqual({ runId: runIds[0] });
    expect((await served.call("GET", "/studio/v1/threads")).body.threads).toHaveLength(2);
    expect((await served.call("GET", "/studio/v1/runs")).body.runs).toHaveLength(2);
  });

  it("newThread false preserves stateless and selected-thread scheduled runs", async () => {
    const time = { now: Date.parse(START) };
    const served = await serve(storePath(), time);
    const thread = (await served.call("POST", "/studio/v1/threads", { entryId: "greet" })).body;
    const stateless = await served.call("POST", "/studio/v1/crons", { ...CRON, newThread: false });
    const selected = await served.call("POST", `/studio/v1/threads/${thread.id}/crons`, { ...CRON, newThread: false });
    expect(stateless.status).toBe(201);
    expect(selected.status).toBe(201);
    expect(stateless.body).not.toHaveProperty("newThread");
    expect(selected.body).not.toHaveProperty("newThread");
    time.now = Date.parse("2026-11-12T10:01:05.000Z");
    for (const [cron, threadId] of [[stateless, null], [selected, thread.id]] as const) {
      const view = await until(async () => (await served.call("GET", `/studio/v1/crons/${cron.body.id}`)).body,
        (body) => typeof body.lastRunId === "string", "the legacy-mode firing");
      const runs = (await served.call("GET", "/studio/v1/runs")).body.runs as Array<{ id: string; threadId: string | null }>;
      expect(runs.find((run) => run.id === view.lastRunId)).toMatchObject({ threadId });
    }
    expect((await served.call("GET", "/studio/v1/threads")).body.threads).toHaveLength(1);
    expect((await served.call("GET", "/studio/v1/runs")).body.runs).toHaveLength(2);
  });

  it("starts a run exactly as an API run would; the same start sent again returns that run", async () => {
    const time = { now: Date.parse(START) };
    const served = await serve(storePath(), time);
    const id = (await served.call("POST", "/studio/v1/crons", CRON)).body.id as string;
    await sleep(100);
    expect((await served.call("GET", "/studio/v1/runs")).body.runs).toEqual([]);
    time.now = Date.parse("2026-11-12T10:01:05.000Z");
    const view = await until(async () => (await served.call("GET", `/studio/v1/crons/${id}`)).body, (body) => body.lastRunId !== null, "the cron's run");
    expect(view).toMatchObject({ lastRunAt: "2026-11-12T10:01:00.000Z", nextRunAt: "2026-11-12T10:02:00.000Z", lastSkippedAt: null });
    const runs = (await served.call("GET", "/studio/v1/runs")).body.runs as Array<{ id: string; entryId: string; threadId: string | null }>;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ id: view.lastRunId, entryId: "greet", threadId: null });
    const replay = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: { name: INPUT_VALUE } }, {
      prefer: "respond-async", "idempotency-key": `omega-cron.${id}.2026-11-12T10:01:00.000Z`
    });
    expect(replay.status).toBe(202);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(replay.body.id).toBe(view.lastRunId);
    expect((await served.call("GET", "/studio/v1/runs")).body.runs).toHaveLength(1);
  });

  it("after a restart, skips the firings missed while stopped, shows the latest, and fires the on-time one once", async () => {
    const store = storePath();
    const time = { now: Date.parse(START) };
    const first = await serve(store, time);
    const id = (await first.call("POST", "/studio/v1/crons", CRON)).body.id as string;
    await first.handle.close();
    time.now = Date.parse("2026-11-12T10:07:30.000Z");
    const second = await serve(store, time);
    const view = await until(async () => (await second.call("GET", `/studio/v1/crons/${id}`)).body, (body) => body.lastRunId !== null, "the on-time firing");
    expect(view).toMatchObject({ lastSkippedAt: "2026-11-12T10:06:00.000Z", lastRunAt: "2026-11-12T10:07:00.000Z", nextRunAt: "2026-11-12T10:08:00.000Z" });
    await sleep(200);
    expect((await second.call("GET", "/studio/v1/runs")).body.runs).toHaveLength(1);
  });

  it("a check container answers the routes and fires nothing", async () => {
    const time = { now: Date.parse(START) };
    const served = await serve(storePath(), time, { env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
    const id = (await served.call("POST", "/studio/v1/crons", CRON)).body.id as string;
    time.now = Date.parse("2026-11-12T10:01:05.000Z");
    await sleep(300);
    expect((await served.call("GET", "/studio/v1/runs")).body.runs).toEqual([]);
    expect((await served.call("GET", `/studio/v1/crons/${id}`)).body).toMatchObject({ lastRunAt: null, nextRunAt: "2026-11-12T10:01:00.000Z" });
  });

  it("deleting a thread deletes its crons", async () => {
    const served = await serve(storePath(), { now: Date.parse(START) });
    const thread = (await served.call("POST", "/studio/v1/threads", { entryId: "greet" })).body as { id: string };
    const created = await served.call("POST", `/studio/v1/threads/${thread.id}/crons`, { schedule: "@daily", input: { name: "x" } });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ threadId: thread.id, entry: "greet" });
    const stateless = (await served.call("POST", "/studio/v1/crons", { ...CRON, schedule: "@daily" })).body.id as string;
    expect((await served.call("DELETE", `/studio/v1/threads/${thread.id}`)).status).toBe(200);
    expect((await served.call("GET", `/studio/v1/crons/${created.body.id}`)).status).toBe(404);
    expect(((await served.call("GET", "/studio/v1/crons")).body.crons as Array<{ id: string }>).map((cron) => cron.id)).toEqual([stateless]);
  });
});

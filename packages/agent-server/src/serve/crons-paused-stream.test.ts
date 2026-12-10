// A cron created paused, and a cron whose run request names stream fields, through `omega serve` (the real front
// server, Studio, worker and SQLite store, on the serve fixture) with the cron loop on a set clock. A cron created with
// `paused: true` has no next run and fires nothing until it is resumed; the stream fields `streamMode`,
// `streamSubgraphs` and `streamResumable` are stored with the cron's run request, so the run a firing (or a run-now)
// starts reports them in its policy.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const START = "2026-11-12T10:00:30.000Z";
const CRON = { schedule: "* * * * *", entry: "greet", input: { name: "Ada" } };
const STREAM = { streamMode: ["values", "updates"], streamSubgraphs: false, streamResumable: true };

let dir: string;
beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-crons-paused-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

const handles: AgentServerHandle[] = [];
afterEach(async () => { for (const handle of handles.splice(0)) await handle.close(); });

let counter = 0;
const storePath = () => path.join(dir, `crons-paused-${++counter}.sqlite`);

async function serve(time: { now: number }) {
  const token = mintServeToken();
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath: storePath(), crons: { clock: () => time.now, tickMs: 25 } });
  handles.push(handle);
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(handle.url + route, {
      method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await response.text();
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: response.status, body: parsed as any, text };
  };
  return { handle, call };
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

describe("a cron created paused", () => {
  it("has no next run, fires nothing while paused, and resumes to its schedule", async () => {
    const time = { now: Date.parse(START) };
    const served = await serve(time);
    const created = await served.call("POST", "/studio/v1/crons", { ...CRON, paused: true });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ schedule: "* * * * *", entry: "greet", threadId: null, paused: true, nextRunAt: null, lastRunAt: null, lastRunId: null });
    const id = created.body.id as string;
    expect((await served.call("GET", `/studio/v1/crons/${id}`)).body).toMatchObject({ paused: true, nextRunAt: null });
    expect((await served.call("POST", "/studio/v1/crons/search", { paused: true })).body.crons.map((cron: { id: string }) => cron.id)).toEqual([id]);

    time.now = Date.parse("2026-11-12T10:03:05.000Z");
    await sleep(300);
    expect((await served.call("GET", "/studio/v1/runs")).body.runs).toEqual([]);
    expect((await served.call("GET", `/studio/v1/crons/${id}`)).body).toMatchObject({ paused: true, nextRunAt: null, lastRunId: null });

    const resumed = await served.call("PATCH", `/studio/v1/crons/${id}`, { paused: false });
    expect(resumed.body).toMatchObject({ paused: false, nextRunAt: "2026-11-12T10:04:00.000Z" });
    time.now = Date.parse("2026-11-12T10:04:05.000Z");
    const view = await until(async () => (await served.call("GET", `/studio/v1/crons/${id}`)).body, (body) => body.lastRunId !== null, "the resumed cron's run");
    expect(view).toMatchObject({ paused: false, lastRunAt: "2026-11-12T10:04:00.000Z" });
  });

  it("is created running when paused is false or omitted", async () => {
    const served = await serve({ now: Date.parse(START) });
    const explicit = await served.call("POST", "/studio/v1/crons", { ...CRON, paused: false });
    expect(explicit.status).toBe(201);
    expect(explicit.body).toMatchObject({ paused: false, nextRunAt: "2026-11-12T10:01:00.000Z" });
    const omitted = await served.call("POST", "/studio/v1/crons", CRON);
    expect(omitted.body).toMatchObject({ paused: false, nextRunAt: "2026-11-12T10:01:00.000Z" });
  });

  it("is created paused on a thread too, and still takes a run now", async () => {
    const time = { now: Date.parse(START) };
    const served = await serve(time);
    const thread = (await served.call("POST", "/studio/v1/threads", { entryId: "greet" })).body;
    const created = await served.call("POST", `/studio/v1/threads/${thread.id}/crons`, { ...CRON, paused: true });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ threadId: thread.id, paused: true, nextRunAt: null });
    time.now = Date.parse("2026-11-12T10:02:05.000Z");
    await sleep(300);
    expect((await served.call("GET", "/studio/v1/runs")).body.runs).toEqual([]);
    const now = await served.call("POST", `/studio/v1/crons/${created.body.id}/run`);
    expect(now.status).toBe(202);
    expect((await served.call("GET", `/studio/v1/crons/${created.body.id}`)).body).toMatchObject({ paused: true, nextRunAt: null });
  });

  it("is refused with one sentence when paused is not true or false, and stores no cron", async () => {
    const served = await serve({ now: Date.parse(START) });
    for (const paused of ["yes", 1, null]) {
      const answer = await served.call("POST", "/studio/v1/crons", { ...CRON, paused });
      expect(answer.status).toBe(400);
      expect(answer.body.error).toMatchObject({ code: "invalid_cron", message: "paused must be true or false." });
    }
    expect((await served.call("GET", "/studio/v1/crons")).body.crons).toEqual([]);
  });

  it("keeps paused out of the run it starts", async () => {
    const served = await serve({ now: Date.parse(START) });
    const created = await served.call("POST", "/studio/v1/crons", { ...CRON, paused: true });
    expect(created.status).toBe(201);
    const started = await served.call("POST", `/studio/v1/crons/${created.body.id}/run`);
    expect(started.status).toBe(202);
    const run = await until(async () => (await served.call("GET", `/studio/v1/runs/${started.body.id}`)).body, (body) => body.status !== "queued", "the run to start");
    expect(run.status).not.toBe("failed");
    expect(run.policy).not.toHaveProperty("paused");
  });
});

describe("a run started directly takes no stream fields in its body", () => {
  it.each([["in the background", { prefer: "respond-async" }], ["waited for", {}]] as const)("refuses them on a stateless run %s, and starts nothing", async (_label, headers) => {
    const served = await serve({ now: Date.parse(START) });
    for (const field of ["streamMode", "streamSubgraphs", "streamResumable"] as const) {
      const answer = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "hi", [field]: STREAM[field] }, { ...headers });
      expect(answer.status).toBe(400);
      expect(answer.body.error).toMatchObject({ code: "invalid_run", details: { field } });
    }
    expect((await served.call("GET", "/studio/v1/runs")).body.runs).toEqual([]);
  });

  it("refuses them on a thread run", async () => {
    const served = await serve({ now: Date.parse(START) });
    const thread = (await served.call("POST", "/studio/v1/threads", { entryId: "greet" })).body;
    const answer = await served.call("POST", `/studio/v1/threads/${thread.id}/runs`, { input: "hi", streamSubgraphs: true }, { prefer: "respond-async" });
    expect(answer.status).toBe(400);
    expect(answer.body.error.details).toMatchObject({ field: "streamSubgraphs" });
  });

  it("says on a run stream that the modes come from the stream's query", async () => {
    const served = await serve({ now: Date.parse(START) });
    const answer = await served.call("POST", "/studio/v1/runs/stream", { entry: "greet", input: "hi", streamMode: ["values"] });
    expect(answer.status).toBe(400);
    expect(answer.body.error).toMatchObject({ code: "invalid_run", details: { field: "streamMode" } });
    expect(answer.body.error.message).toMatch(/\?streamMode=/);
    expect((await served.call("GET", "/studio/v1/runs")).body.runs).toEqual([]);
  });

  it("does not let a caller pass the firing's header to sneak them in", async () => {
    const served = await serve({ now: Date.parse(START) });
    const answer = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "hi", streamMode: ["values"] },
      { prefer: "respond-async", "x-omega-cron-run": "1" });
    expect(answer.status).toBe(400);
    expect(answer.body.error.details).toMatchObject({ field: "streamMode" });
  });
});

describe("a cron created paused, across a restart", () => {
  it("stays paused and fires nothing when the server starts again", async () => {
    const time = { now: Date.parse(START) };
    const token = mintServeToken();
    const store = storePath();
    const first = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath: store, crons: { clock: () => time.now, tickMs: 25 } });
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const created = await (await fetch(`${first.url}/studio/v1/crons`, { method: "POST", headers, body: JSON.stringify({ ...CRON, paused: true }) })).json() as { id: string };
    await first.close();
    time.now = Date.parse("2026-11-12T10:05:05.000Z");
    const second = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath: store, crons: { clock: () => time.now, tickMs: 25 } });
    handles.push(second);
    await sleep(400);
    const runs = await (await fetch(`${second.url}/studio/v1/runs`, { headers })).json() as { runs: unknown[] };
    expect(runs.runs).toEqual([]);
    const view = await (await fetch(`${second.url}/studio/v1/crons/${created.id}`, { headers })).json();
    expect(view).toMatchObject({ paused: true, nextRunAt: null, lastRunId: null });
  });
});

describe("a cron whose run request names stream fields", () => {
  it("is created, and the run a firing starts reports the fields in its policy", async () => {
    const time = { now: Date.parse(START) };
    const served = await serve(time);
    const created = await served.call("POST", "/studio/v1/crons", { ...CRON, ...STREAM });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ paused: false, nextRunAt: "2026-11-12T10:01:00.000Z" });
    expect(created.text).not.toContain("streamMode");
    const id = created.body.id as string;
    time.now = Date.parse("2026-11-12T10:01:05.000Z");
    const view = await until(async () => (await served.call("GET", `/studio/v1/crons/${id}`)).body, (body) => body.lastRunId !== null || body.lastSkippedAt !== null, "the cron's firing");
    expect(view.lastSkippedAt).toBeNull();
    const run = (await served.call("GET", `/studio/v1/runs/${view.lastRunId}`)).body;
    expect(run.policy).toMatchObject(STREAM);
  });

  it("reports the fields on a run-now of a cron created paused", async () => {
    const served = await serve({ now: Date.parse(START) });
    const created = await served.call("POST", "/studio/v1/crons", { ...CRON, ...STREAM, paused: true });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ paused: true, nextRunAt: null });
    const started = await served.call("POST", `/studio/v1/crons/${created.body.id}/run`);
    expect(started.status).toBe(202);
    const run = (await served.call("GET", `/studio/v1/runs/${started.body.id}`)).body;
    expect(run.policy).toMatchObject(STREAM);
  });

  it("takes each field alone on a thread's cron, and its run-now records it", async () => {
    const served = await serve({ now: Date.parse(START) });
    const thread = (await served.call("POST", "/studio/v1/threads", { entryId: "greet" })).body;
    const created = await served.call("POST", `/studio/v1/threads/${thread.id}/crons`, { ...CRON, streamMode: ["messages"] });
    expect(created.status).toBe(201);
    const started = await served.call("POST", `/studio/v1/crons/${created.body.id}/run`);
    expect(started.status).toBe(202);
    expect((await served.call("GET", `/studio/v1/runs/${started.body.id}`)).body.policy).toMatchObject({ streamMode: ["messages"] });
  });

  it("takes them on a cron update, and the next firing records the new ones", async () => {
    const time = { now: Date.parse(START) };
    const served = await serve(time);
    const created = await served.call("POST", "/studio/v1/crons", { ...CRON, streamMode: ["values"] });
    const id = created.body.id as string;
    const updated = await served.call("PATCH", `/studio/v1/crons/${id}`, { streamMode: ["updates"], streamResumable: true });
    expect(updated.status).toBe(200);
    expect(updated.text).not.toContain("streamMode");
    time.now = Date.parse("2026-11-12T10:01:05.000Z");
    const view = await until(async () => (await served.call("GET", `/studio/v1/crons/${id}`)).body, (body) => body.lastRunId !== null, "the updated cron's firing");
    expect((await served.call("GET", `/studio/v1/runs/${view.lastRunId}`)).body.policy).toMatchObject({ streamMode: ["updates"], streamResumable: true });
  });

  it("refuses a bad stream field on a cron update and keeps the stored ones", async () => {
    const served = await serve({ now: Date.parse(START) });
    const created = await served.call("POST", "/studio/v1/crons", { ...CRON, streamMode: ["values"], paused: true });
    const id = created.body.id as string;
    const refused = await served.call("PATCH", `/studio/v1/crons/${id}`, { streamMode: ["telepathy"] });
    expect(refused.status).toBe(400);
    expect(refused.body.error.details).toMatchObject({ field: "streamMode" });
    const started = await served.call("POST", `/studio/v1/crons/${id}/run`);
    expect((await served.call("GET", `/studio/v1/runs/${started.body.id}`)).body.policy).toMatchObject({ streamMode: ["values"] });
  });

  it.each([
    ["an unknown stream mode", { streamMode: ["telepathy"] }, "streamMode"],
    ["an empty stream mode list", { streamMode: [] }, "streamMode"],
    ["a non-boolean streamSubgraphs", { streamSubgraphs: "no" }, "streamSubgraphs"],
    ["a non-boolean streamResumable", { streamResumable: 1 }, "streamResumable"]
  ])("refuses %s before anything is stored", async (_label, fields, field) => {
    const served = await serve({ now: Date.parse(START) });
    const answer = await served.call("POST", "/studio/v1/crons", { ...CRON, ...fields });
    expect(answer.status).toBe(400);
    expect(answer.body.error.details).toMatchObject({ field });
    // The field is known and its value is wrong: the refusal is not the unknown-field sentence.
    expect(answer.body.error.message).not.toMatch(/has no field/);
    expect((await served.call("GET", "/studio/v1/crons")).body.crons).toEqual([]);
  });
});

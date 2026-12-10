// Run routes that read a cron's stream fields, through `omega serve` (front server, Studio, worker and SQLite store): a run
// batch refuses them as `invalid_run` with the field named, like the other run routes, and a run started again from a cron's run
// keeps them. The cron loop's clock is set by the test.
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


describe("a run batch takes no stream fields", () => {
  it.each(["streamMode", "streamSubgraphs", "streamResumable"] as const)("refuses %s as invalid_run, naming the field, and starts nothing", async (field) => {
    const served = await serve({ now: Date.parse(START) });
    const answer = await served.call("POST", "/studio/v1/runs/batch", { runs: [{ entry: "greet", input: "ok" }, { entry: "greet", input: "hi", [field]: STREAM[field] }] });
    expect(answer.status).toBe(400);
    expect(answer.body.error).toMatchObject({ code: "invalid_run", details: { field } });
    expect(answer.body.error.details.path).toContain("$.runs[1]");
    expect((await served.call("GET", "/studio/v1/runs")).body.runs).toEqual([]);
  });
});

describe("a run started again from a cron's run", () => {
  it("keeps the cron's stream fields", async () => {
    const served = await serve({ now: Date.parse(START) });
    const created = await served.call("POST", "/studio/v1/crons", { ...CRON, paused: true, ...STREAM });
    expect(created.status).toBe(201);
    const started = await served.call("POST", `/studio/v1/crons/${created.body.id}/run`);
    expect(started.status).toBe(202);
    const first = await until(async () => (await served.call("GET", `/studio/v1/runs/${started.body.id}`)).body, (body) => body.status !== "queued" && body.status !== "running", "the cron's run");
    expect(first.policy).toMatchObject(STREAM);
    const again = await served.call("POST", `/studio/v1/runs/${first.id}/rerun`, {}, { prefer: "respond-async" });
    expect([200, 201, 202]).toContain(again.status);
    const second = await until(async () => (await served.call("GET", `/studio/v1/runs/${again.body.id}`)).body, (body) => body.status !== "queued" && body.status !== "running", "the rerun");
    expect(second.id).not.toBe(first.id);
    expect(second.policy).toMatchObject(STREAM);
  });
});

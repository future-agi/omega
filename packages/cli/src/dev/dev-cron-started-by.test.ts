// Under omega dev, a run a schedule fires is stamped as the schedule's (startedBy kind "schedule", with its cron expression,
// entry, timezone and the firing time), not as the person at this Studio. The stamp holds what the schedule was when the run
// started, so once the schedule is deleted the run still names it, marked deleted. A real started omega dev with a real
// worker; the cron loop runs on an injected clock. Unit evidence on this machine, not a deployment.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { signInGuardInstalled, signInGuardNodeOption } from "../../../../scripts/lib/no-sign-in-guard.mjs";
import { parseStudioDevArgs, startStudioDev, type StudioDevHandle } from "./dev-command.js";

let guardedNodeOptions: string | undefined;
beforeAll(() => {
  guardedNodeOptions = process.env.NODE_OPTIONS;
  expect(signInGuardInstalled()).toBe(true);
  const guard: string = signInGuardNodeOption();
  if (guardedNodeOptions === guard) delete process.env.NODE_OPTIONS;
  else if (guardedNodeOptions?.endsWith(` ${guard}`)) process.env.NODE_OPTIONS = guardedNodeOptions.slice(0, -guard.length - 1);
  else throw new Error("SETUP_FAILURE: expected the exact test sign-in guard preload suffix");
});
afterAll(() => {
  if (guardedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = guardedNodeOptions;
});

const dirs: string[] = [];
const handles: StudioDevHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close().catch(() => undefined)));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const START = "2026-11-12T05:59:30.000Z";
const FIRING = "2026-11-12T06:00:00.000Z";
const CRON = { schedule: "0 6 * * *", timezone: "UTC", entry: "k", input: { name: "dev" } };

function project(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-dev-cron-started-by-")));
  dirs.push(root);
  writeFileSync(path.join(root, "workflow.mjs"), "export const workflow = { id: 'k', name: 'K', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n");
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [{ id: "k", kind: "workflow", module: "./workflow.mjs", export: "workflow" }] }));
  return root;
}

type Call = (method: string, route: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: any }>;
async function dev(root: string, time: { now: number }): Promise<Call> {
  const options = { print: () => undefined, crons: { clock: () => time.now, tickMs: 25 } };
  const handle = await startStudioDev(parseStudioDevArgs(["--project", root, "--port", "0"], root), options);
  handles.push(handle);
  return async (method, route, body, headers = {}) => {
    const response = await fetch(handle.server.url + route, {
      method, headers: { authorization: `Bearer ${handle.key.key}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await response.text();
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: response.status, body: parsed };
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

describe("a run a schedule started, under omega dev", () => {
  it("names the schedule as it was, and keeps naming it once the schedule is deleted", async () => {
    const time = { now: Date.parse(START) };
    const call = await dev(project(), time);
    const created = await call("POST", "/studio/v1/crons", CRON);
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    time.now = Date.parse("2026-11-12T06:00:05.000Z");
    const fired = await until(async () => (await call("GET", `/studio/v1/crons/${id}`)).body, (body) => typeof body.lastRunId === "string", "the firing");
    const runId = fired.lastRunId as string;
    const schedule = { id, entry: "k", cron: "0 6 * * *", timezone: "UTC", scheduledAt: FIRING };
    const run = await until(async () => (await call("GET", `/studio/v1/runs/${runId}`)).body, (body) => body.startedBy !== undefined, "the stamp", 5_000);
    expect(run.startedBy).toEqual({ kind: "schedule", schedule });
    expect((await call("GET", "/studio/v1/runs")).body.runs.find((item: { id: string }) => item.id === runId).startedBy).toEqual({ kind: "schedule", schedule });

    expect((await call("DELETE", `/studio/v1/crons/${id}`)).status).toBeLessThan(300);
    const gone = (await call("GET", `/studio/v1/runs/${runId}`)).body;
    expect(gone.startedBy).toEqual({ kind: "schedule", schedule: { ...schedule, deleted: true } });
  }, 60_000);

  it("leaves a run started over the API an API client's, beside a schedule's", async () => {
    const time = { now: Date.parse(START) };
    const call = await dev(project(), time);
    const started = await call("POST", "/studio/v1/runs", { entry: "k", input: { name: "api" } }, { "idempotency-key": "omega-cron.not-a-schedule.2026" });
    expect(started.status).toBe(200);
    expect((await call("GET", `/studio/v1/runs/${started.body.id}`)).body.startedBy).toEqual({ kind: "api" });
  }, 60_000);
});

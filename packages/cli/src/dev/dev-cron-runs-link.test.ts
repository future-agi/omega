// Under omega dev, a run and its schedule link both ways: a schedule's Run now is stamped as the schedule's with runNow (it
// is not a scheduled firing, so it has no firing time), and GET /studio/v1/runs?cron=<id> lists the runs a schedule started,
// its firings and its Run nows, and no other run. A real started omega dev with a real worker; the cron loop runs on an
// injected clock. Unit evidence on this machine, not a deployment.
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
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-dev-cron-runs-link-")));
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

describe("a schedule's runs, under omega dev", () => {
  it("stamps a Run now as the schedule's, and lists the schedule's runs by its id", async () => {
    const time = { now: Date.parse(START) };
    const call = await dev(project(), time);
    const created = await call("POST", "/studio/v1/crons", CRON);
    const other = await call("POST", "/studio/v1/crons", { ...CRON, schedule: "30 7 * * *" });
    const id = created.body.id as string;
    const now = await call("POST", `/studio/v1/crons/${id}/run`, undefined, { "idempotency-key": "dev-run-now" });
    expect(now.status).toBe(202);
    const schedule = { id, entry: "k", cron: "0 6 * * *", timezone: "UTC" };
    const manual = await until(async () => (await call("GET", `/studio/v1/runs/${now.body.id}`)).body, (body) => body.startedBy !== undefined, "the stamp", 5_000);
    expect(manual.startedBy).toEqual({ kind: "schedule", schedule: { ...schedule, runNow: true } });
    time.now = Date.parse("2026-11-12T06:00:05.000Z");
    const fired = await until(async () => (await call("GET", `/studio/v1/crons/${id}`)).body, (body) => typeof body.lastRunId === "string", "the firing");
    // Run now did not count as the last firing: the firing did.
    expect(fired.lastRunId).not.toBe(now.body.id);
    const api = await call("POST", "/studio/v1/runs", { entry: "k", input: { name: "api" } });
    expect(api.status).toBe(200);
    const listed = await until(async () => (await call("GET", `/studio/v1/runs?cron=${encodeURIComponent(id)}`)).body,
      (body) => Array.isArray(body.runs) && body.runs.length === 2, "the schedule's runs", 5_000);
    expect(listed.runs.map((run: { id: string }) => run.id).sort()).toEqual([now.body.id, fired.lastRunId].sort());
    expect(listed.total).toBe(2);
    expect((await call("GET", `/studio/v1/runs?cron=${encodeURIComponent(other.body.id)}`)).body.runs).toEqual([]);
    expect((await call("GET", "/studio/v1/runs?cron=cron_unknown")).body).toEqual({ runs: [], total: 0, nextOffset: null });
    expect((await call("GET", "/studio/v1/runs?cron=")).status).toBe(400);
  }, 60_000);
});

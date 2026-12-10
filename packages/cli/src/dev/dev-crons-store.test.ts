// omega dev serves omega serve's cron and keyed store routes (the agent server's own implementations, mounted before
// Studio's routes behind omega dev's checks: loopback Host and Origin, and the project key). A real started omega dev
// with a real worker; the cron loop runs on an injected clock. Unit evidence on this machine, not a deployment.
import { cpSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { signInGuardInstalled, signInGuardNodeOption } from "../../../../scripts/lib/no-sign-in-guard.mjs";
import { parseStudioDevArgs, startStudioDev, type StudioDevHandle } from "./dev-command.js";

// The real worker refuses the test sign-in guard's Node-child preload: remove only that suffix for this file (as
// dev-getting-in.test.ts does) and restore the environment after it.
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

const START = "2026-11-12T10:00:30.000Z";
const CRON = { schedule: "* * * * *", entry: "k", input: { name: "dev" } };

function project(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-dev-crons-")));
  dirs.push(root);
  writeFileSync(path.join(root, "workflow.mjs"), "export const workflow = { id: 'k', name: 'K', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n");
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [{ id: "k", kind: "workflow", module: "./workflow.mjs", export: "workflow" }] }));
  return root;
}

interface Dev {
  readonly handle: StudioDevHandle;
  call(method: string, route: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: any }>;
}
async function dev(root: string, time: { now: number }): Promise<Dev> {
  // The cron loop's test clock, as omega serve's `crons` option takes it (a variable, so this file builds before the option exists).
  const options = { print: () => undefined, crons: { clock: () => time.now, tickMs: 25 } };
  const handle = await startStudioDev(parseStudioDevArgs(["--project", root, "--port", "0"], root), options);
  handles.push(handle);
  return {
    handle,
    call: async (method, route, body, headers = {}) => {
      const response = await fetch(handle.server.url + route, {
        method, headers: { authorization: `Bearer ${handle.key.key}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      const text = await response.text();
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { parsed = text; }
      return { status: response.status, body: parsed };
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

describe("omega dev serves crons and the keyed store", () => {
  it("creates a cron with the dev key and lists it", async () => {
    const served = await dev(project(), { now: Date.parse(START) });
    const created = await served.call("POST", "/studio/v1/crons", CRON);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ schedule: "* * * * *", entry: "k", threadId: null, paused: false });
    const listed = await served.call("GET", "/studio/v1/crons");
    expect(listed.status).toBe(200);
    expect(listed.body.crons.map((cron: { id: string }) => cron.id)).toEqual([created.body.id]);
  }, 60_000);

  it("answers cron count and search as omega serve does", async () => {
    const served = await dev(project(), { now: Date.parse(START) });
    const created = await served.call("POST", "/studio/v1/crons", CRON);
    expect(created.status).toBe(201);
    const count = await served.call("POST", "/studio/v1/crons/count", {});
    expect(count).toEqual({ status: 200, body: { count: 1 } });
    const search = await served.call("POST", "/studio/v1/crons/search", {});
    expect(search.status).toBe(200);
    expect(JSON.stringify(search.body)).toContain(created.body.id);
  }, 60_000);

  it("runs a cron now as a background run through Studio's run start", async () => {
    const served = await dev(project(), { now: Date.parse(START) });
    const created = await served.call("POST", "/studio/v1/crons", CRON);
    const started = await served.call("POST", `/studio/v1/crons/${created.body.id}/run`, undefined, { "idempotency-key": "dev-run-now" });
    expect(started.status).toBe(202);
    expect(started.body.id).toEqual(expect.any(String));
    const runs = await served.call("GET", "/studio/v1/runs");
    expect(runs.body.runs.map((run: { id: string }) => run.id)).toContain(started.body.id);
  }, 60_000);

  it("fires a scheduled cron once on the injected clock", async () => {
    const time = { now: Date.parse(START) };
    const served = await dev(project(), time);
    const created = await served.call("POST", "/studio/v1/crons", CRON);
    time.now = Date.parse("2026-11-12T10:01:05.000Z");
    const view = await until(async () => (await served.call("GET", `/studio/v1/crons/${created.body.id}`)).body,
      (body) => typeof body.lastRunId === "string", "a dev cron firing");
    await new Promise((resolve) => setTimeout(resolve, 200));
    const runs = (await served.call("GET", "/studio/v1/runs")).body.runs as Array<{ id: string }>;
    expect(runs.map((run) => run.id)).toEqual([view.lastRunId]);
  }, 60_000);

  it("round-trips a keyed store item and lists its namespace", async () => {
    const served = await dev(project(), { now: Date.parse(START) });
    const put = await served.call("PUT", "/studio/v1/store/items", { namespace: ["prefs"], key: "theme", value: { dark: true } });
    expect(put.status).toBe(200);
    const read = await served.call("GET", `/studio/v1/store/items?${new URLSearchParams({ namespace: JSON.stringify(["prefs"]), key: "theme" })}`);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ namespace: ["prefs"], key: "theme", value: { dark: true } });
    const namespaces = await served.call("POST", "/studio/v1/store/namespaces", {});
    expect(namespaces.status).toBe(200);
    expect(JSON.stringify(namespaces.body)).toContain("prefs");
  }, 60_000);

  it("refuses cron and store requests without the dev key or from a foreign origin, as every dev route is", async () => {
    const served = await dev(project(), { now: Date.parse(START) });
    expect((await served.call("POST", "/studio/v1/crons", CRON)).status).toBe(201);
    for (const route of ["/studio/v1/crons", `/studio/v1/store/items?${new URLSearchParams({ namespace: "[\"prefs\"]", key: "theme" })}`]) {
      const anonymous = await fetch(served.handle.server.url + route);
      expect(anonymous.status, route).toBe(401);
      const foreign = await served.call("GET", route, undefined, { origin: "https://elsewhere.example" });
      expect(foreign.status, route).toBe(403);
    }
    const unkeyedWrite = await fetch(served.handle.server.url + "/studio/v1/crons", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(CRON) });
    expect(unkeyedWrite.status).toBe(401);
    expect((await served.call("GET", "/studio/v1/crons")).body.crons).toHaveLength(1);
  }, 60_000);

  it("stops the cron loop when omega dev closes: nothing fires after close", async () => {
    const root = project();
    const time = { now: Date.parse(START) };
    const served = await dev(root, time);
    expect((await served.call("POST", "/studio/v1/crons", CRON)).status).toBe(201);
    await served.handle.close();
    time.now = Date.parse("2026-11-12T10:01:05.000Z");
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Started again before the next firing time: whatever runs the store holds were started before this start.
    const again = await dev(root, { now: Date.parse(START) });
    const crons = (await again.call("GET", "/studio/v1/crons")).body.crons as Array<{ lastRunId?: string | null }>;
    expect(crons).toHaveLength(1);
    expect(crons[0]!.lastRunId ?? null).toBeNull();
    expect((await again.call("GET", "/studio/v1/runs")).body.runs).toEqual([]);
  }, 60_000);
});

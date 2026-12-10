// Cron creation and dispatch against real SQLite and Studio HTTP admission; no worker or Python process.
// The bridge-marked fixture is a deterministic input/output envelope, not an installed LangGraph runtime.
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { startStudioServer, StudioDevStore, type StudioProject } from "@omega/studio";
import { parseStudioCronSchedule } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serveCronFire, serveCrons } from "./crons.js";
import type { ServeMountContext } from "./mounts/types.js";

const AT = "2026-11-12T10:00:30.000Z";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); }
});

async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-cron-entry-defaults-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const workflow = {
    id: "native", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [{ id: "input", kind: "input" as const }, { id: "final", kind: "output" as const }],
    edges: [{ id: "edge", source: "input", target: "final" }]
  };
  const bridge = { ...workflow, id: "counter", metadata: { studioAdapter: "bridge" } };
  const project: StudioProject = {
    name: "cron-entry-defaults", root: dir, source: "manifest", secretValues: [],
    entries: [
      { id: "native", kind: "workflow", label: "Native", source: { module: "./native.ts", export: "workflow" },
        body: { workflow, agents: [], tools: [], fixture: { workflow } } },
      { id: "counter", kind: "bridge", framework: "langgraph", label: "Counter", source: { module: "./graph.py", export: "agent" },
        body: { workflow: bridge, agents: [], tools: [], fixture: { workflow: bridge } } }
    ]
  };
  const server = await startStudioServer({ project, devStore, defaultMultitaskStrategy: "enqueue" });
  cleanups.push(() => server.close());
  const upstream = { host: server.host, port: server.port, token: server.token };
  const crons = serveCrons({
    devStore, project: () => project, upstream, clock: () => Date.parse(AT), checkRun: true,
    runEvents: false, tokenDigest: `sha256:${"ab".repeat(32)}`
  });
  cleanups.push(() => crons.stop());
  const create = async (threadId: string, body: unknown) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {}, rawHeaders: [] }) as unknown as IncomingMessage;
    let answer: { status: number; body: any } | undefined;
    await crons.mount.handle({
      req, res: { headersSent: false, destroyed: false }, method: "POST",
      pathname: `/studio/v1/threads/${threadId}/crons`, cors: {}, principal: { kind: "user", id: "cron-test" },
      sendJson: (status: number, result: unknown) => { answer = { status, body: result }; },
      sendError: (status: number, code: string, message: string) => { answer = { status, body: { error: { code, message } } }; }
    } as unknown as ServeMountContext);
    expect(answer).toBeDefined();
    return answer!;
  };
  const thread = (entryId: string | null) => devStore.threads.create({
    id: "thread_selected", entryId, name: "selected", metadata: {}, createdAt: AT, updatedAt: AT
  });
  const busy = (threadId: string, entryId: string) => {
    devStore.sqlite.prepare(`INSERT INTO studio_runs
      (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json)
      VALUES ('run_busy', ?, 'running', 1, '', ?, ?, ?, '{}', '{}', '[]', '[]')`).run(entryId, AT, AT, AT);
    devStore.threads.link({ runId: "run_busy", threadId, entryId, createdAt: AT });
  };
  const fire = (id: string) => serveCronFire(upstream)({
    cron: crons.store.get(id)!, scheduledAt: AT, idempotencyKey: `cron-entry-defaults.${id}`
  });
  const readRun = async (id: string) => {
    const response = await fetch(`${server.url}/studio/v1/runs/${id}`, { headers: { authorization: `Bearer ${server.token}` } });
    expect(response.status).toBe(200);
    return response.json();
  };
  return { crons, devStore, create, thread, busy, fire, readRun };
}

describe("cron entry and admission defaults", () => {
  it("pins the native default for an unbound selected thread before a later bridge binding", async () => {
    const f = await fixture();
    const thread = f.thread(null);
    const created = await f.create(thread.id, { schedule: "@hourly", input: {} });
    expect(created.status).toBe(201);
    const saved = f.crons.store.get(created.body.id)!;
    expect(saved.entryId).toBe("native");
    expect(saved.request).toEqual({ input: {}, entry: "native" });
    expect(f.devStore.threads.get(thread.id)?.entryId).toBeNull();
    expect(f.devStore.threads.bindEntry(thread.id, "counter")).toBe(true);
    f.busy(thread.id, "counter");
    // Refuse the changed binding, rather than silently running/queueing a bridge with native defaults.
    expect(await f.fire(saved.id)).toEqual({ skipped: "invalid_request" });
    expect(f.devStore.threads.runsOf(thread.id)).toEqual(["run_busy"]);
    expect(f.crons.store.get(saved.id)!.request).toEqual(saved.request);
  });

  it.each([200_000, 200_001])("checks the %s-byte dispatch after inserting the bridge default, before storage", async bytes => {
    const f = await fixture();
    const thread = f.thread("counter");
    const overhead = Buffer.byteLength(JSON.stringify({ multitaskStrategy: "reject", input: { pad: "é" } }), "utf8");
    const input = { pad: "é" + "x".repeat(bytes - overhead) };
    const body = { schedule: "@hourly", input };
    expect(Buffer.byteLength(JSON.stringify(body), "utf8")).toBeLessThanOrEqual(200_000);
    expect(Buffer.byteLength(JSON.stringify({ multitaskStrategy: "reject", input }), "utf8")).toBe(bytes);
    const create = vi.spyOn(f.crons.store, "create");
    const response = await f.create(thread.id, body);
    if (bytes > 200_000) {
      expect(response).toMatchObject({ status: 413, body: { error: { code: "body_too_large" } } });
      expect(create).not.toHaveBeenCalled();
      expect(f.crons.store.list()).toEqual([]);
    } else {
      expect(response.status).toBe(201);
      expect(create).toHaveBeenCalledTimes(1);
      expect(Buffer.byteLength(JSON.stringify(f.crons.store.get(response.body.id)!.request), "utf8")).toBe(bytes);
      expect(await f.fire(response.body.id)).toMatchObject({ runId: expect.any(String) });
    }
  });

  it("a newly created native cron keeps the server's enqueue default on a busy thread", async () => {
    const f = await fixture();
    const thread = f.thread("native");
    f.busy(thread.id, "native");
    const created = await f.create(thread.id, { schedule: "@hourly", input: {} });
    expect(created.status).toBe(201);
    expect(f.crons.store.get(created.body.id)!.request).not.toHaveProperty("multitaskStrategy");
    const result = await f.fire(created.body.id);
    expect(result).toMatchObject({ runId: expect.any(String) });
    if (!("runId" in result)) throw new Error("Native cron was refused");
    expect(await f.readRun(result.runId)).toMatchObject({ status: "queued", policy: { multitaskStrategy: "enqueue" } });
  });

  it("an existing bridge cron without a stored strategy still enqueues on a busy thread", async () => {
    const f = await fixture();
    const thread = f.thread("counter");
    f.busy(thread.id, "counter");
    // A pre-change row: creation is deliberately bypassed, exactly as for a cron loaded from disk.
    const cron = f.crons.store.create({ threadId: thread.id, entryId: "counter", schedule: parseStudioCronSchedule("@hourly"),
      request: { input: {} }, createdBy: "sha256:abababababab" });
    const result = await f.fire(cron.id);
    expect(result).toMatchObject({ runId: expect.any(String) });
    if (!("runId" in result)) throw new Error("Existing bridge cron was refused");
    expect(await f.readRun(result.runId)).toMatchObject({ status: "queued", policy: { multitaskStrategy: "enqueue" } });
    expect(f.crons.store.get(cron.id)!.request).toEqual({ input: {} });
  });
});

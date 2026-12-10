import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const START = "2026-11-12T10:00:30.000Z";
const CRON = { schedule: "@hourly", entry: "greet", input: { name: "Ada" }, newThread: true };
const handles: AgentServerHandle[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function serve(extra: Partial<AgentServerOptions> = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-serve-cron-completion-"));
  dirs.push(dir);
  const token = mintServeToken();
  const time = { now: Date.parse(START) };
  const handle = await startAgentServer({
    projectPath: FIXTURE, port: 0, token, storePath: path.join(dir, "studio.sqlite"),
    crons: { clock: () => time.now, tickMs: 25 }, ...extra
  });
  handles.push(handle);
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(handle.url + route, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, body: await response.json() as any };
  };
  return { time, call };
}

async function until(read: () => Promise<boolean>, label: string) {
  const deadline = Date.now() + 20_000;
  while (!(await read())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("served cron completion policy", () => {
  it("deletes completed fresh threads through the existing thread-delete route", async () => {
    const { time, call } = await serve();
    const created = await call("POST", "/studio/v1/crons", { ...CRON, onRunCompleted: "delete" });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ newThread: true, onRunCompleted: "delete" });
    time.now = Date.parse("2026-11-12T11:00:05.000Z");
    await until(async () => typeof (await call("GET", `/studio/v1/crons/${created.body.id}`)).body.lastRunId === "string", "the delete-policy run");
    await until(async () => (await call("GET", "/studio/v1/threads")).body.threads.length === 0, "thread cleanup");
    // The established DELETE route removes the completed run along with its thread.
    expect((await call("GET", "/studio/v1/runs")).body.runs).toEqual([]);
    expect((await call("GET", `/studio/v1/crons/${created.body.id}`)).body.onRunCompleted).toBe("delete");
  });

  it("keeps explicit-keep and default fresh threads after their runs complete", async () => {
    const { time, call } = await serve();
    for (const policy of [{ onRunCompleted: "keep" }, {}]) {
      const created = await call("POST", "/studio/v1/crons", { ...CRON, ...policy });
      expect(created.status).toBe(201);
    }
    time.now = Date.parse("2026-11-12T11:00:05.000Z");
    await until(async () => {
      const runs = (await call("GET", "/studio/v1/runs")).body.runs;
      return runs.length === 2 && runs.every((run: { status: string }) => run.status === "succeeded");
    }, "both kept runs to complete");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await call("GET", "/studio/v1/threads")).body.threads).toHaveLength(2);
    expect((await call("GET", "/studio/v1/runs")).body.runs).toHaveLength(2);
  });

  it("requires threads delete permission only when delegating delete cleanup", async () => {
    const asked: string[] = [];
    const { call } = await serve({ auth: { threads: (request) => {
      asked.push(request.action);
      return request.action === "delete" ? { allow: false, status: 403, reason: "Thread deletion denied." } : { allow: true };
    } } });
    const refused = await call("POST", "/studio/v1/crons", { ...CRON, onRunCompleted: "delete" });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({ code: "forbidden", message: "Thread deletion denied." });
    expect(asked).toContain("delete");
    expect((await call("GET", "/studio/v1/crons")).body.crons).toEqual([]);
    asked.length = 0;
    expect((await call("POST", "/studio/v1/crons", { ...CRON, onRunCompleted: "keep" })).status).toBe(201);
    expect(asked).not.toContain("delete");
  });
});

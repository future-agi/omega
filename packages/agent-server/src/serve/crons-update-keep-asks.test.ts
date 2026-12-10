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
  const dir = await mkdtemp(path.join(tmpdir(), "omega-serve-cron-update-asks-"));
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

describe("the asks of a cron update that changes onRunCompleted", () => {
  it("asks threads delete only when the patched value is delete", async () => {
    const asked: string[] = [];
    const denied = { delete: false };
    const { call } = await serve({ auth: { threads: (request) => {
      asked.push(request.action);
      return request.action === "delete" && denied.delete ? { allow: false, status: 403, reason: "Thread deletion denied." } : { allow: true };
    } } });
    const created = await call("POST", "/studio/v1/crons", { ...CRON, onRunCompleted: "delete" });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    denied.delete = true;
    asked.length = 0;
    // Turning deletion off needs no right to delete threads.
    const kept = await call("PATCH", `/studio/v1/crons/${id}`, { onRunCompleted: "keep" });
    expect(kept.status).toBe(200);
    expect(kept.body.onRunCompleted).toBe("keep");
    expect(asked).not.toContain("delete");
    // Turning it on asks, and a caller denied the right is refused with the cron unchanged.
    const refused = await call("PATCH", `/studio/v1/crons/${id}`, { onRunCompleted: "delete" });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({ code: "forbidden", message: "Thread deletion denied." });
    expect((await call("GET", `/studio/v1/crons/${id}`)).body.onRunCompleted).toBe("keep");
    // A patch that leaves a saved delete in place still asks.
    denied.delete = false;
    expect((await call("PATCH", `/studio/v1/crons/${id}`, { onRunCompleted: "delete" })).status).toBe(200);
    denied.delete = true;
    expect((await call("PATCH", `/studio/v1/crons/${id}`, { input: { name: "Grace" } })).status).toBe(403);
  });
});

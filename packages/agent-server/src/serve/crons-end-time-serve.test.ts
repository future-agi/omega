// A cron with an endTime through `omega serve` (front server, Studio, worker and SQLite store; the loop's clock is the test's):
// it fires at each slot before endTime, then has no next run and fires no more. The same server answers search and count by
// assistantId (the entry the cron runs) and a select that adds metadata. Loopback only; the model is the keyless fixture.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
let dir: string;
beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-crons-end-time-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
const handles: AgentServerHandle[] = [];
afterEach(async () => { for (const handle of handles.splice(0)) await handle.close().catch(() => undefined); });

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

it("fires before endTime and stops after it; search and count find the cron by its entry as assistantId", async () => {
  const time = { now: Date.parse("2026-11-12T10:00:30.000Z") };
  const token = mintServeToken();
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath: path.join(dir, "end-time.sqlite"), graceMs: 100, crons: { clock: () => time.now, tickMs: 25 } });
  handles.push(handle);
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(handle.url + route, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  // Slots at 10:01 and 10:02 fall before the end time; 10:03 does not.
  const created = await call("POST", "/studio/v1/crons", { schedule: "* * * * *", entry: "greet", input: { name: "Ada" }, metadata: { team: "ops" }, endTime: "2026-11-12T10:02:30Z" });
  expect(created.status).toBe(201);
  expect(created.body).toMatchObject({ endTime: "2026-11-12T10:02:30.000Z", nextRunAt: "2026-11-12T10:01:00.000Z" });
  const id = created.body.id as string;
  const read = () => call("GET", `/studio/v1/crons/${id}`);

  time.now = Date.parse("2026-11-12T10:01:05.000Z");
  const first = await until(read, (r) => r.body.lastRunAt === "2026-11-12T10:01:00.000Z" && r.body.lastRunId !== null, "the 10:01 firing");
  expect(first.body.nextRunAt).toBe("2026-11-12T10:02:00.000Z");
  time.now = Date.parse("2026-11-12T10:02:05.000Z");
  const last = await until(read, (r) => r.body.lastRunAt === "2026-11-12T10:02:00.000Z", "the 10:02 firing");
  expect(last.body.nextRunAt).toBeNull();
  expect(last.body.paused).toBe(false);

  // Well past the end time: nothing more fires.
  time.now = Date.parse("2026-11-12T10:05:00.000Z");
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect((await read()).body).toMatchObject({ lastRunAt: "2026-11-12T10:02:00.000Z", nextRunAt: null });

  const found = await call("POST", "/studio/v1/crons/search", { assistantId: "greet", select: ["schedule", "endTime", "metadata"] });
  expect(found.body.crons).toEqual([{ id, schedule: "* * * * *", endTime: "2026-11-12T10:02:30.000Z", metadata: { team: "ops" } }]);
  expect((await call("POST", "/studio/v1/crons/count", { assistantId: "greet" })).body.count).toBe(1);
  expect((await call("POST", "/studio/v1/crons/count", { assistantId: "wait" })).body.count).toBe(0);
}, 90_000);

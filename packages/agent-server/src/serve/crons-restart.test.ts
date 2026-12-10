// A cron's run that is still executing when the server stops, through `omega serve` (front server, Studio, worker and SQLite
// store), and a second server on the same store. The run ends interrupted by the shutdown and keeps its last checkpoint; a
// start of the server does not resume it by itself (the Continue API does). The firing stays a started firing that names the
// run, the cron's last run is that run, and the next scheduled time fires a new run as usual. The loop's clock is the test's.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
let dir: string;
beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-crons-restart-")); });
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

describe("a cron's run held while the server restarts", () => {
  it("ends interrupted and is not resumed by the next start; the firing names it and the next slot fires a new run", async () => {
    const time = { now: Date.parse("2026-11-12T10:00:30.000Z") };
    const token = mintServeToken();
    const store = path.join(dir, "restart.sqlite");
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const open = async () => {
      const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath: store, graceMs: 100, crons: { clock: () => time.now, tickMs: 25 } });
      handles.push(handle);
      const call = async (method: string, route: string, body?: unknown) => {
        const response = await fetch(handle.url + route, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        return { status: response.status, body: await response.json() as any };
      };
      return { handle, call };
    };
    const first = await open();
    const created = await first.call("POST", "/studio/v1/crons", { schedule: "* * * * *", entry: "wait", input: {} });
    expect(created.status).toBe(201);
    time.now = Date.parse("2026-11-12T10:01:05.000Z");
    const fired = await until(() => first.call("GET", `/studio/v1/crons/${created.body.id}`), (r) => r.body.lastRunId !== null, "the first firing");
    const heldRun: string = fired.body.lastRunId;
    // The run is still inside its 1.5 s step when the server stops.
    await first.handle.close();
    handles.splice(handles.indexOf(first.handle), 1);

    time.now = Date.parse("2026-11-12T10:01:20.000Z");
    const second = await open();
    // Not resumed by itself: it stays interrupted while the server runs, and the cron still names it.
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect((await second.call("GET", `/studio/v1/runs/${heldRun}`)).body.status).toBe("interrupted");
    expect((await second.call("GET", `/studio/v1/crons/${created.body.id}`)).body).toMatchObject({ lastRunId: heldRun, lastRunAt: "2026-11-12T10:01:00.000Z", lastSkippedAt: null });
    // The next slot fires a new run.
    time.now = Date.parse("2026-11-12T10:02:05.000Z");
    const next = await until(() => second.call("GET", `/studio/v1/crons/${created.body.id}`), (r) => r.body.lastRunId !== heldRun, "the next firing");
    expect(next.body.lastRunAt).toBe("2026-11-12T10:02:00.000Z");
    // The interrupted run is continued through the Continue API, as for any run.
    expect((await second.call("POST", `/studio/v1/runs/${heldRun}/continue`, {})).body).toMatchObject({ id: heldRun, status: "succeeded" });
  }, 90_000);
});

describe("two servers on one store, one of them restarting mid-claim", () => {
  it("settles its own earlier process's unstarted claim at once and leaves the other server's claim alone", async () => {
    const { StudioDevStore, StudioCronStore } = await import("@omega/studio");
    const { parseStudioCronSchedule, studioCronCreatedBy } = await import("@omega/studio-protocol");
    const file = path.join(dir, "claimants.sqlite");
    const store = await StudioDevStore.open({ location: file });
    try {
      const time = { now: Date.parse("2026-11-12T09:59:30.000Z") };
      const stamp = (server: string, process: string) => new StudioCronStore(store.sqlite, () => time.now, undefined, undefined, { server, process });
      const a1 = stamp("dep@1", "p1"), b1 = stamp("dep@2", "p1");
      const make = () => a1.create({ threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("@hourly"), request: { entry: "greet", input: { name: "Ada" } },
        createdBy: studioCronCreatedBy(`sha256:${"ef".repeat(32)}`) });
      const rowA = make(), rowB = make();
      time.now = Date.parse("2026-11-12T10:00:05.000Z");
      expect(a1.claim(a1.get(rowA.id)!, Date.parse("2026-11-12T11:00:00.000Z"))).toBeDefined();
      expect(b1.claim(b1.get(rowB.id)!, Date.parse("2026-11-12T11:00:00.000Z"))).toBeDefined();
      // Server dep@1 starts again as a new process, one minute later.
      time.now = Date.parse("2026-11-12T10:01:10.000Z");
      stamp("dep@1", "p2").settlePreviousIncarnations();
      expect(a1.firings(rowA.id)[0]).toMatchObject({ state: "skipped", reason: "not_started" });
      expect(a1.firings(rowB.id)[0]).toMatchObject({ state: "claimed" });
    } finally { store.close(); }
  });

  it("a deployed server names itself by its deployment name and revision, so its restart settles its own claim", async () => {
    const stamped = { ...process.env, OMEGA_DEPLOY_NAME: "claimant-dep", OMEGA_DEPLOY_REVISION: "3" };
    const time = { now: Date.parse("2026-11-12T10:00:30.000Z") };
    const token = mintServeToken();
    const store = path.join(dir, "claimant-restart.sqlite");
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const first = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath: store, env: stamped, crons: { clock: () => time.now, tickMs: 25 } });
    handles.push(first);
    const created = await (await fetch(`${first.url}/studio/v1/crons`, { method: "POST", headers, body: JSON.stringify({ schedule: "@hourly", entry: "greet", input: { name: "Ada" } }) })).json() as { id: string };
    await first.close();
    handles.splice(handles.indexOf(first), 1);
    // A claim the first process made and did not start, as if it stopped between the two.
    const { StudioDevStore, StudioCronStore } = await import("@omega/studio");
    const db = await StudioDevStore.open({ location: store });
    try {
      const crons = new StudioCronStore(db.sqlite, () => time.now, undefined, undefined, { server: "claimant-dep@3", process: "earlier-process" });
      time.now = Date.parse("2026-11-12T11:00:05.000Z");
      expect(crons.claim(crons.get(created.id)!, Date.parse("2026-11-12T12:00:00.000Z"))).toBeDefined();
    } finally { db.close(); }
    time.now = Date.parse("2026-11-12T11:01:00.000Z");
    const second = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath: store, env: stamped, crons: { clock: () => time.now, tickMs: 25 } });
    handles.push(second);
    const view = await until(async () => (await (await fetch(`${second.url}/studio/v1/crons/${created.id}`, { headers })).json() as any),
      (body) => body.lastSkippedAt !== null, "the earlier claim settled as skipped");
    expect(view).toMatchObject({ lastSkippedAt: "2026-11-12T11:00:00.000Z", lastRunId: null });
  }, 60_000);
});

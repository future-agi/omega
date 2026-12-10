// A replica that stalls past the liveness window has its claim settled by another replica; when it resumes and its run starts, the
// firing shows that run. Clocks that disagree by more than the window move a claim early or late, as the docs state.
// A real SQLite file and a set clock; no server, no model.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseStudioCronSchedule, studioCronCreatedBy } from "@omega/studio-protocol";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioCronScheduler, StudioCronStore, type StudioCronRow } from "./crons.js";

const BY = studioCronCreatedBy(`sha256:${"ef".repeat(32)}`);
const stores: StudioDevStore[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open(file: string | undefined, start: string, claimant: { server: string; process: string }) {
  let location = file;
  if (location === undefined) {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-crons-late-"));
    dirs.push(dir);
    location = path.join(dir, "studio.sqlite");
  }
  const store = await StudioDevStore.open({ location });
  stores.push(store);
  const state = { now: Date.parse(start) };
  const crons = new StudioCronStore(store.sqlite, () => state.now, undefined, undefined, claimant);
  return { file: location, crons, set: (iso: string) => { state.now = Date.parse(iso); }, read: () => state.now };
}
const add = (crons: StudioCronStore): StudioCronRow => crons.create({
  threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("@hourly"), request: { entry: "greet", input: { name: "x" } } as never, createdBy: BY
});
const scheduler = (crons: StudioCronStore, read: () => number) => new StudioCronScheduler({ store: crons, fire: async () => ({ runId: "x" }), clock: read, tickMs: 3_600_000 });
const SERVER = "app@1";

describe("a replica that stalled past the liveness window", () => {
  it("shows the run it starts after another replica settled its claim", async () => {
    const a = await open(undefined, "2026-11-12T09:59:30.000Z", { server: SERVER, process: "replica-a" });
    const row = add(a.crons);
    a.set("2026-11-12T10:00:05.000Z");
    a.crons.heartbeat();
    const firing = a.crons.claim(a.crons.get(row.id)!, Date.parse("2026-11-12T11:00:00.000Z"))!;
    expect(firing).toBeDefined();
    // Replica A stalls: no heartbeat for 31 seconds. Replica B starts and settles A's claim.
    const b = await open(a.file, "2026-11-12T10:00:36.000Z", { server: SERVER, process: "replica-b" });
    scheduler(b.crons, b.read).start();
    expect(b.crons.firings(row.id)[0]).toMatchObject({ state: "skipped", reason: "not_started", runId: null });
    // Replica A resumes and its run start completes: the one start it made is recorded, and no second start is made.
    a.set("2026-11-12T10:00:37.000Z");
    a.crons.settle(row.id, firing.scheduledAt, { runId: "run-late" });
    expect(a.crons.firings(row.id)).toEqual([expect.objectContaining({ state: "started", reason: "late_start", runId: "run-late" })]);
    expect(a.crons.get(row.id)).toMatchObject({ lastRunId: "run-late", lastRunAt: firing.scheduledAt });
  });

  it("leaves a firing that another pass already started as it is", async () => {
    const a = await open(undefined, "2026-11-12T09:59:30.000Z", { server: SERVER, process: "replica-a" });
    const row = add(a.crons);
    a.set("2026-11-12T10:00:05.000Z");
    const firing = a.crons.claim(a.crons.get(row.id)!, Date.parse("2026-11-12T11:00:00.000Z"))!;
    a.crons.settle(row.id, firing.scheduledAt, { runId: "run-first" });
    a.crons.settle(row.id, firing.scheduledAt, { runId: "run-second" });
    expect(a.crons.firings(row.id)[0]).toMatchObject({ state: "started", reason: null, runId: "run-first" });
  });

  it("leaves a firing skipped for another reason as it is", async () => {
    const a = await open(undefined, "2026-11-12T09:59:30.000Z", { server: SERVER, process: "replica-a" });
    const row = add(a.crons);
    a.set("2026-11-12T10:00:05.000Z");
    const firing = a.crons.claim(a.crons.get(row.id)!, Date.parse("2026-11-12T11:00:00.000Z"))!;
    a.crons.settle(row.id, firing.scheduledAt, { skipped: "thread_busy" });
    a.crons.settle(row.id, firing.scheduledAt, { runId: "run-x" });
    expect(a.crons.firings(row.id)[0]).toMatchObject({ state: "skipped", reason: "thread_busy", runId: null });
  });
});

describe("replicas whose clocks disagree", () => {
  // A heartbeat is written with the writing replica's clock and compared with the reading replica's, so the 30 second liveness window
  // holds only while the clocks agree to within it.
  it("a replica whose clock is 31 seconds ahead settles a claim of a replica that is still running", async () => {
    const a = await open(undefined, "2026-11-12T09:59:30.000Z", { server: SERVER, process: "replica-a" });
    const row = add(a.crons);
    a.set("2026-11-12T10:00:05.000Z");
    a.crons.heartbeat();
    expect(a.crons.claim(a.crons.get(row.id)!, Date.parse("2026-11-12T11:00:00.000Z"))).toBeDefined();
    // The same instant on replica B's clock, which is 31 seconds fast, reads replica A's heartbeat as 31 seconds old.
    const b = await open(a.file, "2026-11-12T10:00:36.000Z", { server: SERVER, process: "replica-b" });
    scheduler(b.crons, b.read).start();
    expect(b.crons.firings(row.id)[0]).toMatchObject({ state: "skipped", reason: "not_started" });
  });

  it("a replica whose clock is 40 seconds behind settles the claim of a replica that stopped at 30 seconds plus the skew, not at the ten minute sweep", async () => {
    const a = await open(undefined, "2026-11-12T09:59:30.000Z", { server: SERVER, process: "replica-a" });
    const row = add(a.crons);
    a.set("2026-11-12T10:00:05.000Z");
    a.crons.heartbeat();
    expect(a.crons.claim(a.crons.get(row.id)!, Date.parse("2026-11-12T11:00:00.000Z"))).toBeDefined();
    // Replica A stopped at 10:00:05. Replica D starts 60 seconds later by true time, on a clock 40 seconds slow: it reads 10:00:25,
    // so it sees A's heartbeat as 20 seconds old.
    const d = await open(a.file, "2026-11-12T10:00:25.000Z", { server: SERVER, process: "replica-d" });
    const sweep = scheduler(d.crons, d.read);
    sweep.start();
    expect(d.crons.firings(row.id)[0]).toMatchObject({ state: "claimed", runId: null });
    // D's slow clock ticks forward. A heartbeat younger than 30 seconds on that clock still counts as running.
    d.set("2026-11-12T10:00:34.999Z");
    sweep.tick();
    expect(d.crons.firings(row.id)[0]).toMatchObject({ state: "claimed", runId: null });
    // At 30 seconds on D's clock, which is 70 seconds after A stopped by true time (30 seconds plus the 40 second skew), the claim is
    // settled, long before the ten minute sweep.
    d.set("2026-11-12T10:00:35.000Z");
    sweep.tick();
    expect(d.crons.firings(row.id)[0]).toMatchObject({ state: "skipped", reason: "not_started" });
  });
});

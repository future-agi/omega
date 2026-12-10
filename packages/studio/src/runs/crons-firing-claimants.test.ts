// Crons, through the dev store's own API (a real SQLite file, a set clock, a recorded start; no server, no model):
// a firing claimed right before a pause or an update starts from the cron as it is now; a cron created paused reports no skipped
// firing for the slots before it was first enabled; each server process stamps its claims, and a server that starts again
// settles only the claims its own earlier processes made. The first two sections hold `claim` open the way another writer
// does: a second connection pauses or updates the cron between the claim and the start.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseStudioCronSchedule, studioCronCreatedBy } from "@omega/studio-protocol";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioCronScheduler, StudioCronStore, studioCronView, type StudioCronFiring, type StudioCronRow } from "./crons.js";

const BY = studioCronCreatedBy(`sha256:${"cd".repeat(32)}`);
const stores: StudioDevStore[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function location(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-crons-firing-claimants-"));
  dirs.push(dir);
  return path.join(dir, "studio.sqlite");
}

async function setup(start = "2026-11-12T10:00:30.000Z", at?: string, claimant?: { server: string; process: string }) {
  const file = at ?? await location();
  const store = await StudioDevStore.open({ location: file });
  stores.push(store);
  const state = { now: Date.parse(start) };
  const clockOf = () => state.now;
  const crons = new StudioCronStore(store.sqlite, clockOf, undefined, undefined, claimant);
  return { file, store, crons, time: { set: (iso: string) => { state.now = Date.parse(iso); }, read: clockOf } };
}

function add(crons: StudioCronStore, schedule = "* * * * *", paused = false): StudioCronRow {
  return crons.create({
    threadId: null, entryId: "greet", schedule: parseStudioCronSchedule(schedule), request: { entry: "greet", input: { name: "before" } }, createdBy: BY,
    ...(paused ? { paused: true } : {})
  });
}

/** A scheduler whose store lets `between` run after the claim and before the start, as another server's write would. */
function schedulerWith(crons: StudioCronStore, time: { read: () => number }, between: (firing: StudioCronFiring) => void, fired: StudioCronFiring[]) {
  const claim = crons.claim.bind(crons);
  crons.claim = (row, next) => {
    const firing = claim(row, next);
    if (firing !== undefined) between(firing);
    return firing;
  };
  return new StudioCronScheduler({ store: crons, fire: async (firing) => { fired.push(firing); return { runId: `run-${fired.length}` }; }, clock: time.read });
}

describe("a firing claimed right before a pause or an update", () => {
  it("is skipped as paused when the cron is paused after the claim, and no run starts", async () => {
    const { crons, time } = await setup();
    const row = add(crons);
    const fired: StudioCronFiring[] = [];
    const scheduler = schedulerWith(crons, time, () => { crons.setPaused(row.id, true); }, fired);
    time.set("2026-11-12T10:01:05.000Z");
    scheduler.tick();
    await scheduler.idle();
    expect(fired).toEqual([]);
    expect(crons.firings(row.id)).toEqual([expect.objectContaining({ scheduledAt: "2026-11-12T10:01:00.000Z", state: "skipped", reason: "paused" })]);
    expect(studioCronView(crons.get(row.id)!)).toMatchObject({ paused: true, lastRunAt: null, lastRunId: null });
  });

  it("starts with the request the cron holds now when it is updated after the claim", async () => {
    const { crons, time } = await setup();
    const row = add(crons);
    const fired: StudioCronFiring[] = [];
    const scheduler = schedulerWith(crons, time, () => { crons.update(row.id, { input: { name: "after" } }); }, fired);
    time.set("2026-11-12T10:01:05.000Z");
    scheduler.tick();
    await scheduler.idle();
    expect(fired).toHaveLength(1);
    expect(fired[0]!.cron.request).toMatchObject({ input: { name: "after" } });
    expect(crons.firings(row.id)[0]).toMatchObject({ state: "started", runId: "run-1" });
  });

  it("is skipped as cron_deleted when the cron is deleted after the claim", async () => {
    const { crons, time } = await setup();
    const row = add(crons);
    const fired: StudioCronFiring[] = [];
    const scheduler = schedulerWith(crons, time, () => { crons.delete(row.id); }, fired);
    time.set("2026-11-12T10:01:05.000Z");
    scheduler.tick();
    await scheduler.idle();
    expect(fired).toEqual([]);
  });
});

describe("a cron created paused", () => {
  it("reports no skipped firing for slots before it was first enabled", async () => {
    const { crons, time } = await setup();
    const row = add(crons, "* * * * *", true);
    time.set("2026-11-12T10:10:10.000Z");
    expect(studioCronView(crons.setPaused(row.id, false)!)).toMatchObject({ paused: false, lastSkippedAt: null, nextRunAt: "2026-11-12T10:11:00.000Z" });
  });

  it("reports the slots a later pause missed, as for any cron", async () => {
    const { crons, time } = await setup();
    const row = add(crons, "* * * * *", true);
    time.set("2026-11-12T10:10:10.000Z");
    crons.setPaused(row.id, false);
    crons.setPaused(row.id, true);
    time.set("2026-11-12T10:15:10.000Z");
    expect(studioCronView(crons.setPaused(row.id, false)!)).toMatchObject({ lastSkippedAt: "2026-11-12T10:15:00.000Z" });
  });
});

describe("each server process stamps its claims", () => {
  it("a server that starts again settles its own earlier process's claim at once and leaves another server's claim alone", async () => {
    const a1 = await setup("2026-11-12T09:59:30.000Z", undefined, { server: "server-a", process: "p1" });
    const b1 = await setup("2026-11-12T09:59:30.000Z", a1.file, { server: "server-b", process: "p1" });
    const rowA = add(a1.crons, "@hourly");
    const rowB = add(a1.crons, "@hourly");
    a1.time.set("2026-11-12T10:00:05.000Z");
    b1.time.set("2026-11-12T10:00:05.000Z");
    // Each server claims one cron's firing, and neither starts a run: both stop between the claim and the start.
    expect(a1.crons.claim(a1.crons.get(rowA.id)!, Date.parse("2026-11-12T11:00:00.000Z"))).toBeDefined();
    expect(b1.crons.claim(b1.crons.get(rowB.id)!, Date.parse("2026-11-12T11:00:00.000Z"))).toBeDefined();
    // Server A starts again as a new process, a minute later: well inside the ten-minute window.
    a1.store.close();
    const a2 = await setup("2026-11-12T10:01:10.000Z", a1.file, { server: "server-a", process: "p2" });
    a2.crons.settlePreviousIncarnations();
    expect(a2.crons.firings(rowA.id)[0]).toMatchObject({ state: "skipped", reason: "not_started" });
    expect(a2.crons.firings(rowB.id)[0]).toMatchObject({ state: "claimed", runId: null });
    // The other server's claim keeps the ten-minute window.
    a2.time.set("2026-11-12T10:12:00.000Z");
    new StudioCronScheduler({ store: a2.crons, fire: async () => ({ runId: "x" }), clock: a2.time.read }).tick();
    expect(a2.crons.firings(rowB.id)[0]).toMatchObject({ state: "skipped", reason: "not_started" });
  });

  it("starting the scheduler settles the server's own earlier claims", async () => {
    const first = await setup("2026-11-12T09:59:30.000Z", undefined, { server: "server-a", process: "p1" });
    const row = add(first.crons, "@hourly");
    first.time.set("2026-11-12T10:00:05.000Z");
    first.crons.claim(row, Date.parse("2026-11-12T11:00:00.000Z"));
    first.store.close();
    const second = await setup("2026-11-12T10:00:20.000Z", first.file, { server: "server-a", process: "p2" });
    const scheduler = new StudioCronScheduler({ store: second.crons, fire: async () => ({ runId: "x" }), clock: second.time.read, tickMs: 3_600_000 });
    scheduler.start();
    await scheduler.stop();
    expect(second.crons.firings(row.id)[0]).toMatchObject({ state: "skipped", reason: "not_started" });
  });

  it("a claim made by the same process is not settled by it", async () => {
    const { crons, time } = await setup("2026-11-12T09:59:30.000Z", undefined, { server: "server-a", process: "p1" });
    const row = add(crons, "@hourly");
    time.set("2026-11-12T10:00:05.000Z");
    crons.claim(row, Date.parse("2026-11-12T11:00:00.000Z"));
    crons.settlePreviousIncarnations();
    expect(crons.firings(row.id)[0]).toMatchObject({ state: "claimed" });
  });
});

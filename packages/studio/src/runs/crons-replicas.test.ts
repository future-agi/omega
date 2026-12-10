// Two live replicas of one server revision on one store, and the end of a cron's schedule: a replica that starts settles the claims of
// processes that stopped, not the claims of a replica that is still running; the claimant's server part is matched exactly; and a
// skipped firing is never later than the cron's end time. A real SQLite file and a set clock; no server, no model.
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

async function open(file: string | undefined, start: string, claimant?: { server: string; process: string }) {
  let location = file;
  if (location === undefined) {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-crons-replicas-"));
    dirs.push(dir);
    location = path.join(dir, "studio.sqlite");
  }
  const store = await StudioDevStore.open({ location });
  stores.push(store);
  const state = { now: Date.parse(start) };
  const crons = new StudioCronStore(store.sqlite, () => state.now, undefined, undefined, claimant);
  return { file: location, store, crons, set: (iso: string) => { state.now = Date.parse(iso); }, read: () => state.now };
}
const add = (crons: StudioCronStore, schedule: string, request: Record<string, unknown> = {}): StudioCronRow => crons.create({
  threadId: null, entryId: "greet", schedule: parseStudioCronSchedule(schedule), request: { entry: "greet", input: { name: "x" }, ...request } as never, createdBy: BY
});
const scheduler = (crons: StudioCronStore, read: () => number) => new StudioCronScheduler({ store: crons, fire: async () => ({ runId: "x" }), clock: read, tickMs: 3_600_000 });

describe("two live replicas of one server revision", () => {
  it("a replica that starts leaves the claim of a replica that is still running", async () => {
    const a = await open(undefined, "2026-11-12T09:59:30.000Z", { server: "app@1", process: "replica-a" });
    const row = add(a.crons, "@hourly");
    a.set("2026-11-12T10:00:05.000Z");
    const runningA = scheduler(a.crons, a.read);
    runningA.start();
    // Replica A holds a claim between the claim and the start of its run.
    expect(a.crons.claim(a.crons.get(row.id)!, Date.parse("2026-11-12T11:00:00.000Z"))).toBeDefined();
    const b = await open(a.file, "2026-11-12T10:00:10.000Z", { server: "app@1", process: "replica-b" });
    scheduler(b.crons, b.read).start();
    expect(b.crons.firings(row.id)[0]).toMatchObject({ state: "claimed", runId: null });
  });

  it("settles the claim of a replica that stopped without a heartbeat for a while", async () => {
    const a = await open(undefined, "2026-11-12T09:59:30.000Z", { server: "app@1", process: "replica-a" });
    const row = add(a.crons, "@hourly");
    a.set("2026-11-12T10:00:05.000Z");
    const runningA = scheduler(a.crons, a.read);
    runningA.start();
    a.crons.claim(a.crons.get(row.id)!, Date.parse("2026-11-12T11:00:00.000Z"));
    // Replica A stops without a clean shutdown; replica B starts two minutes later.
    const b = await open(a.file, "2026-11-12T10:02:10.000Z", { server: "app@1", process: "replica-b" });
    scheduler(b.crons, b.read).start();
    expect(b.crons.firings(row.id)[0]).toMatchObject({ state: "skipped", reason: "not_started" });
  });

  it("settles at once the claim of a replica that shut down cleanly", async () => {
    const a = await open(undefined, "2026-11-12T09:59:30.000Z", { server: "app@1", process: "replica-a" });
    const row = add(a.crons, "@hourly");
    a.set("2026-11-12T10:00:05.000Z");
    const runningA = scheduler(a.crons, a.read);
    runningA.start();
    a.crons.claim(a.crons.get(row.id)!, Date.parse("2026-11-12T11:00:00.000Z"));
    await runningA.stop();
    const b = await open(a.file, "2026-11-12T10:00:06.000Z", { server: "app@1", process: "replica-b" });
    scheduler(b.crons, b.read).start();
    expect(b.crons.firings(row.id)[0]).toMatchObject({ state: "skipped", reason: "not_started" });
  });
});

describe("the claimant's server part", () => {
  it("is matched exactly: a server named like the start of another server's name settles nothing of it", async () => {
    const outer = await open(undefined, "2026-11-12T09:59:30.000Z", { server: "app", process: "p1" });
    const inner = await open(outer.file, "2026-11-12T09:59:30.000Z", { server: "app/blue", process: "p1" });
    const row = add(inner.crons, "@hourly");
    inner.set("2026-11-12T10:00:05.000Z");
    inner.crons.claim(inner.crons.get(row.id)!, Date.parse("2026-11-12T11:00:00.000Z"));
    const next = await open(outer.file, "2026-11-12T10:00:30.000Z", { server: "app", process: "p2" });
    next.crons.settlePreviousIncarnations();
    expect(next.crons.firings(row.id)[0]).toMatchObject({ state: "claimed", runId: null });
  });

  it("is matched exactly when the server name holds a percent sign or an underscore", async () => {
    const odd = await open(undefined, "2026-11-12T09:59:30.000Z", { server: "a_b%", process: "p1" });
    const other = await open(odd.file, "2026-11-12T09:59:30.000Z", { server: "axbyz", process: "p1" });
    const row = add(other.crons, "@hourly");
    other.set("2026-11-12T10:00:05.000Z");
    other.crons.claim(other.crons.get(row.id)!, Date.parse("2026-11-12T11:00:00.000Z"));
    const again = await open(odd.file, "2026-11-12T10:00:30.000Z", { server: "a_b%", process: "p2" });
    again.crons.settlePreviousIncarnations();
    expect(again.crons.firings(row.id)[0]).toMatchObject({ state: "claimed", runId: null });
  });
});

describe("a skipped firing and the end time", () => {
  it("is not later than the cron's end time when the missed slots run past it", async () => {
    const { crons, set } = await open(undefined, "2026-11-12T09:59:30.000Z");
    const row = add(crons, "* * * * *", { endTime: "2026-11-12T10:05:00.000Z" });
    set("2026-11-12T12:00:00.000Z");
    expect(crons.skipMissed(crons.get(row.id)!, Date.parse("2026-11-12T12:00:00.000Z"))).toBe(true);
    const after = crons.get(row.id)!;
    expect(after.lastSkippedAt).not.toBeNull();
    expect(Date.parse(after.lastSkippedAt!)).toBeLessThan(Date.parse("2026-11-12T10:05:00.000Z"));
    expect(after.nextRunAt).toBeNull();
  });
});

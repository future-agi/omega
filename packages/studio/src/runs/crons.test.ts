// Crons through the dev store's own API (a real SQLite file, a set clock, a recorded start; no server, no model). A
// due cron fires once, with an Idempotency-Key named after the firing; two stores on one file, or a restart, never fire
// one scheduled time twice; firings missed while the server was stopped or the cron paused are skipped and the latest
// shows as the last skipped time; a claim whose run never started shows as skipped, also when the start was stopped
// after it recorded its Idempotency-Key and before the run's first event (once the key expires); a deployment takes 50 crons;
// deleting a thread deletes its crons. A cron's view names who made it by a short token digest and never shows its input.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseStudioCronSchedule, studioCronCreatedBy, StudioCronError } from "@omega/studio-protocol";
import { StudioDevStore } from "../store/dev-store.js";
import {
  StudioCronScheduler, StudioCronStore, studioCronIdempotencyKey, studioCronView, type StudioCronFireOutcome, type StudioCronFiring, type StudioCronRow
} from "./crons.js";

const BY = studioCronCreatedBy(`sha256:${"ab".repeat(32)}`);
const INPUT_VALUE = "input-value-never-shown";

const stores: StudioDevStore[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function location(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-crons-"));
  dirs.push(dir);
  return path.join(dir, "studio.sqlite");
}

async function open(at: string): Promise<StudioDevStore> {
  const store = await StudioDevStore.open({ location: at });
  stores.push(store);
  return store;
}

function clock(start: string): { now: number; read: () => number; set(iso: string): void } {
  const state = {
    now: Date.parse(start),
    read: () => state.now,
    set: (iso: string) => { state.now = Date.parse(iso); }
  };
  return state;
}

function recorder(outcome?: (firing: StudioCronFiring) => StudioCronFireOutcome | Promise<StudioCronFireOutcome>) {
  const fired: StudioCronFiring[] = [];
  return {
    fired,
    fire: async (firing: StudioCronFiring): Promise<StudioCronFireOutcome> => {
      fired.push(firing);
      return outcome === undefined ? { runId: `run-${fired.length}` } : outcome(firing);
    }
  };
}

function add(crons: StudioCronStore, schedule = "* * * * *", threadId: string | null = null): StudioCronRow {
  return crons.create({
    threadId, entryId: "greet", schedule: parseStudioCronSchedule(schedule), request: { entry: "greet", input: { name: INPUT_VALUE } }, createdBy: BY
  });
}

async function setup(start = "2026-11-12T10:00:30.000Z", at?: string) {
  const file = at ?? await location();
  const store = await open(file);
  const time = clock(start);
  const crons = new StudioCronStore(store.sqlite, time.read);
  return { file, store, time, crons };
}

describe("a cron in the store", () => {
  it("fires first at its schedule's next time; its view names who made it and never shows its input", async () => {
    const { crons } = await setup();
    const row = add(crons, "*/15 * * * *");
    const view = studioCronView(row);
    expect(view).toEqual({
      id: row.id, schedule: "*/15 * * * *", timezone: "UTC", entry: "greet", threadId: null, paused: false, nextRunAt: "2026-11-12T10:15:00.000Z",
      lastRunAt: null, lastRunId: null, lastSkippedAt: null, createdAt: "2026-11-12T10:00:30.000Z", createdBy: "sha256:abababababab"
    });
    expect(row.id).toMatch(/^cron_/);
    expect(JSON.stringify(view)).not.toContain(INPUT_VALUE);
    expect(JSON.stringify(crons.list().map(studioCronView))).not.toContain(INPUT_VALUE);
  });

  it("persists newThread in request_json across reopen and exposes only the mode in cron views", async () => {
    const first = await setup();
    const row = first.crons.create({
      threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("* * * * *"), createdBy: BY,
      request: { entry: "greet", input: { name: INPUT_VALUE }, newThread: true }
    });
    expect(studioCronView(row)).toMatchObject({ newThread: true, threadId: null });
    first.store.close();
    const second = await setup("2026-11-12T10:01:05.000Z", first.file);
    const restored = second.crons.get(row.id)!;
    expect(restored.request).toEqual(row.request);
    expect(second.crons.list().map(studioCronView)).toEqual([studioCronView(row)]);
    expect(JSON.stringify(studioCronView(restored))).not.toContain(INPUT_VALUE);
    expect(studioCronView(restored)).not.toHaveProperty("request");
    const start = recorder();
    const scheduler = new StudioCronScheduler({ store: second.crons, fire: start.fire, clock: second.time.read });
    scheduler.tick();
    scheduler.tick();
    await scheduler.idle();
    expect(start.fired).toHaveLength(1);
    expect(start.fired[0]!.cron.request).toEqual(row.request);
  });

  it("says a webhook is named, never which", async () => {
    const { crons } = await setup();
    const row = crons.create({
      threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("@daily"), createdBy: BY,
      request: { input: 1, webhook: "https://hooks.example.com/done", webhookContext: { ticket: "T-1" } }
    });
    const view = studioCronView(row);
    expect(view.webhook).toBe(true);
    expect(JSON.stringify(view)).not.toContain("hooks.example.com");
    expect(JSON.stringify(view)).not.toContain("T-1");
  });

  it("takes 50 crons per deployment and refuses the 51st with 409 and a sentence", async () => {
    const { crons } = await setup();
    const rows = Array.from({ length: 50 }, () => add(crons, "@hourly"));
    let caught: unknown;
    try { add(crons); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(StudioCronError);
    expect(caught).toMatchObject({ code: "cron_limit", status: 409, message: "This deployment has 50 crons, its limit; delete one first." });
    expect(crons.count()).toBe(50);
    expect(crons.delete(rows[0]!.id)).toBe(true);
    expect(add(crons).id).toMatch(/^cron_/);
    expect(crons.count()).toBe(50);
  });

  it("is gone after delete: not listed, never fired", async () => {
    const { crons, time } = await setup();
    const row = add(crons);
    expect(crons.delete(row.id)).toBe(true);
    expect(crons.delete(row.id)).toBe(false);
    expect(crons.get(row.id)).toBeUndefined();
    expect(crons.list()).toEqual([]);
    const start = recorder();
    time.set("2026-11-12T10:01:05.000Z");
    const scheduler = new StudioCronScheduler({ store: crons, fire: start.fire, clock: time.read });
    scheduler.tick();
    await scheduler.idle();
    expect(start.fired).toEqual([]);
  });

  it("is deleted with its thread; a stateless cron stays", async () => {
    const { store, crons } = await setup();
    const at = "2026-11-12T10:00:00.000Z";
    store.threads.create({ id: "thread_cron", entryId: null, name: "t", metadata: {}, createdAt: at, updatedAt: at });
    const threadCron = add(crons, "@hourly", "thread_cron");
    const stateless = add(crons, "@hourly");
    expect(studioCronView(threadCron).threadId).toBe("thread_cron");
    expect(store.threads.delete("thread_cron")).toBe(true);
    expect(crons.get(threadCron.id)).toBeUndefined();
    expect(crons.list().map((row) => row.id)).toEqual([stateless.id]);
  });
});

// The structural type keeps these tests compilable before the store method exists.
function update(crons: StudioCronStore, id: string, patch: unknown): StudioCronRow | undefined {
  return (crons as StudioCronStore & { update(id: string, patch: unknown): StudioCronRow | undefined }).update(id, patch);
}

describe("updating a stored cron", () => {
  it("replaces input and metadata atomically, preserving all other run settings and history across reopen", async () => {
    const first = await setup();
    const row = first.crons.create({
      threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("@hourly"), createdBy: BY,
      request: { entry: "greet", input: { old: true }, metadata: { old: true }, preset: { id: "saved" }, newThread: true,
        onRunCompleted: "keep", multitaskStrategy: "enqueue", durability: "sync", webhook: "https://hooks.example.com/done" }
    });
    const changed = update(first.crons, row.id, { input: { replaced: "input" }, metadata: { replaced: true } })!;
    expect(changed.request).toEqual({ ...row.request, input: { replaced: "input" }, metadata: { replaced: true } });
    expect(changed.nextRunAt).toBe(row.nextRunAt);
    expect(changed.lastRunAt).toBe(row.lastRunAt);
    expect(changed.lastRunId).toBe(row.lastRunId);
    expect(changed.lastSkippedAt).toBe(row.lastSkippedAt);
    expect(studioCronView(changed)).not.toHaveProperty("input");
    expect(studioCronView(changed)).not.toHaveProperty("request");
    expect(first.crons.firings(row.id)).toEqual([]);
    first.store.close();
    const second = await setup("2026-11-12T10:30:00.000Z", first.file);
    expect(second.crons.get(row.id)).toEqual(changed);
    second.time.set("2026-11-12T11:00:05.000Z");
    const start = recorder();
    const scheduler = new StudioCronScheduler({ store: second.crons, fire: start.fire, clock: second.time.read });
    scheduler.tick();
    await scheduler.idle();
    expect(start.fired[0]!.cron.request).toEqual(changed.request);
  });

  it("recomputes schedule and timezone from now, including while paused", async () => {
    const { crons, time } = await setup();
    const row = add(crons);
    time.set("2026-11-12T10:07:30.000Z");
    expect(update(crons, row.id, { schedule: "*/15 * * * *" })!.nextRunAt).toBe("2026-11-12T10:15:00.000Z");
    expect(update(crons, row.id, { schedule: "0 9 * * *", timezone: "America/New_York" })!.nextRunAt).toBe("2026-11-12T14:00:00.000Z");
    expect(update(crons, row.id, { timezone: "Europe/Berlin" })!.nextRunAt).toBe("2026-11-13T08:00:00.000Z");
    expect(studioCronView(update(crons, row.id, { paused: true, schedule: "@hourly" })!)).toMatchObject({ paused: true, nextRunAt: null });
    expect(studioCronView(update(crons, row.id, { timezone: "UTC" })!)).toMatchObject({ timezone: "UTC", nextRunAt: null });
    time.set("2026-11-12T10:20:00.000Z");
    expect(studioCronView(update(crons, row.id, { paused: false })!)).toMatchObject({ paused: false, nextRunAt: "2026-11-12T11:00:00.000Z" });
    expect(crons.firings(row.id)).toEqual([]);
  });

  it("retains the pause-only missed-firing and no-op behaviour", async () => {
    const { crons, time } = await setup();
    const row = add(crons);
    expect(update(crons, row.id, { paused: false })).toEqual(row);
    update(crons, row.id, { paused: true });
    time.set("2026-11-12T10:05:10.000Z");
    expect(studioCronView(update(crons, row.id, { paused: false })!)).toMatchObject({
      paused: false, lastSkippedAt: "2026-11-12T10:05:00.000Z", nextRunAt: "2026-11-12T10:06:00.000Z"
    });
    expect(update(crons, "cron_missing", { input: null })).toBeUndefined();
  });

  it("leaves the complete stored cron unchanged if any field is invalid", async () => {
    const { crons } = await setup();
    const row = add(crons);
    for (const patch of [
      { paused: true, input: null, schedule: "@yearly" },
      { metadata: { replaced: true }, timezone: "Mars/Olympus_Mons" },
      { input: "private-value", metadata: null }
    ]) {
      expect(() => update(crons, row.id, patch)).toThrow(StudioCronError);
      expect(crons.get(row.id)).toEqual(row);
    }
  });
});

describe("firing", () => {
  it("a due cron fires once, with an Idempotency-Key named after the firing, and shows its run", async () => {
    const { crons, time } = await setup();
    const row = add(crons);
    const start = recorder();
    const scheduler = new StudioCronScheduler({ store: crons, fire: start.fire, clock: time.read });
    scheduler.tick();
    expect(start.fired).toEqual([]);
    time.set("2026-11-12T10:01:05.000Z");
    scheduler.tick();
    scheduler.tick();
    await scheduler.idle();
    expect(start.fired).toHaveLength(1);
    expect(start.fired[0]!.scheduledAt).toBe("2026-11-12T10:01:00.000Z");
    expect(start.fired[0]!.idempotencyKey).toBe(`omega-cron.${row.id}.2026-11-12T10:01:00.000Z`);
    expect(studioCronIdempotencyKey(row.id, "2026-11-12T10:01:00.000Z")).toBe(start.fired[0]!.idempotencyKey);
    expect(studioCronView(crons.get(row.id)!)).toMatchObject({ lastRunAt: "2026-11-12T10:01:00.000Z", lastRunId: "run-1", nextRunAt: "2026-11-12T10:02:00.000Z", lastSkippedAt: null });
    expect(crons.firings(row.id)).toEqual([{
      cronId: row.id, scheduledAt: "2026-11-12T10:01:00.000Z", idempotencyKey: start.fired[0]!.idempotencyKey, runId: "run-1", state: "started", reason: null
    }]);
  });

  it("two stores on one file fire one scheduled time once, even from a stale read", async () => {
    const first = await setup();
    const second = await setup("2026-11-12T10:00:30.000Z", first.file);
    const row = add(first.crons);
    const startA = recorder();
    const startB = recorder();
    first.time.set("2026-11-12T10:01:05.000Z");
    second.time.set("2026-11-12T10:01:05.000Z");
    const stale = second.crons.get(row.id)!;
    const a = new StudioCronScheduler({ store: first.crons, fire: startA.fire, clock: first.time.read });
    const b = new StudioCronScheduler({ store: second.crons, fire: startB.fire, clock: second.time.read });
    a.tick();
    b.tick();
    await Promise.all([a.idle(), b.idle()]);
    expect(startA.fired.length + startB.fired.length).toBe(1);
    expect(second.crons.claim(stale, Date.parse("2026-11-12T10:02:00.000Z"))).toBeUndefined();
    expect(first.crons.firings(row.id)).toHaveLength(1);
  });

  it("after a restart, firings missed while the server was stopped are skipped; the latest shows; the next on-time one fires", async () => {
    const first = await setup();
    const row = add(first.crons);
    first.store.close();
    const second = await setup("2026-11-12T10:07:30.000Z", first.file);
    const start = recorder();
    const scheduler = new StudioCronScheduler({ store: second.crons, fire: start.fire, clock: second.time.read });
    scheduler.tick();
    await scheduler.idle();
    expect(start.fired).toEqual([]);
    expect(studioCronView(second.crons.get(row.id)!)).toMatchObject({ lastSkippedAt: "2026-11-12T10:06:00.000Z", nextRunAt: "2026-11-12T10:07:00.000Z", lastRunAt: null });
    scheduler.tick();
    await scheduler.idle();
    expect(start.fired.map((firing) => firing.scheduledAt)).toEqual(["2026-11-12T10:07:00.000Z"]);
  });

  it("a claim whose run never started is not fired again after a restart, and shows as skipped", async () => {
    const first = await setup("2026-11-12T09:59:30.000Z");
    const row = add(first.crons, "@hourly");
    first.time.set("2026-11-12T10:00:05.000Z");
    // The server stops between the claim and the run's start.
    expect(first.crons.claim(row, Date.parse("2026-11-12T11:00:00.000Z"))).toMatchObject({ scheduledAt: "2026-11-12T10:00:00.000Z" });
    first.store.close();
    const second = await setup("2026-11-12T10:00:10.000Z", first.file);
    const start = recorder();
    const scheduler = new StudioCronScheduler({ store: second.crons, fire: start.fire, clock: second.time.read });
    scheduler.tick();
    await scheduler.idle();
    expect(start.fired).toEqual([]);
    expect(second.crons.firings(row.id)[0]).toMatchObject({ state: "claimed", runId: null });
    second.time.set("2026-11-12T10:10:30.000Z");
    scheduler.tick();
    await scheduler.idle();
    expect(start.fired).toEqual([]);
    expect(second.crons.firings(row.id)[0]).toMatchObject({ state: "skipped", reason: "not_started" });
    expect(studioCronView(second.crons.get(row.id)!)).toMatchObject({ lastSkippedAt: "2026-11-12T10:00:00.000Z", lastRunAt: null, nextRunAt: "2026-11-12T11:00:00.000Z" });
  });

  it("a claim whose run did start (its Idempotency-Key names the run) is recorded as that run", async () => {
    const { store, crons, time } = await setup("2026-11-12T09:59:30.000Z");
    const row = add(crons, "@hourly");
    time.set("2026-11-12T10:00:05.000Z");
    const firing = crons.claim(row, Date.parse("2026-11-12T11:00:00.000Z"))!;
    expect(store.idempotency.begin(firing.idempotencyKey, "fingerprint")).toEqual({ kind: "new" });
    time.set("2026-11-12T10:05:00.000Z");
    const scheduler = new StudioCronScheduler({ store: crons, fire: recorder().fire, clock: time.read });
    scheduler.tick();
    // Still starting (no run yet): left alone.
    time.set("2026-11-12T10:20:00.000Z");
    scheduler.tick();
    expect(crons.firings(row.id)[0]).toMatchObject({ state: "claimed" });
    store.idempotency.attach(firing.idempotencyKey, "run", "run-started-elsewhere");
    scheduler.tick();
    expect(crons.firings(row.id)[0]).toMatchObject({ state: "started", runId: "run-started-elsewhere" });
    expect(studioCronView(crons.get(row.id)!)).toMatchObject({ lastRunId: "run-started-elsewhere", lastRunAt: "2026-11-12T10:00:00.000Z", lastSkippedAt: null });
  });

  it("a run start stopped after its Idempotency-Key was recorded, before the run's first event, shows as skipped once the key expires; a key that names its run stays that run", async () => {
    const file = await location();
    const time = clock("2026-11-12T09:59:30.000Z");
    const openAt = async () => {
      const store = await StudioDevStore.open({ location: file, clock: () => new Date(time.read()) });
      stores.push(store);
      return { store, crons: new StudioCronStore(store.sqlite, time.read) };
    };
    const first = await openAt();
    const stopped = add(first.crons, "@hourly");
    const started = add(first.crons, "@hourly");
    time.set("2026-11-12T10:00:05.000Z");
    const stoppedFiring = first.crons.claim(stopped, Date.parse("2026-11-12T11:00:00.000Z"))!;
    const startedFiring = first.crons.claim(started, Date.parse("2026-11-12T11:00:00.000Z"))!;
    // Both run starts record their key; neither run has its first event yet.
    expect(first.store.idempotency.begin(stoppedFiring.idempotencyKey, "fingerprint")).toEqual({ kind: "new" });
    expect(first.store.idempotency.begin(startedFiring.idempotencyKey, "fingerprint")).toEqual({ kind: "new" });
    // Paused, so the firings missed later change nothing but what the two claims settle.
    first.crons.setPaused(stopped.id, true);
    first.crons.setPaused(started.id, true);
    time.set("2026-11-12T10:20:00.000Z");
    new StudioCronScheduler({ store: first.crons, fire: recorder().fire, clock: time.read }).tick();
    // A key and no run yet: still starting, left alone.
    expect(first.crons.firings(stopped.id)[0]).toMatchObject({ state: "claimed", runId: null });
    expect(first.crons.firings(started.id)[0]).toMatchObject({ state: "claimed", runId: null });
    // One run reaches its first event; the server is stopped before the other's.
    first.store.idempotency.attach(startedFiring.idempotencyKey, "run", "run-started");
    first.store.close();

    // A day later both keys have expired.
    time.set("2026-11-13T10:00:10.000Z");
    const second = await openAt();
    const start = recorder();
    const scheduler = new StudioCronScheduler({ store: second.crons, fire: start.fire, clock: time.read });
    scheduler.tick();
    await scheduler.idle();
    expect(start.fired).toEqual([]);
    expect(second.crons.firings(stopped.id)).toEqual([{
      cronId: stopped.id, scheduledAt: "2026-11-12T10:00:00.000Z", idempotencyKey: stoppedFiring.idempotencyKey, runId: null, state: "skipped", reason: "not_started"
    }]);
    expect(studioCronView(second.crons.get(stopped.id)!)).toMatchObject({ lastSkippedAt: "2026-11-12T10:00:00.000Z", lastRunAt: null, lastRunId: null });
    expect(second.crons.firings(started.id)).toEqual([{
      cronId: started.id, scheduledAt: "2026-11-12T10:00:00.000Z", idempotencyKey: startedFiring.idempotencyKey, runId: "run-started", state: "started", reason: null
    }]);
    expect(studioCronView(second.crons.get(started.id)!)).toMatchObject({ lastRunId: "run-started", lastRunAt: "2026-11-12T10:00:00.000Z", lastSkippedAt: null });
  });

  it("a refused start is a skipped firing with its reason; the cron goes on", async () => {
    const { crons, time } = await setup();
    const row = add(crons);
    const start = recorder(() => ({ skipped: "thread_busy" }));
    const scheduler = new StudioCronScheduler({ store: crons, fire: start.fire, clock: time.read });
    time.set("2026-11-12T10:01:05.000Z");
    scheduler.tick();
    await scheduler.idle();
    expect(crons.firings(row.id)[0]).toMatchObject({ state: "skipped", reason: "thread_busy", runId: null });
    expect(studioCronView(crons.get(row.id)!)).toMatchObject({ lastSkippedAt: "2026-11-12T10:01:00.000Z", lastRunAt: null, nextRunAt: "2026-11-12T10:02:00.000Z" });
    time.set("2026-11-12T10:02:05.000Z");
    scheduler.tick();
    await scheduler.idle();
    expect(start.fired).toHaveLength(2);
  });

  it("a start that throws is skipped and reported", async () => {
    const { crons, time } = await setup();
    const row = add(crons);
    const errors: unknown[] = [];
    const scheduler = new StudioCronScheduler({
      store: crons, fire: async () => { throw new Error("the worker is gone"); }, clock: time.read, onError: (error) => { errors.push(error); }
    });
    time.set("2026-11-12T10:01:05.000Z");
    scheduler.tick();
    await scheduler.idle();
    expect(crons.firings(row.id)[0]).toMatchObject({ state: "skipped", reason: "start_failed" });
    expect(errors).toHaveLength(1);
  });

  it("a paused cron fires nothing; a resume skips what the pause missed and fires from the next time on", async () => {
    const { crons, time } = await setup();
    const row = add(crons);
    expect(studioCronView(crons.setPaused(row.id, true)!)).toMatchObject({ paused: true, nextRunAt: null });
    const start = recorder();
    const scheduler = new StudioCronScheduler({ store: crons, fire: start.fire, clock: time.read });
    time.set("2026-11-12T10:05:10.000Z");
    scheduler.tick();
    await scheduler.idle();
    expect(start.fired).toEqual([]);
    expect(studioCronView(crons.setPaused(row.id, false)!)).toMatchObject({
      paused: false, lastSkippedAt: "2026-11-12T10:05:00.000Z", nextRunAt: "2026-11-12T10:06:00.000Z"
    });
    scheduler.tick();
    await scheduler.idle();
    expect(start.fired).toEqual([]);
    time.set("2026-11-12T10:06:05.000Z");
    scheduler.tick();
    await scheduler.idle();
    expect(start.fired.map((firing) => firing.scheduledAt)).toEqual(["2026-11-12T10:06:00.000Z"]);
    expect(crons.setPaused("cron_missing", true)).toBeUndefined();
  });

  it("runs on its own timer once started, and fires nothing after stop", async () => {
    const { crons, time } = await setup();
    add(crons);
    time.set("2026-11-12T10:01:05.000Z");
    const start = recorder();
    const scheduler = new StudioCronScheduler({ store: crons, fire: start.fire, clock: time.read, tickMs: 10 });
    scheduler.start();
    const deadline = Date.now() + 5_000;
    while (start.fired.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    await scheduler.stop();
    expect(start.fired).toHaveLength(1);
    time.set("2026-11-12T10:02:05.000Z");
    scheduler.tick();
    await scheduler.idle();
    expect(start.fired).toHaveLength(1);
  });
});

describe("settling a claimed firing", () => {
  it("records a run only for a firing that is still claimed: a skipped firing stays skipped and the cron's last run stays", async () => {
    const { crons, time } = await setup();
    const row = add(crons);
    time.set("2026-11-12T10:01:05.000Z");
    const due = crons.due(Date.parse("2026-11-12T10:01:05.000Z"))[0]!;
    const firing = crons.claim(due, null)!;
    crons.settle(row.id, firing.scheduledAt, { skipped: "start_failed" });
    crons.settle(row.id, firing.scheduledAt, { runId: "run_late" });
    expect(crons.firings(row.id)).toMatchObject([{ state: "skipped", reason: "start_failed", runId: null }]);
    expect(studioCronView(crons.get(row.id)!)).toMatchObject({ lastRunId: null, lastRunAt: null, lastSkippedAt: firing.scheduledAt });
  });

  it("records a run for a claimed firing once, and a second settle does not move the cron's last run", async () => {
    const { crons, time } = await setup();
    const row = add(crons);
    time.set("2026-11-12T10:01:05.000Z");
    const firing = crons.claim(crons.due(Date.parse("2026-11-12T10:01:05.000Z"))[0]!, null)!;
    crons.settle(row.id, firing.scheduledAt, { runId: "run_first" });
    crons.settle(row.id, firing.scheduledAt, { runId: "run_second" });
    expect(crons.firings(row.id)).toMatchObject([{ state: "started", runId: "run_first" }]);
    expect(studioCronView(crons.get(row.id)!)).toMatchObject({ lastRunId: "run_first" });
  });
});

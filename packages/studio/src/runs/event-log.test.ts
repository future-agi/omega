// A long run's checkpointed events are stored as differences and read back as they were appended (runs/event-log.ts).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { openStudioSqlite, sqliteWrite, type SqliteConnection } from "../store/sqlite.js";
import { LONG_CHECKPOINT, StudioEventLog } from "./event-log.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function open(): Promise<SqliteConnection> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-event-log-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = await openStudioSqlite(path.join(dir, "studio.sqlite"));
  cleanups.push(() => db.close());
  // The columns the log reads of the tables it does not own (store/dev-store.ts).
  db.exec(`CREATE TABLE studio_runs (id TEXT PRIMARY KEY, owner_attempt TEXT);
    CREATE TABLE studio_run_events (run_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, event_json TEXT NOT NULL, PRIMARY KEY (run_id, seq));
    INSERT INTO studio_runs VALUES ('run', 'mine'), ('other', 'mine');`);
  return db;
}

const step = (at: number) => ({ nodeId: `n${at % 3}`, superstep: at, output: "o".repeat(1000) });
/** The event after `at` steps, with a field on each side of its checkpoint. */
const checkpointed = (at: number, more: JsonObject = {}): JsonObject => ({
  kind: "workflow.checkpointed",
  superstep: at,
  checkpoint: {
    id: `checkpoint_${at}`,
    superstep: at,
    nextNodeIds: [`n${(at + 1) % 3}`],
    state: { steps: Array.from({ length: at }, (_, index) => step(index)) },
  },
  metadata: { at },
  ...more,
});
const rows = (db: SqliteConnection, runId = "run") =>
  db
    .prepare("SELECT event_json FROM studio_run_events WHERE run_id = ? ORDER BY seq")
    .all(runId)
    .map((row) => String(row.event_json));
const isDifference = (row: string) => Object.hasOwn(JSON.parse(row), "checkpointDelta");
const texts = (events: readonly { readonly event: JsonObject }[]) =>
  events.map(({ event }) => JSON.stringify(event));

describe("the event log of a long run", () => {
  it("takes about what is new in each event, and gives every one back as it was", async () => {
    const db = await open(),
      log = new StudioEventLog(db);
    const events: JsonObject[] = [];
    for (let at = 0; at < 400; at += 1) {
      events.push({ kind: "workflow.step.finished", superstep: at }, checkpointed(at));
    }
    for (const event of events) log.append("run", "mine", event);
    const stored = rows(db);
    const size = (all: readonly string[]) => all.reduce((sum, row) => sum + row.length, 0);
    const before = size(events.map((event) => JSON.stringify(event)));
    expect(size(stored)).toBeLessThan(before / 15);
    expect(texts(log.list("run"))).toEqual(events.map((event) => JSON.stringify(event)));
    // Another process reads it, from any place on.
    const read = new StudioEventLog(db);
    for (const after of [1, 301, 302, 303, 798, 799]) {
      expect(texts(read.list("run", after))).toEqual(
        events.slice(after).map((event) => JSON.stringify(event)),
      );
    }
    // To reach any one event, no more is read than about twice what it holds.
    let since = 0;
    for (const [at, row] of stored.entries()) {
      if (events[at]!.kind !== "workflow.checkpointed") continue;
      since = isDifference(row) ? since + row.length : row.length;
      expect(since).toBeLessThanOrEqual(
        2 * Math.max(LONG_CHECKPOINT, JSON.stringify(events[at]).length),
      );
    }
  }, 30_000); // hundreds of whole checkpoints are written and read back

  it("stores a short run's events as before", async () => {
    const db = await open(),
      log = new StudioEventLog(db);
    const events = Array.from({ length: 20 }, (_, at) => checkpointed(at));
    for (const event of events) log.append("run", "mine", event);
    expect(rows(db)).toEqual(events.map((event) => JSON.stringify(event)));
  });

  it("makes no difference to an event that was taken back", async () => {
    const db = await open(),
      log = new StudioEventLog(db);
    log.append("run", "mine", checkpointed(100));
    log.append("run", "mine", checkpointed(101));
    const undone = () =>
      log.appendWith("run", "mine", checkpointed(102), () => {
        throw new Error("the index is full");
      });
    expect(undone).toThrow("the index is full");
    expect(() =>
      sqliteWrite(db, () => {
        log.append("run", "mine", checkpointed(103));
        throw new Error("taken back");
      }),
    ).toThrow("taken back");
    // The same place in the log is another event's now.
    log.append("run", "mine", { kind: "workflow.step.finished" });
    log.append("run", "mine", checkpointed(104));
    log.append("run", "mine", checkpointed(105));
    expect(rows(db).map(isDifference)).toEqual([false, true, false, false, true]);
    expect(texts(new StudioEventLog(db).list("run"))).toEqual(
      [
        checkpointed(100),
        checkpointed(101),
        { kind: "workflow.step.finished" },
        checkpointed(104),
        checkpointed(105),
      ].map((event) => JSON.stringify(event)),
    );
  });

  it("keeps runs apart, and the checkpoint of a run inside the run whole", async () => {
    const db = await open(),
      log = new StudioEventLog(db);
    const nested = checkpointed(150, { path: ["child"] });
    log.append("run", "mine", checkpointed(100));
    log.append("other", "mine", checkpointed(200));
    log.append("run", "mine", nested);
    log.append("run", "mine", checkpointed(101));
    log.append("other", "mine", checkpointed(201));
    expect(rows(db).map(isDifference)).toEqual([false, false, true]);
    expect(rows(db, "other").map(isDifference)).toEqual([false, true]);
    expect(texts(log.list("run"))[1]).toBe(JSON.stringify(nested));
    expect(texts(log.list("other", 1))).toEqual([JSON.stringify(checkpointed(201))]);
  });

  it("stores the checkpoints a run saves only when it stops the same way", async () => {
    const db = await open(),
      log = new StudioEventLog(db);
    const events = Array.from({ length: 30 }, (_, at) => checkpointed(100 + at));
    const unsaved = events.map((event) => ({
      seq: log.append("run", "mine", {
        kind: "workflow.checkpointed",
        superstep: event.superstep!,
      }),
      event,
    }));
    log.completeUnsaved("run", unsaved, () => undefined);
    expect(rows(db).filter(isDifference).length).toBeGreaterThan(25);
    expect(texts(log.list("run"))).toEqual(events.map((event) => JSON.stringify(event)));
    expect(texts(log.list("run", 29))).toEqual([JSON.stringify(events[29])]);
  });

  it("says so when a checkpoint it needs is gone", async () => {
    const db = await open(),
      log = new StudioEventLog(db);
    for (const at of [100, 101, 102]) log.append("run", "mine", checkpointed(at));
    db.exec("DELETE FROM studio_run_events WHERE seq = 1");
    expect(() => log.list("run", 1)).toThrow("cannot be read");
  });
});

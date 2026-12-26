// A piece of a streamed answer is stored without waiting for the disk, every other event with it (runs/event-log.ts isStreamedPiece).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { JsonObject } from "@omega/core";
import { owner, started } from "../../fixtures/run-store-contract-support.js";
import { StudioDevStore } from "../store/dev-store.js";
import { sqliteWrite, withoutDiskWait } from "../store/sqlite.js";
import {
  ambientTransaction,
  type PostgresClient,
  type PostgresPool,
} from "./postgres-connection.js";
import { PostgresStudioRunEventStore } from "./postgres-run-events.js";

const piece: JsonObject = {
  kind: "workflow.model.stream",
  modelStream: { kind: "model.stream.delta", text: "word" },
};
const step: JsonObject = { kind: "workflow.step.finished", step: { nodeId: "answer" } };

describe("the event log on SQLite", () => {
  it("does not wait for the disk for a piece, waits for all else, and another connection reads them at once", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-streamed-")),
      location = path.join(dir, "studio.sqlite");
    const store = await StudioDevStore.open({ location }),
      other = await StudioDevStore.open({ location });
    try {
      const db = store.sqlite,
        waits = () => Number(db.prepare("PRAGMA synchronous").get()!.synchronous);
      const by = owner("a1"),
        set = vi.spyOn(db, "exec");
      store.index.start(started("run", {}), by);
      expect(waits()).toBe(2);
      set.mockClear();
      expect(
        [piece, { kind: "studio.model.delta" }, step].map((event) =>
          store.events.append("run", by.attempt, event),
        ),
      ).toEqual([1, 2, 3]);
      expect(set.mock.calls.map(([text]) => text)).toEqual([
        "PRAGMA synchronous = NORMAL;",
        "PRAGMA synchronous = 2;",
        "PRAGMA synchronous = NORMAL;",
        "PRAGMA synchronous = 2;",
      ]);
      expect(waits()).toBe(2);
      expect(other.events.list("run").map(({ event }) => event.kind)).toEqual([
        "workflow.model.stream",
        "studio.model.delta",
        "workflow.step.finished",
      ]);
      // Inside a transaction the setting cannot change: the piece goes with it.
      sqliteWrite(db, () => {
        store.events.append("run", by.attempt, piece);
      });
      expect([other.events.list("run").length, waits()]).toEqual([4, 2]);
      // A piece that is refused leaves the setting as it was, and is tried once.
      const refused = vi.fn(() => {
        throw new Error("full");
      });
      expect(() => withoutDiskWait(db, refused)).toThrow("full");
      expect([refused.mock.calls.length, waits()]).toEqual([1, 2]);
      expect(() => store.events.append("run", "another", piece)).toThrow(/own/iu);
      expect(waits()).toBe(2);
    } finally {
      other.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("waits when the store has no write-ahead log", () => {
    const exec = vi.fn();
    const get = (sql: string) =>
      sql.includes("journal_mode") ? { journal_mode: "delete" } : { synchronous: 2 };
    const db = {
      exec,
      prepare: (sql: string) => ({ get: () => get(sql) }),
    } as unknown as Parameters<typeof withoutDiskWait>[0];
    expect([withoutDiskWait(db, () => "stored"), exec.mock.calls]).toEqual(["stored", []]);
  });
});

describe("the event log on Postgres", () => {
  it("does not wait for the disk for a piece, unless it is part of a larger transaction", async () => {
    const texts: string[] = [];
    const client = {
      query: async (text: string) => {
        texts.push(text.replace(/\s+/gu, " ").trim());
        return { rows: [{ seq: 1 }], rowCount: 1 };
      },
      release: () => undefined,
      on: () => undefined,
      off: () => undefined,
    } satisfies PostgresClient;
    const pool: PostgresPool = {
      connect: async () => client,
      query: client.query,
      end: async () => undefined,
      on: () => undefined,
    };
    const log = new PostgresStudioRunEventStore(pool);
    const locks = () =>
      texts
        .splice(0)
        .filter((text) => text.includes("pg_advisory_xact_lock"))
        .map((text) => text.includes("set_config('synchronous_commit', 'off', true)"));
    await log.append("run", "a1", piece);
    await log.append("run", "a1", step);
    expect(locks()).toEqual([true, false]);
    await ambientTransaction(pool, "a larger write", async () => {
      await log.append("run", "a1", piece);
    });
    expect(locks()).toEqual([false]);
  });
});

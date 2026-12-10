// How openStudioSqlite opens a store, pinned for the words site claims gate STUDIOW1 approved for sqlite.ts (row A12): a
// file-backed connection in WAL mode, an attempt (not a promise) to make it incremental, an existing database keeping its
// mode, and `:memory:` without WAL. A failed auto_vacuum pragma still opens the store, which then is not incremental.
import { existsSync, mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openStudioSqlite, type SqliteConnection } from "./sqlite.js";

const fail = vi.hoisted(() => ({ autoVacuumRead: false, hits: 0 }));
vi.mock("node:sqlite", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:sqlite")>();
  // The connection Studio opens, except that the next auto_vacuum read fails once when the test asks for it.
  class DatabaseSync extends real.DatabaseSync {
    override prepare(sql: string) {
      if (fail.autoVacuumRead && sql === "PRAGMA auto_vacuum") {
        fail.autoVacuumRead = false;
        fail.hits++;
        throw new Error("database is locked");
      }
      return super.prepare(sql);
    }
  }
  return { ...real, DatabaseSync };
});

const dirs: string[] = [];
afterEach(async () => {
  fail.autoVacuumRead = false;
  fail.hits = 0;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function location(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-sqlite-open-"));
  dirs.push(dir);
  return path.join(dir, "nested", "studio.sqlite");
}

const pragma = (db: SqliteConnection, name: string) => db.prepare(`PRAGMA ${name}`).get()?.[name];

describe("A12: openStudioSqlite", () => {
  it("opens a new file in WAL mode, creating its directory, and makes it incremental", async () => {
    const file = await location();
    const db = await openStudioSqlite(file);
    try {
      expect(existsSync(path.dirname(file))).toBe(true);
      expect(pragma(db, "journal_mode")).toBe("wal");
      expect(Number(pragma(db, "auto_vacuum"))).toBe(2);
    } finally { db.close(); }
  });

  it("a failed auto_vacuum pragma still opens the store, in WAL mode and not incremental", async () => {
    const file = await location();
    fail.autoVacuumRead = true;
    const db = await openStudioSqlite(file);
    try {
      // Positive control: the pragma the open reads did fail.
      expect(fail.hits).toBe(1);
      expect(pragma(db, "journal_mode")).toBe("wal");
      expect(Number(pragma(db, "auto_vacuum"))).toBe(0);
      db.exec("CREATE TABLE works (id TEXT); INSERT INTO works VALUES ('yes');");
      expect(db.prepare("SELECT id FROM works").get()?.id).toBe("yes");
    } finally { db.close(); }
  });

  it("an existing non-incremental database keeps its mode", async () => {
    const file = await location();
    mkdirSync(path.dirname(file), { recursive: true });
    // Made the way an existing store was: a table before Studio first opens it.
    const raw = new DatabaseSync(file);
    raw.exec("PRAGMA journal_mode = WAL; CREATE TABLE legacy_marker (id TEXT);");
    raw.close();
    const again = await openStudioSqlite(file);
    try {
      expect(Number(pragma(again, "auto_vacuum"))).toBe(0);
      expect(pragma(again, "journal_mode")).toBe("wal");
    } finally { again.close(); }
  });

  it(":memory: opens a private in-memory database without WAL", async () => {
    const one = await openStudioSqlite(":memory:");
    const two = await openStudioSqlite(":memory:");
    try {
      expect(pragma(one, "journal_mode")).toBe("memory");
      one.exec("CREATE TABLE mine (id TEXT);");
      expect(two.prepare("SELECT 1 AS present FROM sqlite_master WHERE name = 'mine'").get()).toBeUndefined();
    } finally { one.close(); two.close(); }
  });
});

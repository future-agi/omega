// A schema-1 Studio store written before preset versions recorded a name, description and entry opens and migrates under
// the same schema_version: the three additive ALTERs run once, old rows keep what they held, and the store reads ready.
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "./dev-store.js";
import { openStudioSqlite, type SqliteConnection } from "./sqlite.js";
import * as sqlite from "./sqlite.js";

const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  stores.splice(0).forEach((store) => store.close());
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const AT = "2026-11-01T00:00:00.000Z";
const VERSION_COLUMNS = ["name", "description", "entry_id"] as const;

async function open(location: string): Promise<StudioDevStore> {
  const store = await StudioDevStore.open({ location });
  stores.push(store);
  return store;
}

/** A schema-1 file as the revision before the preset-version columns wrote it: one preset, two versions, no such columns. */
async function oldStore(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-preset-version-upgrade-"));
  dirs.push(dir);
  const location = path.join(dir, "studio.sqlite");
  const fresh = await StudioDevStore.open({ location });
  fresh.presets.create({
    id: "p1", entryId: "router", name: "Legacy", description: "Old", config: { metadata: { v: 1 } }, note: "first", makeDefault: false, at: AT
  });
  fresh.presets.addVersion("p1", { metadata: { v: 2 } }, "second", AT);
  fresh.close();
  const db = await openStudioSqlite(location);
  try {
    for (const column of VERSION_COLUMNS) db.exec(`ALTER TABLE studio_preset_versions DROP COLUMN ${column}`);
    expect(db.prepare("PRAGMA table_info(studio_preset_versions)").all().map((row) => row.name)).toEqual(["preset_id", "version", "config_json", "note", "created_at"]);
    expect(db.prepare("SELECT value FROM studio_meta WHERE key = 'schema_version'").get()?.value).toBe("1");
  } finally {
    db.close();
  }
  expect(existsSync(`${location}-wal`) || existsSync(`${location}-shm`)).toBe(false);
  return location;
}

/** Opens a store while counting the ALTER statements that touch the preset version table. */
async function openCountingAlters(location: string): Promise<{ readonly store: StudioDevStore; readonly alters: string[] }> {
  const alters: string[] = [];
  const realOpen = openStudioSqlite;
  const spy = vi.spyOn(sqlite, "openStudioSqlite").mockImplementation(async (at, timeoutMs) => {
    const db = await realOpen(at, timeoutMs);
    return {
      exec: (sql) => {
        if (/\bALTER\s+TABLE\s+studio_preset_versions\b/i.test(sql)) alters.push(sql);
        db.exec(sql);
      },
      prepare: (sql) => db.prepare(sql),
      close: () => db.close()
    } satisfies SqliteConnection;
  });
  try {
    return { store: await open(location), alters };
  } finally {
    spy.mockRestore();
  }
}

describe("a schema-1 store from before the preset-version columns", () => {
  it("reads needs-migration naming the three columns, migrates once, keeps old rows, and then reads ready", async () => {
    const location = await oldStore();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({
      state: "needs-migration",
      missing: ["column studio_preset_versions.name", "column studio_preset_versions.description", "column studio_preset_versions.entry_id"]
    });

    const first = await openCountingAlters(location);
    expect(first.alters).toHaveLength(3);
    for (const column of VERSION_COLUMNS) expect(first.alters.some((sql) => sql.includes(column))).toBe(true);
    const old = first.store.presets.get("p1")!;
    expect([old.name, old.description, old.entryId, old.activeVersion]).toEqual(["Legacy", "Old", "router", 2]);
    expect(old.versions.map((item) => [item.version, item.note, item.config])).toEqual([[1, "first", { metadata: { v: 1 } }], [2, "second", { metadata: { v: 2 } }]]);
    expect(old.versions.map((item) => [item.name, item.description, item.entryId].map((value) => value ?? null))).toEqual([[null, null, null], [null, null, null]]);
    expect(first.store.presets.versionOwner("p1", 1)).toBeUndefined();

    const added = first.store.presets.addVersion("p1", { metadata: { v: 3 } }, "third", AT, { name: "Renamed", description: null, entryId: "nested" })!;
    expect(added.versions[2]).toEqual(expect.objectContaining({ version: 3, name: "Renamed", entryId: "nested" }));
    expect(first.store.presets.versionOwner("p1", 3)).toEqual({ name: "Renamed", description: null, entryId: "nested" });
    expect([added.name, added.entryId, added.activeVersion]).toEqual(["Renamed", "nested", 3]);
    first.store.close();
    stores.splice(stores.indexOf(first.store), 1);

    const second = await openCountingAlters(location);
    expect(second.alters).toEqual([]);
    const again = second.store.presets.get("p1")!;
    expect(again.versions.map((item) => item.version)).toEqual([1, 2, 3]);
    expect(again.versions[2]).toEqual(expect.objectContaining({ name: "Renamed", entryId: "nested" }));
    second.store.close();
    stores.splice(stores.indexOf(second.store), 1);

    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
  });
});

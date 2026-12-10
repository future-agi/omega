// A schema-1 Studio store written before presets had an incarnation opens and migrates under the same schema_version: the
// additive ALTER runs once, each old preset is given one incarnation that later opens keep, and the store reads ready.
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

async function open(location: string): Promise<StudioDevStore> {
  const store = await StudioDevStore.open({ location });
  stores.push(store);
  return store;
}

/** A schema-1 file as the revision before incarnations wrote it: two presets, no incarnation column. */
async function oldStore(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-preset-incarnation-upgrade-"));
  dirs.push(dir);
  const location = path.join(dir, "studio.sqlite");
  const fresh = await StudioDevStore.open({ location });
  fresh.presets.create({ id: "p1", entryId: "router", name: "Legacy", description: "Old", config: { metadata: { v: 1 } }, note: "first", makeDefault: false, at: AT });
  fresh.presets.create({ id: "p2", entryId: "router", name: "Other", description: null, config: { metadata: { v: 2 } }, note: null, makeDefault: false, at: AT });
  fresh.close();
  const db = await openStudioSqlite(location);
  try {
    db.exec("ALTER TABLE studio_presets DROP COLUMN incarnation");
    expect(db.prepare("PRAGMA table_info(studio_presets)").all().map((row) => row.name)).not.toContain("incarnation");
    expect(db.prepare("SELECT value FROM studio_meta WHERE key = 'schema_version'").get()?.value).toBe("1");
  } finally {
    db.close();
  }
  expect(existsSync(`${location}-wal`) || existsSync(`${location}-shm`)).toBe(false);
  return location;
}

/** Opens a store while counting the ALTER statements that touch the preset table. */
async function openCountingAlters(location: string): Promise<{ readonly store: StudioDevStore; readonly alters: string[] }> {
  const alters: string[] = [];
  const realOpen = openStudioSqlite;
  const spy = vi.spyOn(sqlite, "openStudioSqlite").mockImplementation(async (at, timeoutMs) => {
    const db = await realOpen(at, timeoutMs);
    return {
      exec: (sql) => {
        if (/\bALTER\s+TABLE\s+studio_presets\b/i.test(sql)) alters.push(sql);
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

type RawRow = Readonly<Record<string, unknown>>;
interface RawPresetTables { readonly presets: readonly RawRow[]; readonly versions: readonly RawRow[]; readonly defaults: readonly RawRow[] }

/** Every column of every row of the three preset tables, read straight from the file (not through the store). */
async function rawTables(location: string): Promise<RawPresetTables> {
  const db = await openStudioSqlite(location);
  try {
    const all = (sql: string): RawRow[] => db.prepare(sql).all().map((row) => ({ ...row }));
    return {
      presets: all("SELECT * FROM studio_presets ORDER BY id"),
      versions: all("SELECT * FROM studio_preset_versions ORDER BY preset_id, version"),
      defaults: all("SELECT * FROM studio_entry_presets ORDER BY entry_id")
    };
  } finally {
    db.close();
  }
}

/** A schema-1 file with non-trivial rows: unicode, nested JSON, NULL description, metadata, tags, several versions, a default. */
async function richOldStore(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-preset-incarnation-raw-"));
  dirs.push(dir);
  const location = path.join(dir, "studio.sqlite");
  const fresh = await StudioDevStore.open({ location });
  fresh.presets.create({
    id: "p-unicode", entryId: "router", name: "Ünïcödé 名前 🚀", description: "Beschreibung: \"quoted\", 日本語, emoji 🙂",
    config: { metadata: { nested: { deep: [1, 2, { three: "三" }], flag: true, none: null } } }, note: "note \u00e9 \u{1F680}", makeDefault: true, at: AT,
    metadata: { owner: { team: "ops", ids: [1, 2, 3] }, label: "ä" }, tags: ["alpha", "βeta", "🏷"]
  });
  fresh.presets.addVersion("p-unicode", { metadata: { v: 2, text: "zwei" } }, null, "2026-11-02T00:00:00.000Z");
  fresh.presets.create({
    id: "p-nulls", entryId: "router", name: "Nulls", description: null, config: { metadata: {} }, note: null, makeDefault: false, at: "2026-11-03T00:00:00.000Z"
  });
  fresh.presets.create({
    id: "p-other-entry", entryId: "summarizer", name: "Other entry", description: "", config: { metadata: { a: [] } }, note: "", makeDefault: true, at: "2026-11-04T00:00:00.000Z",
    metadata: {}, tags: []
  });
  fresh.close();
  const db = await openStudioSqlite(location);
  try { db.exec("ALTER TABLE studio_presets DROP COLUMN incarnation"); } finally { db.close(); }
  return location;
}

const withoutIncarnation = (rows: readonly RawRow[]): RawRow[] => rows.map(({ incarnation: _dropped, ...rest }) => rest);

describe("a schema-1 store from before preset incarnations", () => {
  it("reads needs-migration naming the column, migrates once, gives each preset one incarnation, and then reads ready", async () => {
    const location = await oldStore();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "needs-migration", missing: ["column studio_presets.incarnation"] });

    const first = await openCountingAlters(location);
    expect(first.alters).toHaveLength(1);
    expect(first.alters[0]).toContain("incarnation");
    const [one, two] = [first.store.presets.get("p1")!, first.store.presets.get("p2")!];
    expect(one.incarnation).toEqual(expect.any(String));
    expect(two.incarnation).toEqual(expect.any(String));
    expect(one.incarnation).not.toBe(two.incarnation);
    expect([one.name, one.description, one.entryId, one.activeVersion]).toEqual(["Legacy", "Old", "router", 1]);
    first.store.close();
    stores.splice(stores.indexOf(first.store), 1);

    const second = await openCountingAlters(location);
    expect(second.alters).toEqual([]);
    expect(second.store.presets.get("p1")!.incarnation).toBe(one.incarnation);
    expect(second.store.presets.get("p2")!.incarnation).toBe(two.incarnation);
    second.store.close();
    stores.splice(stores.indexOf(second.store), 1);

    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
  });

  it("the incarnation backfill leaves every other column of every preset, version and default row as it was, read raw from the file", async () => {
    const location = await richOldStore();
    const before = await rawTables(location);
    expect(before.presets).toHaveLength(3);
    expect(before.versions.length).toBeGreaterThanOrEqual(4);
    expect(before.defaults).toHaveLength(2);
    expect(before.presets.every((row) => !Object.hasOwn(row, "incarnation"))).toBe(true);

    (await open(location)).close();
    stores.splice(0);
    const after = await rawTables(location);

    // Condition 1: every pre-existing row has a non-null, distinct incarnation.
    const incarnations = after.presets.map((row) => row.incarnation);
    expect(incarnations.every((value) => typeof value === "string" && value !== "")).toBe(true);
    expect(new Set(incarnations).size).toBe(after.presets.length);
    // Condition 2: every other column of every row reads back byte-identical, and the version and default tables are untouched.
    expect(withoutIncarnation(after.presets)).toEqual(before.presets);
    expect(after.versions).toEqual(before.versions);
    expect(after.defaults).toEqual(before.defaults);

    // Condition 3: a second open changes nothing, incarnations included.
    (await open(location)).close();
    stores.splice(0);
    expect(await rawTables(location)).toEqual(after);
  });
});

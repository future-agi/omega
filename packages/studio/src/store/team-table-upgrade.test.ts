// A schema-1 Studio store written before an entry had a team opens and migrates under the same schema_version: the one additive
// table is created, the old rows stay, and the store reads ready. The team of an entry, once stored, survives a reopen.
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StudioDevStore } from "./dev-store.js";
import { openStudioSqlite } from "./sqlite.js";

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

/** A schema-1 file as the revision before the team table wrote it: one preset, no team table. */
async function oldStore(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-team-upgrade-"));
  dirs.push(dir);
  const location = path.join(dir, "studio.sqlite");
  const fresh = await StudioDevStore.open({ location });
  fresh.presets.create({ id: "p1", entryId: "desk", name: "Legacy", description: null, config: { metadata: { v: 1 } }, note: null, makeDefault: false, at: AT });
  fresh.close();
  const db = await openStudioSqlite(location);
  try {
    db.exec("DROP TABLE studio_entry_team");
    expect(db.prepare("SELECT value FROM studio_meta WHERE key = 'schema_version'").get()?.value).toBe("1");
  } finally {
    db.close();
  }
  expect(existsSync(`${location}-wal`) || existsSync(`${location}-shm`)).toBe(false);
  return location;
}

describe("a schema-1 store from before an entry had a team", () => {
  it("reads needs-migration naming the table, migrates, keeps old rows, and then reads ready", async () => {
    const location = await oldStore();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "needs-migration", missing: ["table studio_entry_team"] });
    const store = await open(location);
    expect(store.presets.get("p1")?.name).toBe("Legacy");
    expect(store.team.members("desk")).toEqual([]);
    store.close();
    expect(await StudioDevStore.checkReadiness({ location })).toEqual({ state: "ready" });
  });

  it("stores a member once, per entry, and keeps it across a reopen", async () => {
    const location = await oldStore();
    const store = await open(location);
    expect(store.team.add("desk", "reviewer", AT)).toBe(true);
    expect(store.team.add("desk", "reviewer", AT)).toBe(false);
    expect(store.team.add("other", "reviewer", AT)).toBe(true);
    store.close();
    const again = await open(location);
    expect(again.team.members("desk")).toEqual(["reviewer"]);
    expect(again.team.members("other")).toEqual(["reviewer"]);
    expect(again.team.members("nobody")).toEqual([]);
  });
});

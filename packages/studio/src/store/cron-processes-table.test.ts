// The table of cron replica heartbeats is created with the rest of the schema when a store opens, so a store file made before the
// table existed has it as soon as it is opened, with no cron code having run. A real SQLite file.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StudioDevStore } from "./dev-store.js";
import { openStudioSqlite } from "./sqlite.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

async function file(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-cron-processes-"));
  dirs.push(dir);
  return path.join(dir, "studio.sqlite");
}
const columns = (db: Awaited<ReturnType<typeof openStudioSqlite>>) => db.prepare("PRAGMA table_info(studio_cron_processes)").all()
  .map((c) => ({ name: String(c.name), type: String(c.type), notnull: Number(c.notnull), dflt: c.dflt_value, pk: Number(c.pk) }));

describe("studio_cron_processes", () => {
  it("exists in a freshly opened store", async () => {
    const location = await file();
    const store = await StudioDevStore.open({ location });
    store.close();
    const db = await openStudioSqlite(location);
    try {
      expect(columns(db)).toEqual([
        { name: "process", type: "TEXT", notnull: 1, dflt: null, pk: 1 },
        { name: "server", type: "TEXT", notnull: 1, dflt: null, pk: 0 },
        { name: "seen_at", type: "INTEGER", notnull: 1, dflt: null, pk: 0 }
      ]);
    } finally { db.close(); }
  });

  it("is added to an existing version 1 store that lacks it, and the store keeps its schema version", async () => {
    const location = await file();
    (await StudioDevStore.open({ location })).close();
    const old = await openStudioSqlite(location);
    old.exec("DROP TABLE studio_cron_processes");
    old.close();
    const store = await StudioDevStore.open({ location });
    store.close();
    const db = await openStudioSqlite(location);
    try {
      expect(columns(db).map((c) => c.name)).toEqual(["process", "server", "seen_at"]);
      expect(db.prepare("SELECT value FROM studio_meta WHERE key = 'schema_version'").get()?.value).toBe("1");
    } finally { db.close(); }
  });
});

// A cron stores its creator's thread scope (an authorization filter) only when the create input carries it as its own property: a
// `scope` inherited from a prototype is treated as absent. A real SQLite file and a set clock; no server, no model.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseStudioCronSchedule, studioCronCreatedBy } from "@omega/studio-protocol";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioCronStore } from "./crons.js";

const BY = studioCronCreatedBy(`sha256:${"ab".repeat(32)}`);
const stores: StudioDevStore[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function crons(): Promise<{ crons: StudioCronStore; store: StudioDevStore }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-crons-scope-"));
  dirs.push(dir);
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  stores.push(store);
  return { crons: new StudioCronStore(store.sqlite, () => Date.parse("2026-11-12T10:00:30.000Z")), store };
}

const base = () => ({
  threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("@hourly"), createdBy: BY, request: { entry: "greet", input: 1 }
});
const stored = (store: StudioDevStore, id: string) =>
  (store.sqlite.prepare("SELECT creator_scope FROM studio_crons WHERE id = ?").get(id) as { creator_scope: unknown }).creator_scope;

describe("a cron's creator scope is read as an own property", () => {
  it("stores an own scope exactly", async () => {
    const f = await crons();
    const row = f.crons.create({ ...base(), scope: { owner: "alice" } });
    expect(JSON.parse(String(stored(f.store, row.id)))).toEqual({ owner: "alice" });
    expect(row.scope).toEqual({ owner: "alice" });
  });

  it("stores null for an own empty scope and for no scope", async () => {
    const f = await crons();
    expect(stored(f.store, f.crons.create({ ...base(), scope: {} }).id)).toBeNull();
    expect(stored(f.store, f.crons.create(base()).id)).toBeNull();
  });

  it("stores null when the scope exists only on the input's prototype", async () => {
    const f = await crons();
    const input = Object.assign(Object.create({ scope: { owner: "mallory" } }) as object, base()) as ReturnType<typeof base>;
    const row = f.crons.create(input);
    expect(stored(f.store, row.id)).toBeNull();
    expect(row).not.toHaveProperty("scope");
  });
});

// The cron enabled time on a store that was migrated, and on a cron an older server wrote: running the migration again changes no
// row, and a cron with no enabled time reads back as it was written and resumes without reporting the slots it missed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StudioDevStore } from "../store/dev-store.js";
import { parseStudioCronSchedule, studioCronCreatedBy } from "@omega/studio-protocol";
import { StudioCronStore, studioCronView } from "./crons.js";

/** The admission CAS that migrate() on a store opened for admission requires first: this store's runtime takes generation 1. */
const claim = (store: StudioDevStore) =>
  store.revisionOwnership.activate({ deploymentId: "dep-1", revision: 1, runtimeId: "runtime-1", incarnation: "boot-1" }, 0, 1, 60_000);

const BY = studioCronCreatedBy(`sha256:${"ab".repeat(32)}`);
const stores: StudioDevStore[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function openAt(location: string, admission = false): Promise<StudioDevStore> {
  const store = admission ? await StudioDevStore.openForAdmission({ location }) : await StudioDevStore.open({ location });
  stores.push(store);
  return store;
}
async function location(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-cron-enabled-at-"));
  dirs.push(dir);
  return path.join(dir, "studio.sqlite");
}
/** A row as a server from before the enabled time wrote it: no enabled_at in the INSERT, and not paused. */
function writeAsOlderServer(store: StudioDevStore, id: string): void {
  store.sqlite.prepare(
    "INSERT INTO studio_crons (id, entry_id, schedule, timezone, request_json, paused, next_run_at, created_at, created_by, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)"
  ).run(id, "entry-1", "*/5 * * * *", "UTC", '{"input":"ping"}', "2026-11-12T10:05:00.000Z", "2026-11-12T10:00:00.000Z", "alice", "2026-11-12T10:00:00.000Z");
}
const allRows = (store: StudioDevStore) => store.sqlite.prepare("SELECT * FROM studio_crons ORDER BY id").all();

describe("the cron enabled time across migrations and server versions", () => {
  it("migrating a migrated store a second and third time changes no studio_crons row", async () => {
    const at = await location();
    const store = await openAt(at);
    const crons = new StudioCronStore(store.sqlite, () => Date.parse("2026-11-12T10:00:00.000Z"));
    const input = { threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("*/5 * * * *"), request: { entry: "greet", input: "ping" }, createdBy: BY };
    crons.create(input);
    crons.create({ ...input, paused: true });
    const before = JSON.stringify(allRows(store));
    expect(allRows(store)).toHaveLength(2);
    expect(allRows(store).some((row) => row.enabled_at === null)).toBe(true);
    store.migrate();
    store.migrate();
    expect(JSON.stringify(allRows(store))).toBe(before);
    const reopened = await openAt(at, true);
    claim(reopened);
    reopened.migrate();
    expect(JSON.stringify(allRows(reopened))).toBe(before);
  });

  it("lists and gets a row an older server wrote with enabledAt null and no error", async () => {
    const store = await openAt(await location());
    writeAsOlderServer(store, "cron-old");
    const crons = new StudioCronStore(store.sqlite, () => Date.parse("2026-11-12T10:00:00.000Z"));
    expect(crons.get("cron-old")).toMatchObject({ id: "cron-old", paused: false, enabledAt: null });
    expect(crons.list().map((row) => [row.id, row.enabledAt])).toEqual([["cron-old", null]]);
    expect(studioCronView(crons.get("cron-old")!)).toMatchObject({ id: "cron-old", paused: false });
  });

  it("pausing and resuming that row records no catch-up and changes only the enabled time, the next run and the update time", async () => {
    const store = await openAt(await location());
    writeAsOlderServer(store, "cron-old");
    let now = Date.parse("2026-11-12T10:00:00.000Z");
    const crons = new StudioCronStore(store.sqlite, () => now);
    const before = allRows(store)[0]!;
    now = Date.parse("2026-11-12T10:01:00.000Z");
    expect(crons.setPaused("cron-old", true)).toMatchObject({ paused: true, enabledAt: null });
    now = Date.parse("2026-11-12T10:21:30.000Z");
    const resumed = crons.setPaused("cron-old", false)!;
    // The resume is the first one the row sees, so it records the enabled time (and only then): no slot is reported as missed.
    expect(resumed).toMatchObject({ paused: false, enabledAt: "2026-11-12T10:21:30.000Z", lastSkippedAt: null });
    expect(crons.firings("cron-old")).toEqual([]);
    expect(store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_cron_firings").get()).toEqual({ n: 0 });
    const after = allRows(store)[0]!;
    const changed = Object.keys(after).filter((key) => JSON.stringify(after[key]) !== JSON.stringify(before[key])).sort();
    expect(changed).toEqual(["enabled_at", "next_run_at", "updated_at"]);
    expect(after.paused).toBe(before.paused);
    expect(after.next_run_at).toBe("2026-11-12T10:25:00.000Z");
    expect(after.last_skipped_at).toBeNull();
    expect(after.enabled_at).toBe("2026-11-12T10:21:30.000Z");
  });
});

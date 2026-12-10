// A change to a cron while one of its firings is between the claim and the start, written by a second connection to the same store
// file as another process would write it, 50 times over: the firing starts with the cron as it is after the change, or is skipped for
// the reason the change gives, and the scheduled time is fired once. A real SQLite file and a set clock; no server, no model.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseStudioCronSchedule, studioCronCreatedBy } from "@omega/studio-protocol";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioCronScheduler, StudioCronStore, type StudioCronFiring } from "./crons.js";

const BY = studioCronCreatedBy(`sha256:${"12".repeat(32)}`);
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const CHANGES: ReadonlyArray<readonly [string, (writer: StudioCronStore, id: string) => void, "started" | "paused" | "deleted"]> = [
  ["input", (writer, id) => { writer.update(id, { input: { name: "after" } }); }, "started"],
  ["metadata", (writer, id) => { writer.update(id, { metadata: { team: "after" } }); }, "started"],
  ["endTime", (writer, id) => { writer.update(id, { endTime: "2027-01-01T00:00:00.000Z" }); }, "started"],
  ["pause", (writer, id) => { writer.setPaused(id, true); }, "paused"],
  ["delete", (writer, id) => { writer.delete(id); }, "deleted"]
];

describe("a change during a firing", () => {
  it("is seen by the firing in every one of 50 rounds", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-crons-race-"));
    dirs.push(dir);
    const file = path.join(dir, "studio.sqlite");
    const first = await StudioDevStore.open({ location: file });
    const second = await StudioDevStore.open({ location: file });
    try {
      const state = { now: Date.parse("2026-11-12T10:00:30.000Z") };
      const clock = () => state.now;
      const reader = new StudioCronStore(first.sqlite, clock, undefined, undefined, { server: "race", process: "reader" });
      const writer = new StudioCronStore(second.sqlite, clock, undefined, undefined, { server: "race", process: "writer" });
      for (let round = 0; round < 50; round += 1) {
        const [name, change, expected] = CHANGES[round % CHANGES.length]!;
        const created = Date.parse("2026-11-12T10:00:30.000Z") + round * 120_000;
        state.now = created;
        const row = reader.create({
          threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("* * * * *"), request: { entry: "greet", input: { name: "before" } },
          createdBy: BY
        });
        const fired: StudioCronFiring[] = [];
        const claim = reader.claim.bind(reader);
        reader.claim = (target, next) => {
          const firing = claim(target, next);
          if (firing !== undefined && target.id === row.id) change(writer, row.id);
          return firing;
        };
        const scheduler = new StudioCronScheduler({ store: reader, fire: async (firing) => { fired.push(firing); return { runId: `run-${round}` }; }, clock, tickMs: 3_600_000 });
        state.now = created + 35_000;
        scheduler.tick();
        await scheduler.idle();
        reader.claim = claim;
        const own = fired.filter((firing) => firing.cron.id === row.id);
        const records = reader.firings(row.id);
        const label = `pass ${round} (${name})`;
        if (expected === "started") {
          expect(own, label).toHaveLength(1);
          expect(records, label).toHaveLength(1);
          expect(records[0], label).toMatchObject({ state: "started", runId: `run-${round}` });
          if (name === "input") expect(own[0]!.cron.request, label).toMatchObject({ input: { name: "after" } });
          if (name === "metadata") expect(own[0]!.cron.request, label).toMatchObject({ metadata: { team: "after" } });
        } else if (expected === "paused") {
          expect(own, label).toEqual([]);
          expect(records, label).toEqual([expect.objectContaining({ state: "skipped", reason: "paused" })]);
        } else {
          expect(own, label).toEqual([]);
        }
        if (reader.get(row.id) !== undefined) reader.delete(row.id);
      }
    } finally { first.close(); second.close(); }
  }, 120_000);
});

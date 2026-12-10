// A delegated (dispatch-created) cron fires with its creator's serve-scoped key, which Studio admits with serve's marker and
// reserves in its private form. If the scheduler stops after Studio committed the run and before it recorded the run id,
// recovery must still find that run (real SQLite file, a set clock, no server).
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { parseStudioCronSchedule, studioCronCreatedBy } from "@omega/studio-protocol";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioCronScheduler, StudioCronStore, type StudioCronRow } from "./crons.js";

const stores: StudioDevStore[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

it("settles a delegated firing by its serve-scoped reservation after a stop before the scheduler recorded its run", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-crons-delegated-"));
  dirs.push(dir);
  let now = Date.parse("2026-11-12T09:59:30.000Z");
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), clock: () => new Date(now) });
  stores.push(store);
  const scoped = (_row: StudioCronRow, key: string) => `p.v1.${"d".repeat(64)}.${createHash("sha256").update(key).digest("hex")}`;
  const crons = new StudioCronStore(store.sqlite, () => now, undefined, scoped);
  const row = crons.create({ threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("@hourly"), request: { entry: "greet" },
    createdBy: studioCronCreatedBy(`sha256:${"ab".repeat(32)}`) });
  now = Date.parse("2026-11-12T10:00:05.000Z");
  const firing = crons.claim(row, Date.parse("2026-11-12T11:00:00.000Z"))!;
  expect(firing.idempotencyKey.startsWith("p.v1.")).toBe(true);
  // Studio admitted the key with serve's marker, so it reserved and attached the run under the private ("\u001f"-prefixed) form.
  const reserved = `\u001f${firing.idempotencyKey}`;
  expect(store.idempotency.begin(reserved, "fingerprint")).toEqual({ kind: "new" });
  store.idempotency.attach(reserved, "run", "run-delegated");
  crons.setPaused(row.id, true);
  now = Date.parse("2026-11-12T10:20:00.000Z");
  new StudioCronScheduler({ store: crons, fire: async () => ({ runId: "never" }), clock: () => now }).tick();
  expect(crons.firings(row.id)[0]).toMatchObject({ state: "started", runId: "run-delegated" });
});

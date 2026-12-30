// Step 4: a nightly release. Cron runs `tick` every 15 minutes; the schedule decides whether
// tonight's release is due, and starts it at most once. The other commands are step 3's.
//   node --import tsx 04-run-nightly.ts tick | recover | pending | approve <runId> <why> | …
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runDueOmegaDurableTaskSchedules, type OmegaDurableTaskSchedule } from "@future-agi/omega-core";
import { runStore, startRelease } from "./02-decide-later.ts";
import { main as releaseDesk } from "./03-survive-a-crash.ts";

export function readSchedule(dir: string): OmegaDurableTaskSchedule {
  const file = join(dir, "schedule.json");
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as OmegaDurableTaskSchedule;
  return { scheduleId: "nightly-release", taskId: "release", cadence: "daily" }; // (1)
}

/** What merged since the last nightly: your CI writes this list. */
export function readChanges(dir: string): string[] {
  const file = join(dir, "changes.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as string[]) : [];
}

export async function tick(dir: string, now = new Date().toISOString()) {
  const schedule = readSchedule(dir);
  return runDueOmegaDurableTaskSchedules({
    schedules: [schedule],
    now, // (2)
    queue: {
      async queueDueTask(plan, { scheduleRunKey }) {
        const runs = await runStore(dir).list();
        if (runs.some((run) => run.metadata?.scheduleRunKey === scheduleRunKey && run.status !== "failed")) { // (3)
          return false;
        }
        const dueAt = plan.dueState.nextRunAt ?? now;
        const release = { version: `nightly-${dueAt.slice(0, 10)}`, changes: readChanges(dir) };
        const started = await startRelease(dir, release, { scheduleRunKey });
        if (started.status === "failed") throw new Error(`${scheduleRunKey.split("::").at(-1)} failed: ${(started.run.output as { error?: string }).error}`);
        const next = { ...schedule, lastRunAt: dueAt };
        writeFileSync(join(dir, "schedule.json"), `${JSON.stringify(next, null, 2)}\n`); // (4)
        return true;
      }
    }
  });
}

export async function main(dir = ".omega/releases", args = process.argv.slice(2)) {
  if (args[0] !== "tick") return releaseDesk(dir, args);
  const receipt = await tick(dir, args[1]); // (5)
  for (const record of receipt.records) {
    const started = record.queued ? `started ${record.nextEpochId}` : "started nothing";
    console.log(`${receipt.at} ${record.dueReason}: ${started}`);
  }
}

if (process.argv[1] === import.meta.filename) await main();

// The code behind "Schedule a nightly agent": a tick that cron runs every 15 minutes. It queues
// tonight's run once it is due, runs what is queued, and moves the schedule's `lastRunAt` on. Each
// `### Step` on the page includes one range of this file, in page order.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DurableRunController,
  DurableRunDueTaskScheduler,
  DurableRunWorker,
  SqliteDurableRunStore,
  createOmega,
  createProviderFromModel,
  runDueOmegaDurableTaskSchedules,
  tool,
  type DurableRunRecord,
  type OmegaDurableTaskSchedule
} from "@omega/core";

// Step 1: the agent, and the schedule you keep in a file.
export const readAlerts = tool({
  name: "read_alerts",
  description: "Read the alerts raised since a time.",
  inputSchema: { since: "string" },
  execute: ({ since }: { since: string }) => ({ since, alerts: ["db-2 disk at 91%"] })
});
export const digest = {
  id: "nightly-digest",
  name: "Nightly digest",
  instructions: "Read the alerts with read_alerts, then summarize them in three bullet points.",
  model: "openai:gpt-4o-mini",
  tools: ["read_alerts"]
};
export const schedule: OmegaDurableTaskSchedule = {
  scheduleId: "nightly-digest",
  taskId: "digest",
  cadence: "daily", // (1)
  lastRunAt: "2026-09-24T02:00:00.000Z" // (2)
};

// Step 2: one tick: queue the night's run if it is due, then run what is queued.
export async function tick(dir: string, now = new Date().toISOString()) {
  const scheduleFile = join(dir, "nightly.schedule.json");
  const current = JSON.parse(readFileSync(scheduleFile, "utf8")) as OmegaDurableTaskSchedule;
  const store = await SqliteDurableRunStore.open(join(dir, "runs.sqlite"));
  try {
    const app = createOmega({
      providers: [createProviderFromModel("openai:gpt-4o-mini")],
      tools: [readAlerts]
    });
    const controller = new DurableRunController({ runtime: app.runtime, store });
    const queue = new DurableRunDueTaskScheduler({ // (1)
      controller,
      resolveRun: (plan) => ({
        agent: digest,
        input: { input: `Write the digest of the alerts since ${plan.dueState.lastRunAt}.` }
      })
    });
    const due = await runDueOmegaDurableTaskSchedules({ schedules: [current], queue, now }); // (2)
    const drained = await new DurableRunWorker({ controller, workerId: "nightly" }).run();
    const lastRunAt = advanceSchedule(scheduleFile, current, drained.runs);
    return { due, drained, lastRunAt };
  } finally {
    store.close();
  }
}

// Step 3: move lastRunAt to the due time of the newest night that finished.
function advanceSchedule(
  file: string,
  current: OmegaDurableTaskSchedule,
  runs: readonly DurableRunRecord[]
) {
  const dueTimes = runs
    .filter((run) => run.metadata?.durableTaskScheduleId === current.scheduleId) // (1)
    .map((run) => run.metadata?.durableTaskScheduleDueState as { nextRunAt?: string })
    .flatMap((state) => (state?.nextRunAt !== undefined ? [state.nextRunAt] : []))
    .sort();
  const newest = dueTimes.at(-1);
  if (newest === undefined || newest <= (current.lastRunAt ?? "")) return current.lastRunAt;
  writeFileSync(file, `${JSON.stringify({ ...current, lastRunAt: newest }, null, 2)}\n`); // (2)
  return newest;
}

// What cron runs: one tick per call, at the real time. The check passes a pinned clock instead.
export async function main(dir = ".", clock: readonly string[] = [new Date().toISOString()]) {
  const file = join(dir, "nightly.schedule.json");
  if (!existsSync(file)) writeFileSync(file, `${JSON.stringify(schedule, null, 2)}\n`);
  const ticks = [];
  for (const now of clock) {
    const { due, drained, lastRunAt } = await tick(dir, now);
    const ran = drained.runs.map((run) => `${run.metadata?.durableTaskEpochId} ${run.status}`);
    console.log(`${now.slice(5, 16).replace("T", " ")}  ${due.records[0]!.dueReason.padEnd(16)}  ` +
      `queued ${due.counts.queued}  ran ${ran.join(", ") || "nothing"}  lastRunAt ${lastRunAt}`);
    ticks.push({ due, drained, lastRunAt });
  }
  return ticks;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);

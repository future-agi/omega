// Step 5: triage the inbox every night. Cron runs `tick` every 15 minutes. A tick queues the
// night's run when due, retrying failed attempts up to the scheduler's limit; a worker runs the
// triage agent from step 2; the schedule file's lastRunAt moves on only after success.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DurableRunController,
  DurableRunDueTaskScheduler,
  DurableRunWorker,
  SqliteDurableRunStore,
  createOmega,
  createProviderFromModel,
  runDueOmegaDurableTaskSchedules,
  type DurableRunRecord,
  type ModelProvider,
  type OmegaDurableTaskSchedule
} from "@future-agi/omega-core";
import { TRIAGE, triageTools } from "./02-triage.ts";
import { openMailbox } from "./mailbox.ts";

export const schedule: OmegaDurableTaskSchedule = {
  scheduleId: "nightly-triage",
  taskId: "triage",
  cadence: "daily", // (1)
  lastRunAt: "2026-09-24T02:00:00.000Z"
};

/** One tick: queue the night's triage if it is due, then run what is queued. */
export async function tick(dir: string, provider: ModelProvider, now = new Date().toISOString()) {
  mkdirSync(dir, { recursive: true });
  const scheduleFile = join(dir, "nightly.schedule.json");
  if (!existsSync(scheduleFile)) {
    writeFileSync(scheduleFile, `${JSON.stringify(schedule, null, 2)}\n`);
  }
  const current = JSON.parse(readFileSync(scheduleFile, "utf8")) as OmegaDurableTaskSchedule;
  const store = await SqliteDurableRunStore.open(join(dir, "runs.sqlite"));
  try {
    const mailbox = openMailbox(join(dir, "mailbox.json"));
    const app = createOmega({ providers: [provider], tools: triageTools(mailbox) });
    const controller = new DurableRunController({ runtime: app.runtime, store });
    const triage = {
      id: "nightly-triage",
      name: "Triage",
      instructions: TRIAGE,
      model: provider.id,
      tools: ["list_inbox", "read_email", "triage_email", "draft_reply"] // (2)
    };
    const queue = new DurableRunDueTaskScheduler({
      controller,
      resolveRun: () => ({ agent: triage, input: { input: "Triage my inbox." } })
    });
    const due = await runDueOmegaDurableTaskSchedules({ schedules: [current], queue, now }); // (3)
    const drained = await new DurableRunWorker({ controller, workerId: "nightly" }).run();
    const lastRunAt = advance(scheduleFile, current, drained.runs);
    return { due, drained, lastRunAt };
  } finally {
    store.close();
  }
}

/** Move lastRunAt to the due time of the newest night that succeeded. */
function advance(
  file: string,
  current: OmegaDurableTaskSchedule,
  runs: readonly DurableRunRecord[]
) {
  const dueTimes = runs
    .filter((run) => run.status === "succeeded" && run.metadata?.durableTaskScheduleId === current.scheduleId)
    .map((run) => run.metadata?.durableTaskScheduleDueState as { nextRunAt?: string })
    .flatMap((state) => (state?.nextRunAt !== undefined ? [state.nextRunAt] : []))
    .sort();
  const newest = dueTimes.at(-1);
  if (newest === undefined || newest <= (current.lastRunAt ?? "")) return current.lastRunAt;
  writeFileSync(file, `${JSON.stringify({ ...current, lastRunAt: newest }, null, 2)}\n`);
  return newest;
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  dir = ".omega/inbox-assistant",
  clock: readonly string[] = [new Date().toISOString()]
) {
  const ticks = [];
  for (const now of clock) {
    const { due, drained, lastRunAt } = await tick(dir, provider, now);
    const ran = drained.runs.map((run) => `${run.metadata?.durableTaskEpochId} ${run.status}`);
    const when = now.slice(5, 16).replace("T", " ");
    const reason = due.records[0]!.dueReason.padEnd(16);
    console.log(`${when}  ${reason}  ran ${ran.join(", ") || "nothing"}  lastRunAt ${lastRunAt}`);
    ticks.push({ due, drained, lastRunAt });
  }
  return ticks;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}

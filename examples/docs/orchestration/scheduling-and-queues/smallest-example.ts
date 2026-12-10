// The smallest schedule: a daily task queued as a durable run when it is due. Each check plans
// the schedule; a due epoch is queued once, however often the check runs that night; a worker
// runs it.
import {
  DurableRunController,
  DurableRunDueTaskScheduler,
  DurableRunWorker,
  InMemoryDurableRunStore,
  createOmega,
  createProviderFromModel,
  runDueOmegaDurableTaskSchedules,
  type OmegaDurableTaskSchedule
} from "@omega/core";

export async function main() {
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const controller = new DurableRunController({
    runtime: app.runtime,
    store: new InMemoryDurableRunStore()
  });
  const digest = {
    id: "nightly-digest",
    name: "Nightly digest",
    instructions: "Summarize last night's alerts in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: []
  };
  const queue = new DurableRunDueTaskScheduler({ // (1)
    controller,
    resolveRun: (plan) => ({
      agent: digest,
      input: { input: `Write the digest for ${plan.nextEpochId}.` }
    })
  });
  const schedules: OmegaDurableTaskSchedule[] = [{
    scheduleId: "nightly",
    taskId: "digest",
    cadence: "daily", // (2)
    lastRunAt: "2026-09-24T02:00:00.000Z"
  }];

  const checks = ["2026-09-25T01:45:00Z", "2026-09-25T02:00:07Z", "2026-09-25T02:15:00Z"];
  for (const now of checks) {
    const receipt = await runDueOmegaDurableTaskSchedules({ schedules, queue, now }); // (3)
    const [record] = receipt.records;
    console.log(`${now.slice(11, 16)} ${record!.dueReason}: queued ${receipt.counts.queued}, ` +
      `already queued ${receipt.counts.alreadyQueued} (${record!.nextEpochId})`);
  }
  const worker = await new DurableRunWorker({ controller }).run();
  for (const run of worker.runs) console.log(`worker: ${run.status}: ${run.output?.content}`);
  return worker;
}

if (process.argv[1] === import.meta.filename) await main();

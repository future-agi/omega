// DurableRunDueTaskSchedulerOptions: the queue port that turns a due plan into a durable run.
// resolveRun decides the agent and input for each plan, and may submit it paused.
import {
  DurableRunController,
  DurableRunDueTaskScheduler,
  InMemoryDurableRunStore,
  createOmega,
  runDueOmegaDurableTaskSchedules
} from "@omega/core";

export async function main() {
  const store = new InMemoryDurableRunStore();
  const controller = new DurableRunController({ runtime: createOmega().runtime, store });
  const agent = { id: "reporter", name: "Reporter", instructions: "Report.", model: "echo" };
  const queue = new DurableRunDueTaskScheduler({
    controller, // (1)
    resolveRun: (plan) =>
      plan.taskId === "unknown"
        ? undefined
        : {
            agent,
            input: { input: `Report for ${plan.nextEpochId}` },
            paused: plan.taskId === "board-pack", // (2)
            reason: `due: ${plan.dueReason}`,
            metadata: { team: "finance" }
          }
  });

  const now = "2026-09-25T08:00:00.000Z";
  await runDueOmegaDurableTaskSchedules({
    now,
    queue,
    schedules: [
      { scheduleId: "daily-kpis", taskId: "kpis", cadence: "daily" },
      { scheduleId: "board", taskId: "board-pack", cadence: "weekly" }
    ]
  });
  let unresolved = "";
  try {
    const schedules = [{ scheduleId: "x", taskId: "unknown", cadence: "daily" as const }];
    await runDueOmegaDurableTaskSchedules({ now, queue, schedules });
  } catch (error) {
    unresolved = (error as Error).message;
  }
  return { runs: await store.list(), unresolved };
}

if (process.argv[1] === import.meta.filename) await main();

// RunDueOmegaDurableTaskSchedulesInput: plan every schedule and queue the due ones through a queue
// port, at most `limit` per call. `force` makes every schedule due; `metadata` goes on every plan.
import {
  runDueOmegaDurableTaskSchedules,
  type OmegaDurableTaskSchedule,
  type OmegaDurableTaskDueRunQueuePort
} from "@omega/core";

export async function main() {
  const queued: string[] = [];
  const queue: OmegaDurableTaskDueRunQueuePort = { // (1)
    async queueDueTask(_plan, { scheduleRunKey }) {
      if (queued.includes(scheduleRunKey)) return false;
      queued.push(scheduleRunKey);
      return true;
    }
  };
  const schedules: OmegaDurableTaskSchedule[] = ["a", "b", "c"].map((id) => ({
    scheduleId: `sync-${id}`,
    taskId: `sync-${id}`,
    cadence: "hourly"
  }));
  schedules.push({ scheduleId: "on-release", taskId: "smoke-test", cadence: "release" });

  const now = "2026-09-25T09:00:00.000Z";
  const first = await runDueOmegaDurableTaskSchedules({ schedules, queue, now, limit: 2 }); // (2)
  const second = await runDueOmegaDurableTaskSchedules({ schedules, queue, now, limit: 2 });
  const forced = await runDueOmegaDurableTaskSchedules({
    schedules: schedules.slice(3),
    queue,
    now,
    force: true, // (3)
    metadata: { reason: "release 2.4.0 shipped" }
  });
  return { first, second, forced, queued };
}

if (process.argv[1] === import.meta.filename) await main();

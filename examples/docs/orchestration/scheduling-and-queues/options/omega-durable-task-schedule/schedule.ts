// OmegaDurableTaskSchedule and PlanOmegaDurableTaskScheduleInput: a schedule names a task and its
// cadence; the plan says whether it is due and names the next epoch. Fields given to the planner
// override the schedule's.
import { planOmegaDurableTaskSchedule, type OmegaDurableTaskSchedule } from "@omega/core";

export async function main() {
  const schedule: OmegaDurableTaskSchedule = {
    scheduleId: "weekly-billing",
    taskId: "billing-run",
    cadence: "weekly",
    lastRunAt: "2026-09-18T06:00:00.000Z",
    lastEpochId: "billing-20260918T060000Z", // (1)
    epochPrefix: "billing", // (2)
    expectedStepIds: ["collect", "invoice", "email"],
    metadata: { owner: "finance" }
  };
  const now = "2026-09-25T06:30:00.000Z";
  const plan = planOmegaDurableTaskSchedule({ schedule, now });
  const overridden = planOmegaDurableTaskSchedule({
    schedule,
    now,
    intervalMs: 14 * 24 * 60 * 60 * 1_000, // (3)
    metadata: { run: "manual-check" }
  });
  const bare = planOmegaDurableTaskSchedule({ taskId: "cleanup", cadence: "hourly", now }); // (4)
  return { plan, overridden, bare };
}

if (process.argv[1] === import.meta.filename) await main();

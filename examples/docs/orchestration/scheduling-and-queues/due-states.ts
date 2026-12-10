// What a schedule decides at a given moment: planOmegaDurableTaskSchedule for several cadences and
// last-run times, printed as a table. Nothing is queued.
import { planOmegaDurableTaskSchedule, type PlanOmegaDurableTaskScheduleInput } from "@omega/core";

const cases: [string, PlanOmegaDurableTaskScheduleInput][] = [
  ["manual (the default)", { taskId: "report" }],
  ["manual, forced", { taskId: "report", force: true }],
  ["release", { taskId: "report", cadence: "release" }],
  ["daily, never run", { taskId: "report", cadence: "daily" }],
  ["daily, ran 23 h ago", { taskId: "report", cadence: "daily", lastRunAt: "2026-09-24T03:00Z" }],
  ["daily, ran 24 h ago", { taskId: "report", cadence: "daily", lastRunAt: "2026-09-24T02:00Z" }],
  ["hourly, ran 2.5 h ago", {
    taskId: "report", cadence: "hourly", lastRunAt: "2026-09-24T23:30Z"
  }],
  ["interval 15 min", {
    taskId: "report", cadence: "interval", intervalMs: 900_000, lastRunAt: "2026-09-25T01:40:00Z"
  }]
];

export async function main() {
  const now = "2026-09-25T02:00:00.000Z";
  const rows = cases.map(([label, input]) => {
    const plan = planOmegaDurableTaskSchedule({ ...input, now });
    const due = plan.due ? "yes" : "no";
    return `| ${label} | ${due} | \`${plan.dueReason}\` | \`${plan.nextEpochId}\` |`;
  });
  let missing = "";
  try {
    planOmegaDurableTaskSchedule({ taskId: "report", cadence: "interval", now });
  } catch (error) {
    missing = (error as Error).message;
  }
  const header = [
    "| Schedule, at 02:00 | Due | Reason | Next epoch |",
    "| --- | --- | --- | --- |"
  ];
  const table = [...header, ...rows];
  console.log([...table, "", `interval without intervalMs: ${missing}`].join("\n"));
  return { rows, missing };
}

if (process.argv[1] === import.meta.filename) await main();

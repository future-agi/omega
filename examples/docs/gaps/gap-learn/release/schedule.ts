// Schedule them: cron fires the online-eval worker four times across two nights. The run store
// holds the last start, so only the due calls run; the others return `skipped`.
import { join } from "node:path";
import {
  FileAgentReleaseOnlineEvalWorkerRunStore,
  FileAgentReleaseRegistry,
  runAgentReleaseOnlineEvalWorkerCycle,
  type AgentReleaseOnlineEvalWorkerSchedule
} from "@omega/core";

export async function main(dir: string) {
  const registry = new FileAgentReleaseRegistry(join(dir, "releases.json"));
  const runStore = new FileAgentReleaseOnlineEvalWorkerRunStore(join(dir, "runs.json")); // (1)
  const DAY = 24 * 60 * 60 * 1000;
  const schedule: AgentReleaseOnlineEvalWorkerSchedule = {
    id: "staging-nightly", intervalMs: DAY, environment: "staging"
  };
  const firings = ["2026-09-27T02:00", "2026-09-27T02:15", "2026-09-28T01:59", "2026-09-28T02:00"];
  for (const firing of firings) {
    const run = await runAgentReleaseOnlineEvalWorkerCycle({ // (2)
      schedule,
      releases: await registry.listReleases({ environment: "staging" }),
      observations: [],
      runStore,
      now: `${firing}:00.000Z`
    });
    const next = run.status === "skipped" ? `, due at ${run.due.nextRunAt?.slice(0, 16)}` : "";
    console.log(`${firing}: ${run.status}${next}`);
  }
  const recorded = await runStore.listRuns({ scheduleId: schedule.id }); // (3)
  console.log(`runs recorded: ${recorded.length}`);
}

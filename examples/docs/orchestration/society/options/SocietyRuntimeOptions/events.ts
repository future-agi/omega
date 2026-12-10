// SocietyRuntimeOptions: onMemberEvent and memberTaskLifecycle. One run with both; a second in
// which the lifecycle's beforeTask refuses the review.
import { runSociety, type SocietyMemberEvent } from "@omega/core";
import { base, CANDIDATES, GOAL } from "../crew.ts";

export async function main() {
  const stream: string[] = [];
  const lifecycle: string[] = [];
  await runSociety(GOAL, CANDIDATES, {}, {
    ...base(),
    onMemberEvent: (event: SocietyMemberEvent) => { // (1)
      stream.push(`${event.kind} ${event.memberId} ${event.subtaskId}`);
    },
    memberTaskLifecycle: { // (2)
      runId: "nightly-7",
      nodeId: "sqlite-desk",
      depth: 0,
      beforeTask: async (task) => { lifecycle.push(`before ${task.taskId} (${task.subtaskId})`); },
      afterTask: async (task) => { lifecycle.push(`after ${task.taskId} ${task.outcome}`); }
    }
  });

  let refused = "";
  try {
    await runSociety(GOAL, CANDIDATES, {}, {
      ...base(),
      memberTaskLifecycle: {
        runId: "nightly-8",
        nodeId: "sqlite-desk",
        depth: 0,
        beforeTask: async (task) => {
          if (task.subtaskId === "review") throw new Error("task ledger unavailable"); // (3)
        }
      }
    });
  } catch (error) {
    refused = (error as Error).message;
  }
  return { stream, lifecycle, refused };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

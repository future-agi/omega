// DelegateSocietyOptions: onSocietyEvent, beforeNode, afterNode, beforeMemberTask, afterMemberTask,
// includeReplayEvents, mesh, runId, idGen, clock and signal. What a host sees while a delegation
// runs, and what it can pin down for replay.
import {
  createDelegateSocietyTool,
  createMockDecompositionProvider,
  type DelegateSocietyOptions,
  type ModelProvider
} from "@omega/core";
import { callTool } from "../delegate-call.ts";

const members: ModelProvider = {
  id: "members", supports: ["text"], billing: "free", generate: async () => ({ content: "Noted." })
};
const PLAN = ["prices", "limits"].map((id) => ({
  id, objective: `List the ${id} of each tier`, role: "explore", dependsOn: [], successCriterion: id
}));

function build(options: Partial<DelegateSocietyOptions>) {
  return createDelegateSocietyTool({
    workerProvider: members,
    decompositionProvider: createMockDecompositionProvider(PLAN),
    maxPeerRounds: 0,
    workerExecutor: async ({ subtaskId }) => `listed ${subtaskId}`,
    ...options
  });
}

export async function main() {
  const live: string[] = [];
  const persisted: string[] = [];
  let serial = 0;
  const tool = build({
    runId: "plans-run-1", // (1)
    idGen: () => `node-${++serial}`,
    clock: () => Date.parse("2026-09-25T09:00:00.000Z"),
    onSocietyEvent: (event) => live.push(`${event.sequence} ${event.kind} ${event.nodeId}`), // (2)
    beforeNode: async (node) => { persisted.push(`node ${node.nodeId} start`); }, // (3)
    afterNode: async (node) => { persisted.push(`node ${node.nodeId} ${node.outcome}`); },
    beforeMemberTask: async (task) => { persisted.push(`task ${task.taskId} start`); },
    afterMemberTask: async (task) => { persisted.push(`task ${task.taskId} ${task.outcome}`); },
    includeReplayEvents: true, // (4)
    mesh: { enabled: true }
  });
  const result = await callTool(tool, { task: "Compare the plan tiers" });

  const quiet = await callTool(build({}), { task: "Compare the plan tiers" });
  const controller = new AbortController();
  controller.abort();
  const cancelled = await callTool(
    build({ signal: controller.signal }),
    { task: "Compare the plan tiers" }
  );

  return {
    runId: result.runId,
    live,
    persisted,
    replayEvents: result.events?.length,
    eventCount: result.resultMeta?.eventCount,
    mesh: result.mesh?.stats,
    quietHasEvents: quiet.events !== undefined,
    quietEventCount: quiet.resultMeta?.eventCount,
    cancelled: { ok: cancelled.ok, message: cancelled.message }
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

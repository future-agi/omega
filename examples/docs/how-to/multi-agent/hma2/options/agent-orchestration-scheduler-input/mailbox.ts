// Options example: AgentOrchestrationSchedulerInput, the fields for one cycle and its dispatch:
// plan, trace, mailboxStore, mailboxSession, claimer, clock and metadata.
import {
  InMemoryAgentMailboxStore,
  createAgentMailboxSession,
  createAgentOrchestrationPlan,
  createAgentOrchestrationProgressEvents,
  createAgentOrchestrationScheduler,
  createAgentOrchestrationTrace
} from "@omega/core";

export const plan = createAgentOrchestrationPlan({
  planId: "notes",
  createdAt: "2026-09-25T09:00:00.000Z",
  objective: "Ship the 2.4.0 release notes.",
  participants: [
    { id: "agent:lead", kind: "human" },
    { id: "agent:writer", kind: "agent" }
  ],
  workItems: [
    { id: "draft", title: "Draft", objective: "Draft the notes.", ownerId: "agent:writer" },
    { id: "announce", title: "Announce", objective: "Write the post.", ownerId: "agent:writer" }
  ],
  mergeStrategy: "owner_integrates",
  learningLoop: { mode: "off" }
});

export function finishedTrace() {
  const trace = createAgentOrchestrationTrace(plan);
  const done = ["draft", "announce"].flatMap((workItemId) =>
    createAgentOrchestrationProgressEvents({ plan, workItemId, status: "merged" })
  );
  return { ...trace, events: [...trace.events, ...done] };
}

export async function main() {
  const mailboxStore = new InMemoryAgentMailboxStore();
  const mailboxSession = await mailboxStore.saveSession(createAgentMailboxSession({ // (1)
    objective: plan.objective,
    participants: [
      { endpoint: { id: "agent:lead", kind: "human" }, role: "main" },
      { endpoint: { id: "agent:writer", kind: "agent" }, role: "worker" }
    ]
  }));
  const ticks = ["2026-09-25T11:00:00.000Z", "2026-09-25T11:00:01.000Z"];
  const scheduler = createAgentOrchestrationScheduler({
    plan,
    trace: finishedTrace(), // (2)
    mailboxStore,
    mailboxSession,
    claimer: { id: "agent:writer", kind: "agent" }, // (3)
    clock: () => ticks.shift() ?? "2026-09-25T11:00:02.000Z", // (4)
    metadata: { run: "nightly-42" }
  });
  const cycle = await scheduler.runCycle();
  const deliveries = await mailboxStore.listDeliveries({ sessionId: mailboxSession.id });
  return { cycle, deliveries };
}

if (process.argv[1] === import.meta.filename) await main();

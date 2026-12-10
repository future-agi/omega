// How-to "Run an orchestration plan": load a plan, run one gated cycle before the work is done,
// record the finished work as a trace, and run the cycle again. `omega orchestrate run` runs the
// same cycle from the plan file and the trace file this code writes.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  FileAgentMailboxStore,
  createAgentMailboxSession,
  createAgentOrchestrationPlan,
  createAgentOrchestrationProgressEvents,
  createAgentOrchestrationScheduler,
  createAgentOrchestrationTrace,
  type AgentOrchestrationPlan,
  type InteractionTrace
} from "@omega/core";

// Step 2: run one cycle and report each gate.
export async function runGate(plan: AgentOrchestrationPlan, trace?: InteractionTrace) {
  const scheduler = createAgentOrchestrationScheduler({ plan, ...(trace ? { trace } : {}) });
  const cycle = await scheduler.runCycle(); // (1)
  const blocked = cycle.orchestrationReceipt.gates.filter((gate) => gate.status === "blocked");
  const names = blocked.map((gate) => gate.phase).join(", ") || "none";
  console.log(`${cycle.status}; blocked gates: ${names}`);
  return cycle;
}

// Step 3: record the finished work as a trace.
export function recordFinished(
  plan: AgentOrchestrationPlan,
  finished: Record<string, string[]>, // work item id -> the evidence it produced
  at = new Date().toISOString()
): InteractionTrace {
  const trace = createAgentOrchestrationTrace(plan); // (1)
  const done = Object.entries(finished).flatMap(([workItemId, evidenceRefs]) =>
    createAgentOrchestrationProgressEvents({
      plan,
      workItemId,
      status: "merged", // (2)
      evidenceRefs,
      timestamp: at
    })
  );
  return { ...trace, events: [...trace.events, ...done] };
}

// Step 4: gate, record, gate again, and save the trace for the CLI.
export const PLAN_FILE = new URL("./release.plan.json", import.meta.url);

export async function main(traceFile = ".omega/release.trace.json", at?: string) {
  const plan = createAgentOrchestrationPlan(JSON.parse(readFileSync(PLAN_FILE, "utf8")));
  const before = await runGate(plan);
  const trace = recordFinished(plan, {
    draft: ["notes/2.4.0.md"],
    announce: ["blog/2.4.0.md"]
  }, at);
  const after = await runGate(plan, trace);
  mkdirSync(dirname(traceFile), { recursive: true });
  writeFileSync(traceFile, `${JSON.stringify(trace, null, 2)}\n`); // (1)
  return { plan, before, trace, after };
}

// Variation: with the learning loop on, also record what each finished item taught.
export function recordLearned(
  plan: AgentOrchestrationPlan,
  finished: Record<string, { evidence: string[]; learned: string[] }>,
  at = new Date().toISOString()
): InteractionTrace {
  const trace = createAgentOrchestrationTrace(plan);
  const done = Object.entries(finished).flatMap(([workItemId, { evidence, learned }]) =>
    createAgentOrchestrationProgressEvents({
      plan,
      workItemId,
      status: "merged",
      evidenceRefs: evidence,
      learnedMemoryRefs: learned, // (1)
      timestamp: at
    })
  );
  return { ...trace, events: [...trace.events, ...done] };
}

// Variation: deliver the plan's delegations into the store `omega agent-mailbox` reads.
export async function dispatchInto(
  plan: AgentOrchestrationPlan,
  trace: InteractionTrace,
  storeFile = ".omega/agent-mailboxes.json"
) {
  const mailboxStore = new FileAgentMailboxStore(storeFile);
  const mailboxSession = await mailboxStore.saveSession(createAgentMailboxSession({
    objective: plan.objective,
    participants: plan.participants.map(({ endpoint }) => ({
      endpoint,
      role: endpoint.id === plan.initiator.id ? "main" : "worker"
    }))
  }));
  const scheduler = createAgentOrchestrationScheduler({ plan, trace, mailboxStore, mailboxSession });
  const cycle = await scheduler.runCycle(); // (1)
  return { cycle, sessionId: mailboxSession.id };
}

if (process.argv[1] === import.meta.filename) await main();

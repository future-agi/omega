// Follow a nested run on the managed observation lane: the root drive delegates one question to a
// member run, and each observation is attributed to the host, the root run or the member.
import {
  createAgentLoopExecutor,
  type ManagedRuntimeObservation,
  type ManagedTaskExecutionContext
} from "@omega/core/harness-os-managed-agents";
import { createProviderFromModel, tool } from "@omega/core";

/** Group one drive's observations by who produced them. */
export function attribute(observed: readonly ManagedRuntimeObservation[]) {
  const rows = new Map<string, ManagedRuntimeObservation[]>();
  const members = new Map<string, string>(); // join key -> member label
  const runs = new Map<string, string>(); // runId -> label
  const drives = new Map<string, ManagedRuntimeObservation[]>();
  for (const o of observed) {
    const drive = o.driveId ?? "legacy"; // (1)
    drives.set(drive, [...(drives.get(drive) ?? []), o]);
  }
  for (const drive of drives.values()) {
    for (const o of [...drive].sort((a, b) => a.seq - b.seq)) { // (2)
      if (o.kind === "subagent.started") {
        members.set(`${o.taskId}:nested:${o.data["nestedSessionId"]}`, `member ${o.data["nestedSessionId"]}`); // (3)
      }
      if (o.kind === "run.started" && o.runId !== o.driveId) {
        runs.set(o.runId, members.get(String(o.data["sessionId"])) ?? "root run"); // (4)
      }
      const label = o.runId === o.driveId ? "host" : (runs.get(o.runId) ?? "unknown"); // (5)
      rows.set(label, [...(rows.get(label) ?? []), o]);
    }
  }
  return rows;
}

export async function main(ctx: ManagedTaskExecutionContext) {
  const observed: ManagedRuntimeObservation[] = [];
  const executor = createAgentLoopExecutor({
    provider: createProviderFromModel("openai:gpt-4o-mini"),
    buildTools: (_provider, _spec, _task, nested) => [
      tool({
        name: "ask_shipping",
        description: "Ask the shipping specialist.",
        inputSchema: { type: "object", properties: { question: { type: "string" } } },
        annotations: { readOnly: true, approval: { mode: "never" } },
        execute: async ({ question }: { question: string }) => {
          const member = await nested.run({ // (6)
            agentId: "shipping",
            name: "Shipping specialist",
            instructions: "Answer shipping questions.",
            input: question,
            toolNames: [],
            sessionId: "shipping-1"
          });
          return { answer: typeof member.content === "string" ? member.content : "" };
        }
      })
    ],
    observations: { sink: { record: (observation) => observed.push(observation) } }
  });
  const outcome = await executor.executeTask(ctx);
  const rows = attribute(observed);
  for (const [label, list] of rows) {
    const kinds = list.map((o) => o.kind).filter((kind) => !kind.startsWith("model."));
    console.log(`${label.padEnd(18)} ${String(list.length).padStart(2)}  ${kinds.join(", ")}`);
  }
  return { outcome, observed, rows };
}

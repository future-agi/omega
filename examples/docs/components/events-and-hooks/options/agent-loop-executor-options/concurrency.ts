// toolConcurrency and maxConcurrentNestedRuns: how many read-only tool calls, and how many nested
// agent runs, one drive runs at the same time.
import { createProviderFromModel, tool } from "@omega/core";
import {
  createAgentLoopExecutor,
  defaultBuildAgentSpec,
  type AgentLoopExecutorOptions,
  type ManagedNestedAgentRuntime,
  type ManagedRuntimeObservation,
  type ManagedTaskExecutionContext
} from "@omega/core/harness-os-managed-agents";

type Settings = Pick<
  AgentLoopExecutorOptions,
  "toolConcurrency" | "maxConcurrentNestedRuns" | "buildAgentSpec"
>;
const readOnly = { readOnly: true, approval: { mode: "never" as const } };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function drive(ctx: ManagedTaskExecutionContext, settings: Settings) {
  let running = 0;
  let mostLookups = 0;
  let releaseAll = () => {};
  const allThreeRunning = new Promise<void>((resolve) => { releaseAll = resolve; });
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order.",
    inputSchema: { type: "object", properties: { orderId: { type: "string" } } },
    annotations: readOnly,
    execute: async () => {
      running += 1;
      mostLookups = Math.max(mostLookups, running);
      if (running === 3) releaseAll();
      await Promise.race([allThreeRunning, sleep(1000)]); // (1)
      running -= 1;
      return { status: "packed" };
    }
  });
  const askTeam = (nested: ManagedNestedAgentRuntime) =>
    tool({
      name: "ask_team",
      description: "Ask the shipping, billing and returns specialists.",
      inputSchema: { type: "object", properties: { question: { type: "string" } } },
      annotations: readOnly,
      execute: async ({ question }: { question: string }) => {
        const roles = ["shipping", "billing", "returns"];
        const runs = roles.map((role) =>
          nested.run({
            agentId: role,
            name: `${role} specialist`,
            instructions: `Answer ${role} questions.`,
            input: question,
            toolNames: [],
            sessionId: role
          })
        );
        const answers = (await Promise.all(runs)).map((run) => String(run.content)); // (2)
        return { answers };
      }
    });
  const observed: ManagedRuntimeObservation[] = [];
  const executor = createAgentLoopExecutor({
    provider: createProviderFromModel("openai:gpt-4o-mini"),
    buildTools: (_provider, _spec, _context, nested) => [lookupOrder, askTeam(nested)],
    observations: { sink: { record: (observation) => observed.push(observation) } },
    ...settings
  });
  await executor.executeTask(ctx);
  const members = observed
    .filter((observation) => observation.kind === "subagent.started")
    .map((observation) => Number(observation.data["concurrentRuns"])); // (3)
  return `lookups at once: ${mostLookups}, members at once: ${Math.max(...members)}`;
}

export async function main(newContext: () => Promise<ManagedTaskExecutionContext>) {
  const noAgentOverride: Settings["buildAgentSpec"] = (spec, provider, tools) => {
    const { toolConcurrency: _ignored, ...agent } = defaultBuildAgentSpec(spec, provider, tools);
    return agent; // (4)
  };
  const settings: Record<string, Settings> = {
    "defaults": {},
    "toolConcurrency 1": { toolConcurrency: 1 },
    "toolConcurrency 1, own agent spec": { toolConcurrency: 1, buildAgentSpec: noAgentOverride },
    "maxConcurrentNestedRuns 1": { maxConcurrentNestedRuns: 1 }
  };
  const lines: string[] = [];
  for (const [label, each] of Object.entries(settings)) {
    lines.push(`${label.padEnd(34)} ${await drive(await newContext(), each)}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

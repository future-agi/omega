// A team that builds its own tools. An analyst agent lacks a percentile tool and asks to forge
// one; an approval policy lets it forge analysis tools but not a paging tool. The forged tool is
// tested, saved to a store the team shares, and scored on every call. A reviewer agent loads it
// on its first turn and starts with what the team learned about the other tools.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileToolHealthStore,
  RuntimeToolForge,
  RuntimeToolSkill,
  ToolHealthLedger,
  VersionedFileForgedToolStore,
  createIterativeCodegenFromProvider,
  createProviderFromModel,
  renderToolSkillSummary,
  runAgent,
  tool,
  type RunOutput,
  type ToolApprovalHandler
} from "@omega/core";

const LATENCY_MS: Record<string, number[]> = {
  checkout: [120, 95, 310, 101, 99, 250, 102, 97, 400, 110],
  search: [80, 85, 90, 300, 82]
};
export const fetchLatency = tool({
  name: "fetch_latency",
  description: "Latency samples in ms for a service: checkout or search.",
  inputSchema: { service: "string" },
  execute: ({ service }: { service: string }) => {
    const samples = LATENCY_MS[service];
    if (!samples) throw new Error(`Unknown service ${service}. Known: checkout, search.`);
    return { service, samples };
  }
});

export const forgePolicy: ToolApprovalHandler = (request) => { // (1)
  const capability = String(request.arguments.capability ?? "");
  const reviewerId = "platform-team";
  return /latency|percentile/.test(capability)
    ? { approved: true, reviewerId }
    : { approved: false, reason: "Only read-only analysis tools may be forged.", reviewerId };
};

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const dir = await mkdtemp(join(tmpdir(), "omega-team-tools-"));
  try {
    const writer = createProviderFromModel(model); // (2)
    const health = new ToolHealthLedger(new FileToolHealthStore(join(dir, "tool-health.json")));
    const teamForge = () =>
      new RuntimeToolForge({
        codegen: createIterativeCodegenFromProvider(writer, {
          id: "tool-writer",
          name: "Tool writer",
          instructions: "Tool writer.",
          model: writer.id
        }),
        store: new VersionedFileForgedToolStore(join(dir, "team-tools.json")), // (3)
        health
      });
    const skill = new RuntimeToolSkill({ minObservationsForHint: 2 }); // (4)

    const analyst = await runAgent(
      {
        name: "Latency analyst",
        instructions:
          "Get samples with fetch_latency. Compute with tools only; if a tool is missing, call " +
          "forge_tool. Page the on-call when p95 is over 300 ms.",
        model,
        tools: [fetchLatency]
      },
      "Is checkout-api's p95 latency over 300 ms?",
      {
        toolForgeEngine: teamForge(),
        toolSkill: skill,
        approvalRequired: (t) => (t?.name === "forge_tool" ? "New code needs review." : undefined),
        approveTool: forgePolicy, // (5)
        maxTurns: 8
      }
    );

    const shared = teamForge(); // (6)
    const reviewer = await runAgent(
      {
        name: "Reviewer",
        instructions: "Recheck latency claims with your tools. Do not write code.",
        model,
        tools: [fetchLatency, ...shared.registeredTools()] // (7)
      },
      "What is the p95 latency of search?",
      { toolSkill: skill, maxTurns: 5 }
    );
    return report(analyst, reviewer, shared, health, skill);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function report(
  analyst: RunOutput,
  reviewer: RunOutput,
  shared: RuntimeToolForge,
  health: ToolHealthLedger,
  skill: RuntimeToolSkill
) {
  const describe = (run: RunOutput) =>
    run.toolResults.map((call) => {
      const approval = call.metadata?.approval as { approved?: boolean } | undefined;
      const note = approval?.approved === false ? " (refused)" : call.ok ? "" : " (failed)";
      return `${call.name}${note}`;
    });
  const p95 = health.get("p95_latency");
  const lines = [
    `analyst called: ${describe(analyst).join(", ")}`,
    `analyst: ${analyst.content}`,
    `team store: ${shared.registeredTools().map((t) => t.name).join(", ")}`,
    `reviewer called: ${describe(reviewer).join(", ")}`,
    `reviewer: ${reviewer.content}`,
    `p95_latency health: ${p95.calls} calls, ${p95.errorCalls} errors, ${p95.emptyCalls} empty`,
    ...renderToolSkillSummary(skill.summary()).split("\n").map((line) => `skill: ${line}`)
  ];
  for (const line of lines) console.log(line);
  return { lines, analyst, reviewer };
}

if (process.argv[1] === import.meta.filename) await main();

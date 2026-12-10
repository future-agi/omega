// SocietyRuntimeOptions: decompositionProvider, decompositionAuthority, minimumSubtasks,
// successCriteria and childHandoffs. A planner that returns no usable plan, then a recording
// planner that shows what it was asked.
import { runSociety, type ModelProvider, type SocietyChildHandoff } from "@omega/core";
import { base, CANDIDATES, GOAL, PLAN } from "../crew.ts";

const vague: ModelProvider = {
  id: "vague-planner",
  supports: ["text"],
  billing: "free",
  generate: async () => ({ content: "Sure, the team should just look into it." }) // (1)
};

export async function main() {
  const replaced = await runSociety(GOAL, CANDIDATES, {}, {
    ...base(),
    decompositionProvider: vague,
    minimumSubtasks: 3 // (2)
  });

  let refused = "";
  try {
    await runSociety(GOAL, CANDIDATES, {}, {
      ...base(),
      decompositionProvider: vague,
      decompositionAuthority: "fixed" // (3)
    });
  } catch (error) {
    refused = (error as Error).message.split(":")[0]!;
  }

  let asked = "";
  const recording: ModelProvider = {
    id: "recording-planner",
    supports: ["text"],
    billing: "free",
    generate: async (request) => {
      asked = String(request.messages.at(-1)?.content ?? "");
      return { content: JSON.stringify({ mode: "society", rationale: "fixed", subtasks: PLAN }) };
    }
  };
  const earlier: SocietyChildHandoff = {
    runId: "run-7",
    nodeId: "pricing-team",
    goal: "Collect the plan prices",
    successCriteria: ["every tier has a price"],
    runStatus: "completed",
    succeeded: true,
    terminationReason: "completed",
    artifact: "Starter $10, Team $25"
  };
  await runSociety(GOAL, CANDIDATES, {}, {
    ...base(),
    decompositionProvider: recording,
    successCriteria: ["every fact cites sqlite.org"], // (4)
    childHandoffs: [earlier] // (5)
  });

  return {
    replacedLanes: replaced.dispatchedSubtasks.map((lane) => lane.id),
    diagnostics: (replaced.decompositionDiagnostics ?? []).map((entry) => entry.code),
    refused,
    plannerSawCriteria: asked.includes('["every fact cites sqlite.org"]'),
    plannerSawChild: asked.includes("pricing-team")
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

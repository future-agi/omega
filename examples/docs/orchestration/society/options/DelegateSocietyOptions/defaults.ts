// DelegateSocietyOptions: workerProvider, emergenceProvider, decompositionProvider, defaultRoles,
// assignmentPolicy, debateFanOut, debateRounds, debateJudge, maxPeerRounds and minimumMemberResults.
// The same delegation with the tool's defaults and with each one changed.
import {
  createDelegateSocietyTool,
  createMockDecompositionProvider,
  type DelegateSocietyOptions,
  type ModelProvider
} from "@omega/core";
import { callTool, lanes } from "../delegate-call.ts";

const PLAN = ["prices", "limits"].map((id) => ({
  id,
  objective: `List the ${id} of each plan tier`,
  role: "explore",
  dependsOn: [],
  successCriterion: `every tier has its ${id}`
}));

export async function main() {
  let modelCalls = 0;
  const members: ModelProvider = { // (1)
    id: "members",
    supports: ["text"],
    billing: "free",
    generate: async () => { modelCalls += 1; return { content: "Noted." }; }
  };
  const vague: ModelProvider = {
    id: "vague-planner",
    supports: ["text"],
    billing: "free",
    generate: async () => ({ content: "Just look into it." })
  };
  const delegate = async (options: Partial<DelegateSocietyOptions>) => {
    modelCalls = 0;
    const tool = createDelegateSocietyTool({
      workerProvider: members,
      decompositionProvider: createMockDecompositionProvider(PLAN), // (2)
      workerExecutor: async ({ subtaskId }) => `listed ${subtaskId}`,
      ...options
    });
    const result = await callTool(tool, { task: "Compare the plan tiers" });
    return {
      lanes: lanes(result),
      memberModelCalls: modelCalls,
      ...(result.planSubstituted === true ? { planSubstituted: true } : {})
    };
  };

  const answers: string[] = [];
  const judged: string[] = [];
  const debate = await delegate({
    assignmentPolicy: "debate", // (5)
    debateFanOut: 2,
    debateRounds: 1,
    debateJudge: ({ subtaskId, answers: final }) => {
      judged.push(subtaskId);
      return final.at(-1)!.memberId;
    },
    workerExecutor: async ({ subtaskId, assignee }) => {
      answers.push(`${subtaskId}:${assignee}`);
      return `listed ${subtaskId}`;
    },
    maxPeerRounds: 0
  });

  return {
    defaults: await delegate({}), // (3)
    direct: await delegate({ assignmentPolicy: "direct" }),
    noPeerRound: await delegate({ maxPeerRounds: 0 }),
    namedRoles: await delegate({ defaultRoles: ["pricing", "limits"], maxPeerRounds: 0 }),
    flatBids: await delegate({
      emergenceProvider: { ...vague, generate: async () => ({ content: '{"fitScore": 50}' }) },
      assignmentPolicy: "direct",
      maxPeerRounds: 0
    }),
    // No helper society (defaultDepth 0): a substituted plan is a struggle, so with depth left the tree
    // would grow a helper that runs the same fallback lanes again.
    vaguePlan: await delegate({ decompositionProvider: vague, maxPeerRounds: 0, defaultDepth: 0 }),
    vaguePlanThreeLanes: await delegate({
      decompositionProvider: vague,
      minimumMemberResults: 3, // (4)
      maxPeerRounds: 0,
      defaultDepth: 0
    }),
    debate: { ...debate, answers, judged }
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

// SocietyRuntimeOptions: assignmentPolicy, debateFanOut, debateRounds, maxPeerRounds and
// maxConcurrentSubtasks. Three independent research lanes, assigned and paced four ways.
import {
  createMockDecompositionProvider,
  runSociety,
  type SocietyRunResult,
  type SocietyRuntimeOptions
} from "@omega/core";
import { base, CANDIDATES, GOAL, runs } from "../crew.ts";

const LANES = ["pricing", "limits", "regions"].map((id) => ({
  id,
  objective: `List the ${id} of each plan`,
  role: "explore",
  dependsOn: [],
  successCriterion: `every plan has its ${id}`
}));

export async function main() {
  let inFlight = 0;
  let peak = 0;
  const lanes = (options: Partial<SocietyRuntimeOptions>) =>
    runSociety(GOAL, CANDIDATES, {}, {
      ...base(),
      decompositionProvider: createMockDecompositionProvider(LANES),
      workerExecutor: async ({ subtaskId, assignee }) => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight -= 1;
        return `${assignee} listed ${subtaskId}`;
      },
      ...options
    });
  const peerMessages = (result: SocietyRunResult) =>
    result.trace.events.filter((event) => event.kind === "agent.negotiation.updated").length;

  const direct = await lanes({}); // (1)
  const contractNet = await lanes({ assignmentPolicy: "contract-net" }); // (2)
  let debateCalls = 0;
  const debate = await lanes({
    assignmentPolicy: "debate", // (3)
    debateFanOut: 3,
    debateRounds: 2,
    workerExecutor: async ({ subtaskId, assignee, context }) => {
      debateCalls += 1;
      const peer = context.debate?.peerAnswers[0]?.answer; // (4)
      if (assignee === "cy" && peer !== undefined) return peer;
      return `${assignee === "ana" ? 3 : 2} plans list ${subtaskId}`;
    }
  });
  const sequentialPeak = peak;
  peak = 0;
  await lanes({ maxConcurrentSubtasks: 2 }); // (5)
  const pooledPeak = peak;

  const peers = async (maxPeerRounds: number) =>
    peerMessages(await runSociety(GOAL, CANDIDATES, {}, { ...base(), maxPeerRounds })); // (6)

  return {
    direct: runs(direct),
    contractNet: runs(contractNet),
    debate: runs(debate),
    debateCalls,
    debates: (debate.debates ?? []).map((record) =>
      `${record.subtaskId}: ${record.debaters.join("+")} over ${record.rounds.length} rounds kept ` +
      `${record.winner.memberId}'s answer, ${record.winner.votes} of ${record.debaters.length} votes`),
    peakInFlight: { default: sequentialPeak, maxConcurrentSubtasks2: pooledPeak },
    peerMessages: { rounds0: await peers(0), rounds1: await peers(1), rounds3: await peers(3) }
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

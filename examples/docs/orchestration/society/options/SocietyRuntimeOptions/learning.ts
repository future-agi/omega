// SocietyRuntimeOptions.societyLearning (SocietyLearningRuntimeOptions and
// SocietyRuntimeSurvivalPressureOptions). Five research lanes in two waves, assigned by
// contract-net; an outcome evaluator scores every lane Cy runs as failed. main returns what each
// setting changed.
import {
  createMockDecompositionProvider,
  runSociety,
  type SocietyLearningRuntimeOptions
} from "@omega/core";
import { base, CANDIDATES, GOAL } from "../crew.ts";

const lane = (id: string, dependsOn: string[] = []) =>
  ({ id, objective: `List the ${id}`, role: "explore", dependsOn, successCriterion: id });
const LANES = [lane("pricing"), lane("limits"), lane("regions"), lane("seats", ["pricing"]),
  lane("support", ["pricing"])];

const cyFails: NonNullable<SocietyLearningRuntimeOptions["outcomeEvaluator"]> = ({ memberId }) =>
  memberId === "cy" ? { succeeded: false } : undefined; // (1)

async function learn(learning: Omit<SocietyLearningRuntimeOptions, "enabled">) {
  const result = await runSociety(GOAL, CANDIDATES, { societyId: "pricing-desk" }, {
    ...base(),
    assignmentPolicy: "contract-net",
    decompositionProvider: createMockDecompositionProvider(LANES),
    societyLearning: { enabled: true, survivalPressure: false, ...learning } // (2)
  });
  const applied = result.societyEvolutionApplications ?? [];
  const proposals = result.societyEvolutionProposals ?? [];
  return {
    supportRanBy: result.subtaskExecution?.find((run) => run.subtaskId === "support")?.assignee,
    proposedMoves: proposals.flatMap((p) => p.roleOptimization.reassignments).length,
    appliedMoves: applied.flatMap((a) => a.roleReassignmentsApplied)
      .map((move) => `${move.taskType} ${move.fromAgentId}->${move.toAgentId}`),
    specialized: applied.flatMap((a) => a.specializationApplied?.memberId ?? []),
    toolNeed: applied.flatMap((a) => a.toolNeedApplied?.capability ?? []),
    toolNeedRecorded: applied.flatMap((a) => a.toolNeedRecorded?.capability ?? []),
    lessons: [...new Set(proposals.flatMap((p) => p.sharedLessons.map((l) => l.status)))],
    culled: (result.societySurvivalArchive ?? []).map((record) => record.memberId),
    offspring: applied.flatMap((a) => a.survivalSelectionApplied?.offspring ?? [])
      .map((child) => child.memberId)
  };
}

export async function main() {
  const lesson = () =>
    ({ lessonLearned: { claim: "Seat limits hide in footnotes", sourceExperience: "run-1" } });
  const gap = { capability: "fetch_pdf", reason: "prices are PDFs" };
  return {
    evaluated: await learn({ outcomeEvaluator: cyFails }),
    proposeOnly: await learn({ outcomeEvaluator: cyFails, applyRoleOptimization: false }), // (3)
    fewSamples: await learn({ outcomeEvaluator: cyFails, minSampleSize: 2 }),
    noFlags: await learn({ outcomeEvaluator: cyFails, specializationThreshold: 0 }),
    flagsOff: await learn({ outcomeEvaluator: cyFails, applySpecialization: false }),
    toolGap: await learn({ capabilityGapOverride: gap }),
    toolGapRealized: await learn({
      capabilityGapOverride: gap,
      realizeToolNeed: (proposal) => ({ toolName: proposal.proposedName, testCall: () => true })
    }),
    toolGapOff: await learn({ capabilityGapOverride: gap, applyToolNeed: false }),
    lessonUngated: await learn({ outcomeEvaluator: lesson }),
    lessonGated: await learn({
      outcomeEvaluator: lesson,
      lessonEvidenceGate: () => ({ endorse: true })
    }),
    survival: await learn({
      outcomeEvaluator: cyFails,
      survivalPressure: { enabled: true, carryingCapacity: 2 } // (4)
    }),
    survivalDefault: await learn({ outcomeEvaluator: cyFails, survivalPressure: {} }), // (5)
    survivalNoOffspring: await learn({
      outcomeEvaluator: cyFails,
      survivalPressure: { enabled: true, carryingCapacity: 2, reproduce: false }
    }),
    survivalLenient: await learn({
      outcomeEvaluator: cyFails,
      survivalPressure: { enabled: true, carryingCapacity: 2, selection: { atRiskBelow: 0 } }
    })
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));

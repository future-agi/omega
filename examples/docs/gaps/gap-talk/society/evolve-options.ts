// EvolveSocietyOptions and what an evolution round returns: lessons go to the society's knowledge
// ledger, an evidence gate decides which are endorsed, a capability gap becomes a tool proposal,
// and the weakest member below a threshold is flagged. Nothing is applied.
import { evolveSociety, seedSociety, societyFitness, type MemberRoundOutcome } from "@omega/core";

export async function main() {
  const society = seedSociety("Answer billing tickets", [
    { id: "ana", name: "Ana", role: "triage", capabilities: "reads tickets",
      taskTypes: ["triage"] },
    { id: "bo", name: "Bo", role: "refunds", capabilities: "refunds gap:currency_convert", // (1)
      taskTypes: ["refunds"] }
  ], [{ step: 1, memberId: "ana", task: "triage" }, { step: 2, memberId: "bo", task: "refunds" }],
  { societyId: "billing", seededAt: "2026-09-27T09:00:00.000Z" });

  const round: MemberRoundOutcome[] = [
    { memberId: "ana", taskType: "triage", succeeded: true, sampleSize: 3,
      lessonLearned: { claim: "tag chargebacks before routing", sourceExperience: "ticket-88" } },
    { memberId: "bo", taskType: "refunds", succeeded: false, sampleSize: 2,
      lessonLearned: {
        claim: "refunds need the original currency", sourceExperience: "ticket-91"
      } }
  ];
  const proposal = evolveSociety(society, round, {
    lessonEvidenceGate: (lesson) => ({ endorse: lesson.claim.includes("chargeback") }), // (2)
    specializationThreshold: 0.5, // (3)
    minSampleSize: 2,
    at: "2026-09-28T09:00:00.000Z"
  });
  const report = societyFitness(society, round, 0.8); // (4)

  const lessons = proposal.sharedLessons.map((l) => `${l.claim} [${l.status}]`);
  console.log(`lessons: ${lessons.join("; ")}`);
  const need = proposal.toolNeed;
  console.log(`tool need: ${need?.proposedName} for ${need?.gap.capability}, ${need?.status}`);
  console.log(`flagged: ${proposal.specializationMemberId}; proposal applied: ${proposal.applied}`);
  console.log(`fitness ${report.fitness} (weighted by samples), regressing: ${report.regressing}`);
  return { proposal, report };
}

if (process.argv[1] === import.meta.filename) await main();

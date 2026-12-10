// A support team that learns as a team. One agent's mistake goes into a shared ledger, and the next
// agent reads it before it answers. A successful trace becomes a skill proposal for a peer, a
// specialist designs a curriculum for a new agent, and each week's lessons carry into the next.
import {
  createBiasGuard,
  createCollectiveKnowledgeLedger,
  carryForward,
  designCurriculum,
  distillFromPeerTrace,
  lifeRecordFingerprint,
  lifetimeImprovement,
  nextLife,
  runAgent,
  selectTeacher,
  type LifeKarma,
  type LifeRecord
} from "@omega/core";

const AT = "2026-09-27T00:00:00.000Z";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const ledger = createCollectiveKnowledgeLedger({ // (1)
    evidenceGate: (lesson) => ({ endorse: lesson.provenance.sourceExperience.startsWith("case-") }),
    biasGuard: createBiasGuard()
  });
  const mistake = ledger.contribute({ // (2)
    kind: "mistake",
    claim: "Gift cards bought abroad cannot be refunded to a card.",
    scope: ["refunds"],
    mistake: {
      attempted: "refund to the original card",
      failure: "the payment processor rejected it",
      correction: "issue store credit instead"
    },
    provenance: { agentId: "billing-1", sourceExperience: "case-4411", at: AT }
  }).lesson;
  const oneSided = ledger.contribute({ // (3)
    kind: "insight",
    claim: "Every refund dispute is fraud.",
    scope: ["refunds"],
    provenance: { agentId: "billing-2", sourceExperience: "case-4412", at: AT },
    biasReasoning: {
      conclusion: "fraud",
      confirmingEvidenceCount: 7,
      disconfirmingEvidenceCount: 0
    }
  }).lesson;

  const shared = ledger.learnFromShared("refund a gift card bought abroad"); // (4)
  const lessons = shared.map((hit) => `- ${hit.lesson.claim} ${hit.lesson.mistake?.correction}`);
  const reply = await runAgent(
    {
      name: "Billing",
      instructions: `Answer refund questions. What the team learned:\n${lessons.join("\n")}`,
      model
    },
    "Can I refund a gift card I bought in Canada to my card?"
  );
  const insight = ledger.contribute({
    kind: "insight",
    claim: "Offer store credit first for cross-border gift cards.",
    scope: ["refunds"],
    citations: [mistake.lessonId],
    provenance: { agentId: "billing-3", sourceExperience: "case-4420", at: AT }
  }).lesson;

  const skill = distillFromPeerTrace({
    trace: {
      peerId: "billing-3",
      outcome: "passed",
      steps: [
        { step: 1, action: "check_purchase_country" },
        { step: 2, action: "issue_store_credit" }
      ]
    },
    task: { taskId: "gift-card-refund", taskName: "Refund a cross-border gift card" },
    at: AT
  });
  const teacher = selectTeacher("refunds", [
    { teacherId: "billing-3", specialization: "refunds", competenceScore: 0.9 },
    { teacherId: "shipping-1", specialization: "shipping", competenceScore: 0.95 }
  ]);
  const curriculum = designCurriculum("refunds", 0.2, teacher?.teacherId, {
    lessonCount: 3,
    at: AT
  });

  const week = (index: number, fitness: number, karma: LifeKarma): LifeRecord => ({
    lifeId: `week-${index}`,
    lifeIndex: index - 1,
    completedAt: AT,
    outcome: "promoted",
    fitnessScore: fitness,
    evaluatedTaskCount: 40,
    karma,
    summary: `support week ${index}`,
    fingerprint: lifeRecordFingerprint({
      lifeId: `week-${index}`,
      lifeIndex: index - 1,
      outcome: "promoted",
      fitnessScore: fitness,
      karma
    })
  });
  const week1 = week(1, 0.62, {
    consolidatedMemory: [{ capability: "refunds", summary: insight.claim, consolidatedAtLife: 1 }],
    promotedSkills: [{ skill: "gift-card-refund", promotedAtLife: 1, promotedAtFitness: 0.62 }],
    archivedMistakes: []
  });
  const seed = nextLife([week1], [carryForward(week1)], AT);
  const week2 = week(2, 0.71, { consolidatedMemory: [], promotedSkills: [], archivedMistakes: [] });

  const curve = lifetimeImprovement([week1, week2]);

  const levels = curriculum.lessons.map((lesson) => lesson.targetLevel.toFixed(2));
  const lines = [
    `ledger: ${mistake.status} mistake; "${oneSided.claim}" held as ${oneSided.status} (${
      oneSided.biasFlags?.map((flag) => flag.kind).join(", ")})`,
    `billing read: ${lessons.join(" ")}`,
    `answer: ${reply.content}`,
    `insight: ${insight.status}, citation depth ${insight.citationDepth}`,
    `skill ${skill?.status} from ${skill?.provenance.peerId}: ${skill?.pattern}`,
    `curriculum by ${teacher?.teacherId}: ${levels.join(", ")}`,
    `week 2 starts with ${seed.startingSkills.length} skill and ${
      seed.startingMemory.length} memory; rising: ${curve.isRisingCurve}`
  ];
  for (const line of lines) console.log(line);
  return { ledger, mistake, oneSided, insight, reply, skill, curriculum, seed, curve, lines };
}

if (process.argv[1] === import.meta.filename) await main();

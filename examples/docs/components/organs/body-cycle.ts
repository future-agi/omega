// The body cycle gates a turn before it runs. It composes seven library organs into one check:
// survival pressure and entropy set the agenda, curiosity picks the gap, dual-process picks a fast
// or slow path, efficacy decides whether to keep going, and the bias guard holds a decision that
// only confirming evidence supports. A held turn never reaches the model.
import { runAgent, withBodyCycle, type BodyCycleState } from "@omega/core";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-09-27T00:00:00.000Z");

/** What the team knows about the migration, read from your own records. */
export const MIGRATION: Omit<BodyCycleState, "biasRecord"> = {
  entities: [ // (1)
    { id: "online-migration", kind: "strategy", successRate: 0.2, sampleSize: 5 },
    { id: "batch-migration", kind: "strategy", successRate: 0.8, sampleSize: 5 }
  ],
  knowledgeItems: [ // (2)
    { id: "runbook", label: "migration runbook", lastValidatedAt: NOW - 90 * DAY, confidence: 0.6 },
    { id: "index-note", label: "index size", lastValidatedAt: NOW - DAY, confidence: 0.9 }
  ],
  experienceSignals: [ // (3)
    { topic: "index rebuild time", predictionError: 0.5, priorError: 0.8, confidence: 0.4 }
  ],
  thinkSignal: { novelty: 0.8, confidence: 0.3, risk: "high" }, // (4)
  efficacySignals: { progressRatio: 0.4, priorProgressRatio: 0.3 } // (5)
};

export interface Evidence {
  readonly for: number;
  readonly against: number;
  readonly stepsSoFar: number;
  readonly turnsWithoutProgress: number;
}

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const lead = { name: "Lead", instructions: "Plan the next migration step.", model };
  const turn = withBodyCycle(
    (task: string, _evidence: Evidence) => runAgent(lead, task),
    {
      deriveSignal: (task, evidence) => ({
        state: {
          ...MIGRATION,
          biasRecord: { // (6)
            conclusion: task,
            confirmingEvidenceCount: evidence.for,
            disconfirmingEvidenceCount: evidence.against,
            priorInvestmentSteps: evidence.stepsSoFar,
            noProgressSignalCount: evidence.turnsWithoutProgress
          }
        },
        options: {
          ports: { fast: () => "reuse the last plan", slow: () => "plan from the batch strategy" },
          entropyOptions: { now: NOW },
          at: "2026-09-27T00:00:00.000Z"
        }
      })
    }
  );

  const balanced = await turn("Try the batch migration on one shard.", {
    for: 2, against: 1, stepsSoFar: 1, turnsWithoutProgress: 0
  });
  const oneSided = await turn("Retry the online migration again.", {
    for: 6, against: 0, stepsSoFar: 5, turnsWithoutProgress: 4
  });
  for (const [label, outcome] of [["balanced", balanced], ["one-sided", oneSided]] as const) {
    const r = outcome.receipt!;
    console.log(`${label}: ${outcome.admission}, ran the agent: ${"result" in outcome}`);
    console.log(`  pressure ${r.innovationPressure}, maintenance debt ${r.maintenanceDebt}`);
    console.log(`  goal: ${r.chosenGoals[0]?.topic}, think: ${r.thinkRecord.producedBy}`);
    console.log(`  persist: ${r.persistenceRecommendation.action}, biases: ${
      r.biasGuardResult.flags.map((f) => f.kind).join(", ") || "none"}`);
  }
  return { balanced, oneSided };
}

if (process.argv[1] === import.meta.filename) await main();

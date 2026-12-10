// The options of the embodiment profile's parts: memory consolidation, stall detection, the bias
// guard and the learning loop, each set through createEmbodimentProfile.
import { createEmbodimentProfile, InMemoryEmbodiedLearningSink } from "@omega/core";

const turn = { query: "Is the payments API up?", signal: { novelty: 0.4, confidence: 0.8, risk: "low" as const } };

export async function main() {
  const lines: string[] = [];

  let clock = 1_000;
  const memory = createEmbodimentProfile({
    enabled: true,
    memory: { now: () => clock, consolidationPressureThreshold: 2, consolidationIntervalMs: 60_000 } // (1)
  })!;
  for (const content of ["status check timed out", "status check timed out again"]) {
    await memory.afterTurn(turn, { episode: { content, importance: 0.8, tags: ["status"] } });
  }
  const first = (await memory.consolidateIfDue()).reason;
  await memory.afterTurn(turn, { episode: { content: "billing export worked", importance: 0.8, tags: ["billing"] } });
  clock = 31_000;
  const early = (await memory.consolidateIfDue()).reason;
  clock = 62_000;
  lines.push(`memory:    ${first}, then ${early} after 30 s, ${(await memory.consolidateIfDue()).reason} after 61 s`);

  const stalls: string[] = [];
  for (const noProgressThreshold of [0.1, 0.3]) {
    const profile = createEmbodimentProfile({ enabled: true, curiosity: { stallWindowTurns: 2, noProgressThreshold } })!; // (2)
    for (const _ of [1, 2]) await profile.afterTurn(turn, { progress: { topic: "payments API", newInformationGained: 0.2 } });
    stalls.push(`${noProgressThreshold} ${(await profile.beforeTurn(turn)).exploration !== undefined}`);
  }
  lines.push(`curiosity: stalled at 0.2 new information, threshold ${stalls.join(", threshold ")}`);

  const record = { // (3)
    conclusion: "Retry the payments call",
    confirmingEvidenceCount: 4,
    disconfirmingEvidenceCount: 1,
    initialEstimate: 10,
    finalEstimate: 11,
    newEvidenceWeight: 5,
    priorInvestmentSteps: 3,
    noProgressSignalCount: 2
  };
  const guards = {
    defaults: {},
    "confirmationRatioThreshold 5": { confirmationRatioThreshold: 5 },
    "anchorDriftThreshold 0.05": { anchorDriftThreshold: 0.05 },
    "sunkCostMinInvestment 5": { sunkCostMinInvestment: 5 },
    "sunkCostMinNoProgress 3": { sunkCostMinNoProgress: 3 }
  };
  for (const [label, biasGuardConfig] of Object.entries(guards)) {
    const result = createEmbodimentProfile({ enabled: true, biasGuardConfig })!.debias(record);
    lines.push(`biasGuard: ${label.padEnd(28)} ${result.flags.map((flag) => flag.kind).join(", ")}`);
  }

  const sink = new InMemoryEmbodiedLearningSink();
  const outcome = { benchmark: "support", taskId: "t1", resolved: true, lesson: "Check the status page before retrying" };
  const labelled = createEmbodimentProfile({ enabled: true, learning: { bridgeOptions: { source: "support-evals" } } })!; // (4)
  const captured = await labelled.learning.captureOutcome(outcome, sink);
  lines.push(`learning:  captured ${captured.captured}, source ${captured.experience?.source}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();

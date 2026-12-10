// EmbodimentProfileOptions: what each option changes on the profile that `embodiment` takes. A run
// uses the profile's memory and stall detection; the other parts are organs you call directly.
import { createEmbodimentProfile, InMemoryEmbodiedLearningSink } from "@omega/core";

export async function main() {
  const lines: string[] = [`enabled absent: ${createEmbodimentProfile({})}`]; // (1)
  const plain = createEmbodimentProfile({ enabled: true })!;
  const profile = createEmbodimentProfile({
    enabled: true,
    memory: { consolidationPressureThreshold: 1, consolidationIntervalMs: 0 }, // (2)
    curiosity: { stallWindowTurns: 2, noProgressThreshold: 0.1 }, // (3)
    initialTools: [
      {
        id: "lookup_order", // (4)
        description: "Look up an order",
        capabilityTags: ["order_lookup"],
        primaryInputKey: "orderId",
        primaryOutputKey: "status",
        readOnly: true
      }
    ],
    dualProcessPolicy: { noveltyThreshold: 0.3 }, // (5)
    biasGuardConfig: { holdBackThreshold: 0.1 },
    learning: { isRedacted: (lesson) => !/A-\d+/.test(lesson) } // (6)
  })!;

  const turn = { query: "Is the payments API up?", signal: { novelty: 0.4, confidence: 0.8, risk: "low" as const } };
  const stalled = { topic: "payments API", newInformationGained: 0 };
  await profile.afterTurn(turn, { episode: { content: "status check timed out", importance: 0.8 }, progress: stalled });
  const once = (await profile.beforeTurn(turn)).exploration !== undefined;
  await profile.afterTurn(turn, { episode: { content: "status check timed out again", importance: 0.8 }, progress: stalled });
  const twice = (await profile.beforeTurn(turn)).exploration !== undefined;
  lines.push(`curiosity:      exploration after 1 stalled turn ${once}, after 2 ${twice}`);
  lines.push(`memory:         consolidation ${(await profile.consolidateIfDue()).reason}, default ${(await plain.consolidateIfDue()).reason}`);

  const need = { description: "find an order", requiredCapabilityTags: ["order_lookup"] };
  lines.push(`initialTools:   ${profile.tools.recommendTool(need).kind}, default ${plain.tools.recommendTool(need).kind}`);
  lines.push(`dualProcess:    ${profile.dualProcess.route(turn.signal).path}, default ${plain.dualProcess.route(turn.signal).path}`);
  const claim = { conclusion: "The API is down", confirmingEvidenceCount: 4, disconfirmingEvidenceCount: 0 };
  lines.push(`biasGuard:      hold back ${profile.debias(claim).shouldHoldBack}, default ${plain.debias(claim).shouldHoldBack}`);
  const sink = new InMemoryEmbodiedLearningSink();
  const outcome = { benchmark: "support", taskId: "t1", resolved: false, lesson: "Order A-1042 needs a refund" };
  lines.push(`learning:       ${(await profile.learning.captureOutcome(outcome, sink)).droppedReason}, default captured ${(await plain.learning.captureOutcome(outcome, sink)).captured}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();

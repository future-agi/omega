// ContextReviewInput: the state of a run after one turn, which RuntimeContextManager.reviewTurn
// judges. Each case changes a few fields of one calm turn and prints the decision.
import { RuntimeContextManager, type ContextReviewInput } from "@omega/core";

const newManager = () =>
  new RuntimeContextManager({
    windowMax: 1_000,
    thresholds: {
      compactAtTokenFraction: 0.7,
      consolidateAtEpisodicPressure: 5,
      stuckRepeatCount: 3,
      stallTurns: 4,
      maxFreshStarts: 1,
      escalateRotSeverity: "continue_logged",
      lowConfidence: 0.3
    }
  });

const calm: ContextReviewInput = {
  turn: 4,
  anchor: { systemPrompt: "Read the report.", goal: "Summarise the report.", constraints: [] },
  messages: [{ role: "user", content: "Summarise the report." }],
  estTokens: 300,
  recallCoverage: 0.5,
  rotSignals: [],
  repeatCount: 1,
  turnsSinceCoreProgress: 0,
  sandboxId: "run-7"
};

const emptySearch = {
  protocol: "omega-context-rot-signal/v0" as const,
  kind: "empty_result_consumed" as const,
  toolCallId: "call_4",
  toolName: "search_report",
  turn: 4,
  disposition: "continue_logged" as const,
  detail: "search_report reported success but returned nothing."
};

const cases: Record<string, Partial<ContextReviewInput>> = {
  "calm turn": {},
  "estTokens 500, promptOverheadTokens 300": { estTokens: 500, promptOverheadTokens: 300 }, // (1)
  "episodicPressure 5": { episodicPressure: 5 }, // (2)
  "repeatCount 3": { repeatCount: 3 }, // (3)
  "repeatCount 3, repeatedToolKey": { repeatCount: 3, repeatedToolKey: 'read_page:{"page":1}' },
  "turnsSinceCoreProgress 4": { turnsSinceCoreProgress: 4 }, // (4)
  "rotSignals [empty result]": { rotSignals: [emptySearch] }, // (5)
  "recallCoverage 0": { recallCoverage: 0 }, // (6)
  "recallCoverage 0.1": { recallCoverage: 0.1 },
  "recallCoverage 0.1, dualProcessAgreement 0.9": { recallCoverage: 0.1, dualProcessAgreement: 0.9 }
};

export async function main() {
  const lines: string[] = [];
  for (const [label, change] of Object.entries(cases)) {
    const review = await newManager().reviewTurn({ ...calm, ...change }); // (7)
    lines.push(`${label.padEnd(46)} ${review.decision.action}`);
  }
  return lines;
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);

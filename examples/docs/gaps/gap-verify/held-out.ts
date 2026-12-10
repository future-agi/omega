// Verification options, the held-out gate: the two scorers and their settings, a grader's result
// file as the reference, the evidence limit, and a whole evaluation where the solver never sees
// the gold answers.
import {
  heldOutGate,
  normalizedExactMatchScorer,
  rewardFromResultJson,
  rewardThresholdScorer,
  runHeldOutEval
} from "@omega/core";

const GOLD: Record<string, string> = { q1: "Lisbon", q2: "1755", q3: "Tagus" };

export async function main() {
  const lines: string[] = [];
  const exact = heldOutGate<string>({
    outputOf: (answer) => answer, // (1)
    source: () => ({ kind: "answer", gold: "Lisbon" }),
    scorer: normalizedExactMatchScorer()
  });
  lines.push(`exact, default normalize: ${(await exact('  "lisbon." ')).proven}`);
  const strict = heldOutGate<string>({
    outputOf: (answer) => answer,
    source: () => ({ kind: "answer", gold: "Lisbon" }),
    scorer: normalizedExactMatchScorer({ normalize: (text) => text.trim() }), // (2)
    maxEvidenceChars: 20 // (3)
  });
  const strictResult = await strict("lisbon");
  const { proven, evidence } = strictResult;
  lines.push(`exact, trim only:         ${proven}, evidence "${evidence}"`);

  const graderResult = '{"verifier_result":{"rewards":{"reward":0.5}}}'; // (4)
  for (const threshold of [1, 0.5]) {
    const reward = heldOutGate<string>({
      outputOf: () => "",
      source: () => rewardFromResultJson(graderResult),
      scorer: rewardThresholdScorer(threshold)
    });
    lines.push(`reward 0.5, threshold ${threshold}: ${(await reward("")).evidence}`);
  }

  const summary = await runHeldOutEval({ // (5)
    tasks: [
      { id: "q1", question: "Capital of Portugal?", level: 1 },
      { id: "q2", question: "Year of the great Lisbon earthquake?", level: 2 },
      { id: "q3", question: "River through Lisbon?", level: 1 }
    ],
    solve: (question, view) => ({
      answer: view.id === "q2" ? "1756" : view.id === "q1" ? "Lisbon" : "Tagus",
      confidence: view.id === "q2" ? 0.9 : 0.7
    }),
    scorer: normalizedExactMatchScorer(),
    sourceOf: (task) => () => ({ kind: "answer", gold: GOLD[task.id]! })
  });
  lines.push(`eval: ${summary.passed}/${summary.total} passed; level 1 ` +
    `${summary.byLevel["1"]!.passed}/${summary.byLevel["1"]!.total}, level 2 ` +
    `${summary.byLevel["2"]!.passed}/${summary.byLevel["2"]!.total}`);
  lines.push(`calibration: mean confidence on passes ${summary.calibration.meanConfidencePass}, ` +
    `on fails ${summary.calibration.meanConfidenceFail}`);
  for (const line of lines) console.log(line);
  return { lines, summary };
}

if (process.argv[1] === import.meta.filename) await main();

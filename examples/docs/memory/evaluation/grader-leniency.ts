/**
 * Token-F1 rewards shared words, not a right answer: a correct paraphrase scores below a near miss
 * that repeats the gold answer's words with the wrong currency.
 */
import { exactMatchScore, normalizeAnswer, tokenF1 } from "@omega/memory/eval";

export async function main() {
  const gold = "Invoices above 50,000 USD need a second signature";
  const answers = {
    correct: "Anything over fifty thousand dollars must be countersigned",
    nearMiss: "Invoices above 50,000 EUR need a second signature"
  };
  const scores = Object.fromEntries(
    Object.entries(answers).map(([name, answer]) => [
      name,
      { f1: tokenF1(answer, gold), exact: exactMatchScore(answer, gold) }
    ])
  );
  for (const [name, score] of Object.entries(scores)) {
    console.log(`${name}: token-F1 ${score.f1.toFixed(4)}, exact match ${score.exact}`);
  }
  return { scores, normalized: normalizeAnswer(gold) };
}

if (process.argv[1] === import.meta.filename) await main();

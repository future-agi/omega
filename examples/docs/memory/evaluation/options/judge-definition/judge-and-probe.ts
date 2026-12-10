/**
 * `JudgeDefinition`: how an LLM judge is prompted, how its reply is read, and the provenance its
 * scores carry. The discrimination probe shows why a judge is measured before it grades: a judge
 * that says yes to everything scores 0.
 */
import {
  parseYesNoVerdict,
  runJudge,
  runJudgeDiscriminationProbe,
  type JudgeDefinition,
  type JudgeDiscriminationCase,
  type JudgeModel
} from "@omega/memory/eval";

const judge: JudgeDefinition = {
  provenance: { // (1)
    kind: "llm-judge",
    name: "Docs yes/no judge",
    source: "examples/docs/memory/evaluation/options/judge-definition/judge-and-probe.ts",
    judgeModel: "scripted-judge",
    judgeTemperature: 0
  },
  system: "You grade answers. Reply yes or no.", // (2)
  buildPrompt: ({ question, goldAnswer, response }) =>
    `Question: ${question}\nGold: ${goldAnswer}\nAnswer: ${response}`,
  parse: parseYesNoVerdict // (3)
};

const cases: JudgeDiscriminationCase[] = [
  {
    id: "unit",
    questionType: "single-hop",
    question: "What limit needs a second signature?",
    goldAnswer: "Invoices above 50,000 USD",
    correctAnswer: "Anything over fifty thousand dollars",
    nearMissAnswer: "Invoices above 50,000 EUR"
  }
];

/** Stand-in models: one agrees with everything, one checks the currency and the amount. */
const alwaysYes: JudgeModel = { id: "always-yes", complete: async () => "yes" };
const reads: JudgeModel = {
  id: "reads-the-answer",
  complete: async ({ prompt }) => (/Answer: .*(USD|dollars)/.test(prompt) ? "yes" : "no")
};

export async function main() {
  const prompts: Array<string | undefined> = [];
  const recording: JudgeModel = {
    id: "recording",
    complete: async (input) => (prompts.push(input.system), "yes")
  };
  const request = {
    questionId: "q1",
    questionType: "single-hop",
    question: "Limit?",
    goldAnswer: "50,000 USD",
    response: "50,000 USD"
  };
  const graded = await runJudge(recording, judge, [request], { runs: 3 }); // (4)
  const yesProbe = await runJudgeDiscriminationProbe(alwaysYes, judge, cases, { runs: 1 });
  const readProbe = await runJudgeDiscriminationProbe(reads, judge, cases, { runs: 1 });
  console.log(`runs on the provenance: ${graded.provenance.runs}, model calls: ${prompts.length}`);
  console.log(`always-yes judge: discrimination ${yesProbe.discrimination}`);
  console.log(`reading judge: discrimination ${readProbe.discrimination}`);
  return { graded, prompts, yesProbe, readProbe };
}

if (process.argv[1] === import.meta.filename) await main();

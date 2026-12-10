// JScoreArmInput: a J-score run's answers, verdicts and judge validation, turned into a report
// that prices the refusal and output-cap asymmetries next to the headline.
import {
  LOCOMO_JSCORE_JUDGE,
  LOCOMO_JSCORE_SYSTEM_PROMPT,
  buildJScoreReport,
  estimateJudgeCost,
  locomoJScorePrompt,
  parseJScoreVerdict,
  priceFor,
  runJudge,
  runJudgeDiscriminationProbe,
  runJudgeValidation,
  type AnswerAttempt,
  type JScoreArmInput,
  type JudgeDefinition,
  type JudgeModel
} from "@omega/memory/eval";

const QUESTIONS = [
  { id: "q1", type: "single-hop", text: "When did Maria start her job?", gold: "7 May 2023",
    answer: "Maria started on 7 May 2023." },
  { id: "q2", type: "multi-hop", text: "Who signs invoices above 50,000 USD?",
    gold: "the controller", answer: "Invoices that large go to the controller." },
  { id: "q3", type: "single-hop", text: "What is Tom's sister's job?", gold: "nurse",
    answer: "She is a teacher." },
  { id: "q4", type: "temporal", text: "When is the offsite?", gold: "June",
    answer: "No information available." }
];

export async function docsRunInput(model: JudgeModel): Promise<JScoreArmInput> {
  const judge: JudgeDefinition = {
    provenance: LOCOMO_JSCORE_JUDGE(model.id, 0, 3),
    system: LOCOMO_JSCORE_SYSTEM_PROMPT,
    buildPrompt: ({ question, goldAnswer, response }) =>
      locomoJScorePrompt(question, goldAnswer, response),
    parse: parseJScoreVerdict
  };
  const validation = await runJudgeValidation(model, judge, { runs: 3 }); // (1)
  const requests = QUESTIONS.map((q) => ({
    questionId: q.id, questionType: q.type, question: q.text, goldAnswer: q.gold, response: q.answer
  }));
  const { graded, provenance } = await runJudge(model, judge, requests, { runs: 3 });
  const attempts: AnswerAttempt[] = QUESTIONS.map((q) => ({
    questionId: q.id, answer: q.answer, contextK: 10, contextIds: [], looksTruncated: false // (2)
  }));
  const discrimination = await runJudgeDiscriminationProbe(model, judge, [{
    id: "d1", questionType: "temporal", question: "When did Maria start her job?",
    goldAnswer: "7 May 2023", correctAnswer: "On 7 May 2023.", nearMissAnswer: "On 8 May 2023."
  }], { runs: 3 });
  const cost = estimateJudgeCost({ prompts: requests.map(judge.buildPrompt), runs: 3,
    price: priceFor(model.id, { inputUsdPerMillion: 2, outputUsdPerMillion: 8 }) });

  return {
    benchmarkId: "docs-locomo-toy", // (3)
    split: "v1",
    source: "examples/docs/memory/mr2/options/jscore-arm-input/report.ts",
    systemUnderTest: "InMemoryMemoryStore hybrid",
    grader: provenance,
    graded,
    attempts,
    validation, // (4)
    discrimination,
    cost,
    answererMaxOutputTokens: 1024, // (5)
    competitorMaxOutputTokens: 1024,
    available: 5, // (6)
    exclusions: [{ reason: "adversarial category is not scored", count: 1 }],
    extraMetrics: [{ name: "[control] J-score with no memory", value: 0, n: 4 }], // (7)
    judgeCallFailures: 0,
    startedAt: "2026-09-25T09:00:00.000Z",
    finishedAt: "2026-09-25T09:05:00.000Z",
    extraNotes: ["Four questions, for the docs."]
  };
}

export async function main(model: JudgeModel) {
  const input = await docsRunInput(model);
  const report = buildJScoreReport(input);
  for (const metric of report.metrics) {
    console.log(`${metric.value.toFixed(4)} n=${metric.n}  ${metric.name}`);
  }
  console.log(`scored ${report.denominator.scored} of ${report.denominator.available}`);
  return { input, report };
}

if (process.argv[1] === import.meta.filename) {
  await main((await import("./stand-in-judge.ts")).standInJudge);
}

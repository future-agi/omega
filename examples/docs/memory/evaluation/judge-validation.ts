/**
 * Validate a judge before it grades: run it over labelled cases whose verdict is not in dispute and
 * refuse it unless it agrees with them in both directions. The judges here are scripted stand-ins.
 */
import {
  JUDGE_VALIDATION_CASES,
  LOCOMO_JSCORE_JUDGE,
  LOCOMO_JSCORE_SYSTEM_PROMPT,
  assertJudgeValidated,
  locomoJScorePrompt,
  parseJScoreVerdict,
  runJudgeValidation,
  type JudgeDefinition,
  type JudgeModel
} from "@omega/memory/eval";

const judge: JudgeDefinition = { // (1)
  provenance: LOCOMO_JSCORE_JUDGE("scripted-judge", 0, 3),
  system: LOCOMO_JSCORE_SYSTEM_PROMPT,
  buildPrompt: ({ question, goldAnswer, response }) =>
    locomoJScorePrompt(question, goldAnswer, response),
  parse: parseJScoreVerdict
};

const alwaysCorrect: JudgeModel = {
  id: "always-correct",
  complete: async () => '{"label": "CORRECT"}'
};
const silent: JudgeModel = { id: "silent", complete: async () => "" };

export async function main() {
  const lines: string[] = [];
  for (const model of [alwaysCorrect, silent]) {
    const result = await runJudgeValidation(model, judge, { runs: 3 }); // (2)
    const [acc, sens, spec] = [result.accuracy, result.sensitivity, result.specificity];
    lines.push(`${model.id}: ${result.cases} cases, accuracy ${acc.toFixed(4)}, ` +
      `sensitivity ${sens.toFixed(4)}, specificity ${spec.toFixed(4)}`);
    try {
      assertJudgeValidated(result); // (3)
      lines.push("  validated");
    } catch (error) {
      const messageLines = (error as Error).message.split("\n");
      const failures = messageLines.filter((line) => line.startsWith("  - "));
      if (failures.length > 0) {
        lines.push(...failures.map((line) => `  refused: ${line.slice(4).split(/ \(| — /)[0]}`));
      } else {
        lines.push(`  refused: ${messageLines[0]!.replace(/^Judge \S+ /, "").split(/ \(| — /)[0]}`);
      }
    }
  }
  for (const line of lines) console.log(line);
  return { lines, cases: JUDGE_VALIDATION_CASES.length };
}

if (process.argv[1] === import.meta.filename) await main();

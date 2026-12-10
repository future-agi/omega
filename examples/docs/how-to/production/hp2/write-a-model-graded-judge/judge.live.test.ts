// Write a model-graded judge, live. The first test runs the page's OpenAI command exactly as the page
// shows it, from the repository root (needs OPENAI_API_KEY; it bills your account). The second runs
// the page's own desk agent and the page's judge, with the page's rubric and threshold, on a real model
// registered under the id both name (openai:gpt-4o-mini). The page's `judge` builds its provider from
// that id, so the test builds the same judge agent and passes the real model in `providers`.
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/production/hp2/write-a-model-graded-judge/judge.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, runModelGradedEval, type ModelGradedEvaluatorScorer } from "@omega/core";
import { aliasProvider, keySkip, runCommand } from "../../../../_shared/live-command.ts";
import { liveLog, liveModel, liveText } from "../../../../_shared/live-model.ts";
import { REFERENCES, RUBRIC, desk } from "./judge.ts";

const ROW = /^(refund-window|refund-timing|damaged): judge (0|0\.5|1) (pass|fail), word overlap \d\.\d\d (pass|fail)$/gm;

test("the page's command on OpenAI grades three answers", { skip: keySkip("OPENAI_API_KEY") }, () => {
  const run = runCommand("node", ["--import", "tsx", "examples/docs/how-to/production/hp2/write-a-model-graded-judge/judge.ts"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal([...run.stdout.matchAll(ROW)].length, 3, run.stdout);
  assert.match(run.stdout, /^pass rate: judge \d\.\d\d, word overlap \d\.\d\d$/m);
});

const live = liveModel();

test("the page's desk and judge grade on a real model", { skip: live.skip }, async () => {
  const providers = [aliasProvider(live.provider!, "openai:gpt-4o-mini")];
  const verdicts: string[] = [];
  // The page's judge, with the real model passed in: same agent, same input, same SCORE line.
  const judge: ModelGradedEvaluatorScorer = async (expected, actual) => {
    const verdict = await runAgent(
      { name: "Judge", instructions: RUBRIC, model: "openai:gpt-4o-mini" },
      `Reference answer:\n${expected}\n\nCandidate answer:\n${actual}`,
      { providers }
    );
    verdicts.push(liveText(verdict.content));
    const match = /SCORE:\s*([01](?:\.\d+)?)/.exec(liveText(verdict.content));
    return match ? Number(match[1]) : Number.NaN;
  };
  const judged = await runModelGradedEval(REFERENCES, "returns-desk", {
    outputProvider: async (row) => liveText((await runAgent(desk, row.taskInput, { providers })).content),
    scorer: judge,
    passThreshold: 0.8
  });
  const answers = Object.fromEntries(judged.rowResults.map((row) => [row.rowId, row.actualOutput]));
  const overlap = await runModelGradedEval(REFERENCES, "returns-desk", { outputs: { "returns-desk": answers } });
  liveLog(`model: ${live.label}, as openai:gpt-4o-mini`);
  judged.rowResults.forEach((row, index) => {
    const words = overlap.rowResults[index]!;
    liveLog(`${row.rowId}: judge ${row.score} ${row.passed ? "pass" : "fail"}, word overlap ${words.score.toFixed(2)} ${words.passed ? "pass" : "fail"}`);
    liveLog(`  desk: ${row.actualOutput.replace(/\s+/g, " ")}`);
    liveLog(`  judge: ${verdicts[index]!.replace(/\s+/g, " ")}`);
  });
  liveLog(`pass rate: judge ${judged.passRate.toFixed(2)}, word overlap ${overlap.passRate.toFixed(2)}`);
  assert.equal(judged.rowResults.length, 3);
  for (const verdict of verdicts) assert.match(verdict, /SCORE:\s*(0|0\.5|1)\b/, "every verdict follows the rubric");
  for (const row of judged.rowResults) assert.ok(row.actualOutput.trim().length > 0, `${row.rowId}: the desk answered`);
});

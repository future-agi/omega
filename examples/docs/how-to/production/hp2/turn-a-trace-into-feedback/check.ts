// The command behind "Check that it works" on "Turn a trace into feedback", run in a scratch copy of
// the project: a production run whose order service times out writes its trace; `feedback.sh`
// captures learning items from it with the built CLI; the trace becomes a regression suite; and
// the suite is replayed with the service still down, then fixed. The model is the real OpenAI
// provider code against recorded responses. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { fileURLToPath } from "node:url";
import { MODELS } from "../../../../_shared/models.ts";
import { type RecordedRequest, type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { mask, scratchProject, type CommandRun, type ScratchProject } from "../support/omega-cli.ts";
import { answer, regressionFromTrace, replay } from "./trace-to-feedback.ts";

export const PROJECT = fileURLToPath(new URL("./project", import.meta.url));
export const QUESTION = "Where is order A-100?";
export const DOWN_ANSWER = "I couldn't look up order A-100: the order service did not answer.";
export const FIXED_ANSWER = "Order A-100 has shipped.";

/** One run of the desk: the model asks for the order, then answers from the tool's result. */
const run = (id: string, text: string, toolResult: string) => [
  replyExchange(MODELS.openai, {
    id: `${id}1`,
    toolCalls: [{ id: `call_${id}`, name: "lookup_order", arguments: { orderId: "A-100" } }]
  }, { tools: ["lookup_order"], userIncludes: [QUESTION] }),
  replyExchange(MODELS.openai, { id: `${id}2`, text }, { toolResultIncludes: [toolResult] })
];

/** Production (down), the replay while still down, the replay once fixed. */
export const fixture: ReplayFixture = {
  exchanges: [
    ...run("p", DOWN_ANSWER, "Order service timed out"),
    ...run("d", DOWN_ANSWER, "Order service timed out"),
    ...run("f", FIXED_ANSWER, '"status":"shipped"')
  ]
};

/** Run `fn` with the scratch project as the working directory, as a reader runs the steps. */
async function inProject<T>(project: ScratchProject, fn: () => Promise<T>): Promise<T> {
  const before = process.cwd();
  process.chdir(project.dir);
  try {
    return await fn();
  } finally {
    process.chdir(before);
  }
}

export interface Walkthrough {
  readonly lines: string[];
  readonly feedback: CommandRun;
  readonly requests: readonly RecordedRequest[];
  readonly project: ScratchProject;
}

/** Every step, in a scratch project the caller removes. */
export async function walkthrough(): Promise<Walkthrough> {
  const project = scratchProject(PROJECT, "omega-trace-feedback-");
  const lines: string[] = [];
  let feedback: CommandRun | undefined;
  const { requests } = await withReplay(fixture, () => inProject(project, async () => {
    const production = await answer(QUESTION, { down: true });
    const [lookup] = production.toolResults;
    lines.push(`production run ${production.traceId}: ${String(production.content)}`);
    lines.push(`  ${lookup!.name}: ok=${lookup!.ok}, error=${lookup!.error}`);
    lines.push(`$ bash feedback.sh ${production.traceId}`);
    feedback = await project.bash(`bash feedback.sh ${production.traceId}`);
    lines.push(...feedback.stdout.trimEnd().split("\n"), `(exit ${feedback.exit})`);
    const suite = await regressionFromTrace(production.traceId, QUESTION);
    const judges = suite.cases[0]!.judges ?? [];
    lines.push(`regressions/order-lookup-timeout.eval.json: ${judges.map((judge) => judge.id).join(", ")}`);
    for (const [label, down] of [["still down", true], ["fixed", false]] as const) {
      const result = await replay(suite, { down });
      const failed = result.caseResults[0]!.judgeResults.filter((judge) => !judge.passed).map((judge) => judge.id);
      lines.push(`replay, order service ${label}: ${result.passed ? "passed" : `failed (${failed.join(", ")})`}`);
    }
  }));
  return { lines: lines.map(mask), feedback: feedback!, requests, project };
}

export async function main(): Promise<{ lines: string[]; feedback: CommandRun }> {
  const { lines, feedback, project } = await walkthrough();
  project.remove();
  for (const line of lines) console.log(line);
  return { lines, feedback };
}

if (process.argv[1] === import.meta.filename) await main();

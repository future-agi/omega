/**
 * What a person reads about a team whose work did not come back as planned.
 *
 * The runtime puts a notice before the answer of such a run: "Verification notice, derived by the Omega runtime from this run's
 * own receipts ... UNSUPPORTED as a whole". It is written for a program that has to know what was proven, and it comes as well
 * when every helper gave a good result without the exact word that the model had set as its goal, or when a first plan was
 * refused before any helper began. In a chat it stood above four of five teams. Here it is taken off, and one plain sentence
 * stands below the answer when a helper really did not finish. The record of the run keeps all of it, in `metadata`, and the
 * model still hears in the result of its call what it may not claim.
 */
import type { OmegaRuntime, RunOutput } from "@omega/core";
import { ownField } from "../own-fields.js";

export const HELPERS_ARE_MISSING = "Not every helper finished its part of the work.";

type Ended = Pick<RunOutput, "content" | "metadata"> & Partial<Pick<RunOutput, "toolResults">>;

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;
const field = (value: unknown, key: string): unknown =>
  isObject(value) ? ownField(value, key) : undefined;
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const count = (value: unknown): number => (typeof value === "number" ? value : 0);

/** The two forms in which a result says that a delegation failed, as core counts them (society-answer-qualification.ts). */
const saysItFailed = (result: object): boolean =>
  (typeof field(result, "answerConstraint") === "string" &&
    String(field(result, "answerConstraint")).trim() !== "") ||
  (field(result, "executionSucceeded") === false && field(result, "ok") === false);

/** The plan was refused: no helper was started, so none can be missing. */
const startedNobody = (result: object): boolean =>
  field(result, "control") === "return_to_root" &&
  count(field(field(result, "admission"), "admittedChildCount")) === 0;

/**
 * Every helper came back with its work, and the result itself says that only the proof is missing: the words of a goal, or a
 * check that did not confirm it. Only a plan whose parts were named in the call can show that all came back
 * (`fanOutExecuted`): a team that plans its parts itself lists those who answered, and not who never did. A team that a limit
 * ended (`terminated: ...`) is not whole either, nor one in which nothing says what went wrong: there a helper came back with
 * empty words.
 */
function isAllThere(result: object): boolean {
  const members = list(field(result, "completedMemberResults"));
  const statuses = members.map((member) => field(member, "status"));
  const onlyTheProofIsMissing =
    statuses.includes("criterion_unmet") || count(field(result, "advisoryMemberCount")) > 0;
  return (
    onlyTheProofIsMissing &&
    statuses.every((status) => status === "succeeded" || status === "criterion_unmet") &&
    ["failed", "succeeded"].includes(String(field(result, "terminationReason"))) &&
    field(field(result, "admission"), "fanOutExecuted") === true &&
    String(field(result, "mergedArtifact") ?? "").trim() !== ""
  );
}

const DEEPEST = 6;
const MOST = 20_000;

/** How many of the failures that core counted in these results are no failure of a helper. */
function harmlessFailures(results: readonly unknown[]): number {
  let harmless = 0;
  let left = MOST;
  const look = (value: unknown, depth: number): void => {
    if (!isObject(value) || depth > DEEPEST || (left -= 1) < 0) return;
    if (!Array.isArray(value) && saysItFailed(value) && (startedNobody(value) || isAllThere(value)))
      harmless += 1;
    for (const part of Object.values(value)) look(part, depth + 1);
  };
  for (const result of results) look(field(result, "content"), 0);
  return harmless;
}

const recordOf = (output: Partial<Ended> | undefined): unknown =>
  field(output?.metadata, "societyAnswerQualification");

/** Whether a helper of this run did not finish. A failure that is not known here counts as one. */
export const isAHelperMissing = (output: Partial<Ended> | undefined): boolean => {
  const record = recordOf(output);
  const failed = count(field(record, "failedDelegations"));
  return (
    field(record, "enumerationTruncated") === true ||
    (failed > 0 && failed > harmlessFailures(list(output?.toolResults)))
  );
};

/** The same output with its answer in plain words. */
export function withPlainTeamWords<Output extends Ended>(output: Output): Output {
  const notice = field(recordOf(output), "notice");
  if (typeof notice !== "string" || notice === "") return output;
  const words = isAHelperMissing(output) ? HELPERS_ARE_MISSING : undefined;
  const { content } = output;
  if (typeof content === "string") {
    if (!content.startsWith(notice)) return output;
    const answer = content.slice(notice.length).replace(/^\s*\n/u, "");
    return {
      ...output,
      content: words === undefined ? answer : `${answer.trimEnd()}\n\n${words}`,
    };
  }
  const [first, ...rest] = content;
  if (first?.type !== "text" || first.text !== notice) return output;
  const end = words === undefined ? [] : [{ type: "text" as const, text: `\n\n${words}` }];
  return { ...output, content: [...rest, ...end] };
}

/** Every run of `runtime` ends in plain words. */
export function endInPlainWords(runtime: OmegaRuntime): void {
  const run = runtime.run.bind(runtime);
  runtime.run = async (agent, input, options) =>
    withPlainTeamWords(await run(agent, input, options));
}

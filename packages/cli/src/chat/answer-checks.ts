/**
 * Does this turn check an answer it already gave?
 *
 * The chat has checks that send a finished answer back to the model: a forced command for a number, a second source, a
 * typed evidence receipt, a browser critic. Each costs one to four more requests, and some refuse the answer when the proof
 * is missing. In an ordinary chat nobody asked for that, so none of them runs. They run when the person asks for a computed
 * or checked result in so many words, when the project sets `"answerChecks": true` in its chat config, and in a benchmark.
 * Only a benchmark run may take an answer back: a person keeps what they have seen.
 */
import { candidateVerifyEnabled } from "./candidate-verify.js";
import { verifiedRetryEnabled } from "./verified-retry.js";

export const CHAT_ANSWER_CHECKS_ENV = "OMEGA_CHAT_ANSWER_CHECKS";

const after = (words: string): string =>
  String.raw`(?:^|[.,;:!?(\n]\s*|\b(?:${words})\s+)(?:(?:can|could|would|will)\s+you\s+)?`;
/** The start of an instruction: "Use code.", "..., then verify it", "can you double-check that". */
const ORDER = after("and|then|please");
/** The same for "count" and "calculate". "How do i read a file and count its rows with python?" asks how it is done. */
const OPENING = after("please");
// Never "the script" or "your code": that is something the project has, not a way to compute the answer.
const CODE = String.raw`(?:(?:some|a|real|short|small|quick)\s+){0,2}(?:code|scripts?|python|javascript|calculator)\b`;
const ASKED: readonly RegExp[] = [
  new RegExp(`${ORDER}(?:use|using|with|run|execute)\\s+${CODE}`, "iu"),
  new RegExp(
    String.raw`${OPENING}(?:compute|calculate|count|solve)\b[^.?!\n]{0,80}\b(?:using|with)\s+${CODE}`,
    "iu",
  ),
  new RegExp(
    String.raw`${OPENING}(?:compute|recompute|calculate|count)\b[^.?!\n]{0,80}\bexact(?:ly)?\b`,
    "iu",
  ),
  new RegExp(`${ORDER}(?:double[- ]?check|cross[- ]?check|fact[- ]?check)\\b`, "iu"),
  new RegExp(
    `${ORDER}(?:check|re-?check|verify|confirm)\\s+(?:it|that|this|your|with|how|the\\s+(?:answer|result|number|count|total))\\b`,
    "iu",
  ),
];

/** `measured`: a benchmark or an environment variable. Only then do the checks report themselves in the transcript. */
export type AnswerChecks = "off" | "asked" | "measured";

export function answerChecksFor(turn: {
  /** What the person typed. */
  readonly task: string;
  readonly benchmark: boolean;
  /** The chat config's `answerChecks`: true for every turn, false for none. */
  readonly configured: boolean | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
}): AnswerChecks {
  const set = String(turn.env[CHAT_ANSWER_CHECKS_ENV] ?? "")
    .trim()
    .toLowerCase();
  if (
    turn.benchmark ||
    ["1", "true", "on", "yes"].includes(set) ||
    verifiedRetryEnabled(turn.env) ||
    candidateVerifyEnabled(turn.env)
  ) {
    return "measured";
  }
  if (["0", "false", "off", "no"].includes(set)) return "off";
  return (turn.configured ?? ASKED.some((pattern) => pattern.test(turn.task))) ? "asked" : "off";
}

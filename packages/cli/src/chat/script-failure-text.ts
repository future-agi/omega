/**
 * What a failed turn prints when stdout is not a terminal. Scripts look for the text 1.9.0 printed there, so stdout keeps
 * it, byte for byte. What a later version says better about the failure goes to stderr.
 */
import { isAuthError, isNetworkError, isQuotaError, isRateLimitError } from "./auth-error-hint.js";
import { CONTEXT_WINDOW_FULL_FIX, isContextWindowFullError } from "./context-window-full.js";
import { CUT_ANSWER_HEADLINE, CUT_ANSWER_KEPT } from "./cut-answer.js";
import {
  buildOneShotTurnFailure,
  classifyOneShotTurnFailure,
  formatOneShotTurnFailure,
  oneShotFailureDetail,
  type OneShotTurnFailure,
  type OneShotTurnFailureInput,
} from "./one-shot-turn-failure.js";
import { writeBesideAnswer } from "./terminal-io.js";
import type { TurnWithoutAnswer } from "./turn-without-answer.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

/** A retry can not help a refused or expired credential, so that failure names the sign-in instead of /retry. */
export const TURN_CREDENTIAL_REFUSED = "The provider refused your sign-in or key.";
export const TURN_SIGN_IN_AGAIN =
  "/login shows how to sign in again. Then `omega chat --continue` picks this session up.";

/** Words that name a cause today and named none in 1.9.0. */
const NEW_WORDS =
  /were signed out or removed|signed out — \/login|exceeded_current_quota|insufficient balance|used all available credits/giu;
/** Words that say today that the account cannot use the model. 1.9.0 went by the rest of the message. */
const MODEL_WORDS =
  /model_not_found|model (?:is )?not supported|not entitled|missing entitlement|entitlement (?:required|missing|denied)/giu;

/** A message of each kind, for the text 1.9.0 had for that kind. */
const SAMPLE = {
  credential: "401",
  quota: "402",
  "rate-limit": "429",
  unreachable: "fetch failed",
  "model-not-found": "404",
  other: "failed",
} as const;

function sampleIn190(message: string): string {
  const known = message.replace(NEW_WORDS, "");
  if (isAuthError(known)) return SAMPLE.credential;
  if (isQuotaError(known)) return SAMPLE.quota;
  if (isRateLimitError(known.replace(MODEL_WORDS, ""))) return SAMPLE["rate-limit"];
  if (isNetworkError(known)) return SAMPLE.unreachable;
  const rest = known.replace(MODEL_WORDS, (words) => (/not_found/iu.test(words) ? words : ""));
  return classifyOneShotTurnFailure(rest) === "model-not-found"
    ? SAMPLE["model-not-found"]
    : SAMPLE.other;
}

/** The failure as 1.9.0 described it: its kind of cause and its fix, with the message as the provider sent it. */
function failureIn190(input: OneShotTurnFailureInput): OneShotTurnFailure {
  const { noAnswer: _newer, ...known } = input;
  const failure = buildOneShotTurnFailure({
    ...known,
    answerCut: false,
    message: sampleIn190(input.message),
  });
  return {
    ...failure,
    cause: { ...failure.cause, detail: oneShotFailureDetail(input.message) },
  };
}

/** A failed `-p` run, or a prompt given as an argument. */
export function writeOneShotFailureForScript(
  io: ChatCommandIo,
  input: OneShotTurnFailureInput,
): void {
  const before = failureIn190(input);
  const now = buildOneShotTurnFailure(input);
  writeOut(io, formatOneShotTurnFailure(before));
  if (now.cause.kind === "connection-dropped")
    writeBesideAnswer(io, `\n  ${now.summary}\n  Cause: ${now.cause.detail}\n  Next: ${now.fix}\n`);
  else if (now.fix !== before.fix) writeBesideAnswer(io, `  Fix: ${now.fix}\n`);
}

/** A failed turn of a piped chat: what stderr adds to the lines on stdout. */
export function writeTurnFailureBesideOutput(
  io: ChatCommandIo,
  input: {
    readonly message: string;
    readonly answerCut?: boolean;
    readonly noAnswer?: TurnWithoutAnswer;
  },
): void {
  if (input.noAnswer !== undefined)
    writeBesideAnswer(io, `  ${input.noAnswer.detail}.\n  ${input.noAnswer.fix}\n`);
  else if (input.answerCut === true)
    writeBesideAnswer(io, `  ${CUT_ANSWER_HEADLINE} ${CUT_ANSWER_KEPT}\n`);
  else if (isContextWindowFullError(input.message))
    writeBesideAnswer(
      io,
      `  This chat is longer than the model can read at once.\n  ${CONTEXT_WINDOW_FULL_FIX}\n`,
    );
  else if (isAuthError(input.message))
    writeBesideAnswer(io, `  ${TURN_CREDENTIAL_REFUSED}\n  ${TURN_SIGN_IN_AGAIN}\n`);
}

/**
 * What a failed turn prints when stdout is not a terminal. Scripts look for the text 1.9.0 printed there, so stdout keeps
 * it, byte for byte. What a later version says better about the failure goes to stderr.
 *
 * The code from `hasStatus` to `failureIn190` is 1.9.0's own, copied. Leave it as it is: a new cause, a better fix or a
 * better reading of a reply belongs in one-shot-turn-failure.ts and auth-error-hint.ts, which must not reach stdout here.
 * Only the masking of secrets is today's. script-failure-text.test.ts holds what 1.9.0 printed.
 */
import { VENDOR_PROFILES } from "../connect/backend.js";
import { copilotRefusalIn190 } from "../connect/copilot-token-exchange.js";
import { ownField } from "../own-fields.js";
import { waitInWords } from "./asked-wait.js";
import { accountFailureLines, isAuthError } from "./auth-error-hint.js";
import { CONTEXT_WINDOW_FULL_FIX, isContextWindowFullError } from "./context-window-full.js";
import { CUT_ANSWER_KEPT, cutAnswerHeadline } from "./cut-answer.js";
import {
  buildOneShotTurnFailure,
  formatOneShotTurnFailure,
  type OneShotTurnFailure,
  type OneShotTurnFailureInput,
} from "./one-shot-turn-failure.js";
import { chatProviderCatalogEntryForBackend } from "./provider-catalog.js";
import { type RefusedModelAdvice, withRefusedModel } from "./refused-model-advice.js";
import { writeBesideAnswer } from "./terminal-io.js";
import { safeTuiDetailText } from "./tui/error-safety.js";
import type { ChatCommandIo } from "./types.js";
import { oneLine, truncateText, writeOut } from "./utils.js";
import { wordToCopy } from "../copy-line.js";
import { andThen, goOnCommand } from "./go-on-command.js";
import { isNotInPlan } from "./usage-limit-error.js";

/** A retry can not help a refused or expired credential, so that failure names the sign-in instead of /retry. */
export const TURN_CREDENTIAL_REFUSED = "The provider refused your sign-in or key.";
export function turnSignInAgain(): string {
  const { command, note } = goOnCommand();
  return `/login shows how to sign in again. Then \`${command}\` picks this session up.${andThen(note)}`;
}

function hasStatus(message: string, code: string): boolean {
  return new RegExp(`(^|[^0-9])${code}([^0-9]|$)`).test(message);
}

const CREDENTIAL = [
  "authentication_error",
  "invalid authentication",
  "invalid api key",
  "unauthorized",
  "invalid x-api-key",
];
const QUOTA = [
  "usage_limit_reached",
  "usage limit reached",
  "usage limit has been reached",
  "plan usage limit",
  "insufficient_quota",
  "insufficient quota",
  "exceeded your current quota",
  "quota exhausted",
  "quota_exhausted",
  "out of credit",
  "credit balance",
  "billing",
  "payment required",
];
const RATE_LIMIT = [
  "rate limit",
  "rate-limit",
  "rate_limit",
  "too many requests",
  "overloaded",
  "service unavailable",
  "temporarily unavailable",
];
const UNREACHABLE = [
  "stream stalled",
  "stalled while",
  "econnrefused",
  "econnreset",
  "etimedout",
  "enotfound",
  "eai_again",
  "epipe",
  "fetch failed",
  "socket hang up",
  "network error",
  "network timeout",
  "network failure",
  "timed out",
];
const NOT_FOUND =
  /(^|[^0-9])404([^0-9]|$)|not[_ ]found|unknown model|no such model|does not exist|invalid model/iu;

function causeIn190(message: string) {
  const m = message.toLowerCase();
  const says = (words: readonly string[], ...codes: readonly string[]) =>
    words.some((word) => m.includes(word)) || codes.some((code) => hasStatus(m, code));
  if (says(CREDENTIAL, "401")) return "credential";
  if (says(QUOTA, "402")) return "quota";
  if (says(RATE_LIMIT, "429", "503", "529")) return "rate-limit";
  if (says(UNREACHABLE)) return "unreachable";
  return NOT_FOUND.test(message) ? "model-not-found" : "other";
}

/** The reply on one line, with every key masked. */
function detailIn190(message: string): string {
  const shown = (text: string) =>
    truncateText(safeTuiDetailText(text, Number.MAX_SAFE_INTEGER, "masked"), 300); // it often ends in a log
  const flat = oneLine(message);
  // Only a line that ends with `}` can match; asked first, a long text without one takes no time.
  const body = flat.endsWith("}") ? /(?:^|\s)(\d{3})\s*(\{.*\})\s*$/u.exec(flat) : null;
  if (body?.[2] !== undefined) {
    try {
      const parsed = JSON.parse(body[2]) as {
        error?: { message?: unknown } | string;
        message?: unknown;
      };
      const text =
        typeof parsed.error === "string" ? parsed.error : (parsed.error?.message ?? parsed.message);
      if (typeof text === "string" && text.trim().length > 0)
        return shown(`${body[1]} ${oneLine(text)}`);
    } catch {
      // Not JSON after all: the whole line below.
    }
  }
  const stripped = flat.replace(/^Model provider \S+ failed:\s*/u, "");
  return shown(stripped.length > 0 ? stripped : "the provider returned an empty error");
}

function fixIn190(input: OneShotTurnFailureInput): string {
  const entry = chatProviderCatalogEntryForBackend(input.backend);
  const backend = entry?.backend ?? input.backend?.trim().toLowerCase();
  const name = backend ?? "the model backend";
  const again = "then run this command again";
  switch (causeIn190(input.message)) {
    case "credential":
      if (entry?.credential === "omega-connect")
        return `${name} refused the key. Store a working one with \`omega login ${entry.backend} --api-key\`${entry.apiKeyEnv !== undefined ? ` (or set ${entry.apiKeyEnv})` : ""}, ${again}.`;
      return entry?.credential === "service-account" && entry.apiKeyEnv !== undefined
        ? `${name} refused the credential. Point ${entry.apiKeyEnv} at a service-account key file that can use this model, ${again}.`
        : `${name} refused the credential. Fix it, ${again}.`;
    case "model-not-found":
      return backend === "ollama"
        ? `Ollama has no model named "${input.model}". Download it with \`ollama pull ${wordToCopy(input.model, "MODEL")}\`, or pick one that \`ollama list\` shows, ${again}.`
        : `${name} has no model named "${input.model}". \`omega models\` lists the model ids this install knows; run this command again with one of them.`;
    case "unreachable":
      return entry?.vendor !== undefined && VENDOR_PROFILES[entry.vendor].keyless === true
        ? `Omega could not reach the ${name} server. Start it${backend === "ollama" ? " (`ollama serve`), or point OLLAMA_HOST at it" : ""}, ${again}.`
        : `Omega could not reach ${name}. Check the network connection, ${again}.`;
    case "rate-limit":
      return `${name} is rate-limiting or overloaded. Wait a minute, ${again}.`;
    case "quota":
      return `The ${name} account is out of credit or quota. Add credit with the provider, ${again}.`;
    default:
      return `Fix the cause above, ${again}.`;
  }
}

/**
 * What Google says of a model that the plan does not have, and of the limit of a day: "Add credit" was the wrong repair there, so a script
 * gets the right one also where the words of 1.9.0 stand. Undefined for every other failure.
 */
function fixOfPlanLimit(input: OneShotTurnFailureInput, refusedModel?: RefusedModelAdvice): string | undefined {
  const isDay = Boolean(input.askedWaitMs) && /\bquota\b[^]*\bretry in\b/iu.test(input.message);
  if (causeIn190(input.message) !== "quota" || !(isDay || isNotInPlan(input.message))) return undefined;
  return withRefusedModel(buildOneShotTurnFailure(input), refusedModel).fix;
}

/** The failure as 1.9.0 described it. */
function failureIn190(input: OneShotTurnFailureInput, refusedModel?: RefusedModelAdvice) {
  const detail = detailIn190(input.message);
  const fix = fixOfPlanLimit(input, refusedModel) ?? fixIn190(input);
  const sessionId = ownField(input, "sessionId");
  const saved =
    sessionId === undefined
      ? "  The message was not saved."
      : `  The message is saved in session ${sessionId}. After the fix, \`${input.resume ?? goOnCommand({ session: sessionId }).command}\` reopens it.${andThen(input.resumeNote)}`;
  const text = ["", `  ✗ The message failed: ${detail}`, `  Fix: ${fix}`, saved, ""].join("\n");
  return { detail, fix, text };
}

/** A failed `-p` run, or a prompt given as an argument. `notRunning` names a local model server that refused the call. */
export function writeOneShotFailureForScript(
  io: ChatCommandIo,
  input: OneShotTurnFailureInput,
  notRunning?: string,
  refusedModel?: RefusedModelAdvice,
): void {
  const before = failureIn190({ ...input, message: copilotRefusalIn190(input.message) }, refusedModel);
  const now = withRefusedModel(buildOneShotTurnFailure(input), refusedModel);
  // No script reads the screen of a person: they get one text, the better one.
  if ((io.stdout ?? process.stdout).isTTY === true) {
    writeOut(io, formatOneShotTurnFailure(now));
    return;
  }
  writeOut(io, before.text);
  if (now.cause.kind === "connection-dropped") {
    writeBesideAnswer(io, `\n  ${now.summary}\n  Cause: ${now.cause.detail}\n  Next: ${now.fix}\n`);
    return;
  }
  const cause = notRunning ?? now.cause.detail;
  if (cause !== before.detail) writeBesideAnswer(io, `  Cause: ${cause}\n`);
  if (now.fix !== before.fix) writeBesideAnswer(io, `  Fix: ${now.fix}\n`);
}

/** A failed `-p` run with `--json`: the record on stdout, in the words a script knows. */
export function oneShotFailureRecord(input: OneShotTurnFailureInput, refusedModel?: RefusedModelAdvice): OneShotTurnFailure {
  const record = buildOneShotTurnFailure({
    ...input,
    message: copilotRefusalIn190(input.message),
    record: true,
  });
  return { ...record, fix: fixOfPlanLimit(input, refusedModel) ?? record.fix };
}

/** What that record does not say better goes to stderr. */
export function writeBesideRecord(io: ChatCommandIo, input: OneShotTurnFailureInput, refusedModel?: RefusedModelAdvice): void {
  const isPlan = fixOfPlanLimit(input, refusedModel) !== undefined;
  const now = withRefusedModel(buildOneShotTurnFailure(input), isPlan ? refusedModel : undefined);
  const record = oneShotFailureRecord(input, refusedModel);
  const stderr = io.stderr ?? process.stderr;
  if (now.cause.detail !== record.cause.detail) stderr.write(`  Cause: ${now.cause.detail}\n`);
  if (now.fix !== record.fix) stderr.write(`  Fix: ${now.fix}\n`);
}

/** A failed turn of a piped chat: what stderr adds to the lines on stdout. */
export function writeTurnFailureBesideOutput(
  io: ChatCommandIo,
  input: { readonly message: string; readonly answerCut?: boolean; readonly askedWaitMs?: number },
  refusedModel?: RefusedModelAdvice,
): void {
  if (input.answerCut === true)
    writeBesideAnswer(io, `  ${cutAnswerHeadline(input.message)} ${CUT_ANSWER_KEPT}\n`);
  else if (isContextWindowFullError(input.message))
    writeBesideAnswer(
      io,
      `  This chat is longer than the model can read at once.\n  ${CONTEXT_WINDOW_FULL_FIX}\n`,
    );
  else if (refusedModel !== undefined)
    writeBesideAnswer(io, `  ${refusedModel.what}\n  ${refusedModel.inChat}\n`);
  else if (isAuthError(input.message))
    writeBesideAnswer(io, `  ${TURN_CREDENTIAL_REFUSED}\n  ${turnSignInAgain()}\n`);
  else {
    const account = accountFailureLines(input.message);
    if (account !== undefined) writeBesideAnswer(io, `  ${account[0]}\n  ${account[1]}\n`);
    if (input.askedWaitMs)
      writeBesideAnswer(io, `  The provider asks to wait ${waitInWords(input.askedWaitMs)}.\n`);
  }
}

/**
 * The words by which a failed model call is told apart when its error has no status and no code.
 */

/** A failure that passes: the call is sent again. */
export const TRANSIENT_MESSAGE_PATTERN =
  /fetch failed|other side closed|econnreset|etimedout|eai_again|enotfound|socket hang ?up|network(?:[ _-]?error)?|timed? ?out|premature close|too many requests|rate.?limit|resource.?exhausted|deadline.?exceeded|overloaded|server is busy|service unavailable|unavailable|bad gateway|gateway time|\b(?:408|409|429|5\d\d)\b/i;

/** A request the server refuses: the call is not sent again, whatever else the message says. */
export const CLIENT_ERROR_MESSAGE_PATTERN =
  /\b4(?:0[01345]|22)\b|invalid_request|unauthorized|forbidden|not_found|bad request/i;

/**
 * What the command line reads as well: a model the account cannot use, an account without credit, a limit's period. The
 * parser quotes 20 characters at most, so longer phrases are not here.
 */
const ACCOUNT_MESSAGE_PATTERN =
  /gateway time-?out|\bmodel_not_found\b|\bmodel not supported\b|\bnot entitled\b|\bmissing entitlement\b|\bentitlement (?:required|missing|denied)\b|insufficient[_ ]quota|out of credits?|insufficient (?:credits?|balance|funds)|billing[_ ](?:hard[_ ]limit|not[_ ]active)|plan[_ -]?limit|allocated ?quota|per[ _-]?(?:second|minute|day|week|month)|quota/i;

const FAILURE_WORDS = new RegExp(
  [ACCOUNT_MESSAGE_PATTERN, CLIENT_ERROR_MESSAGE_PATTERN, TRANSIENT_MESSAGE_PATTERN]
    .map((pattern) => pattern.source)
    .join("|"),
  "gi",
);

/**
 * The words of the patterns above that `message` holds, in lower case, and nothing beside them. An error that quotes
 * nothing of a server's text names them, so that it is still taken for the same kind of failure.
 */
export function failureWords(message: string): string[] {
  // `rate.?limit` and two more take any character between their words.
  const spelled = [...message.matchAll(FAILURE_WORDS)].map(([word]) =>
    word.toLowerCase().replace(/^(rate|resource|deadline).(limit|exhausted|exceeded)$/s, "$1 $2"),
  );
  return [...new Set(spelled)];
}

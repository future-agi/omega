import { displayText } from "../display-cut.js";
import { ownField } from "../own-fields.js";
import { OAuthError } from "./oauth-flow.js";

/** What happened, as a sentence that follows "OAuth login failed: ", and whether an API key may work instead. */
export interface SignInFailureWords {
  readonly what: string;
  readonly tryKey: boolean;
}

/**
 * A failed sign-in in plain words: what happened.
 * `undefined` for a failure whose own message already says it (a port in use, a store that cannot be written).
 */
export function signInFailureWords(error: unknown, who: string): SignInFailureWords | undefined {
  if (error instanceof TypeError) {
    // `fetch` throws a TypeError when it gets no answer at all.
    return { what: `could not reach ${who}. Check the connection.`, tryKey: false };
  }
  if (!(error instanceof OAuthError)) return undefined;
  const status = ownField(error, "status");
  const code = ownField(error, "code");
  const answer = ownField(error, "vendor");
  if (code === "network")
    return {
      what: `could not reach ${who} before the code expired. Check the connection.`,
      tryKey: false,
    };
  if (code === "not_completed") return { what: error.message, tryKey: false };
  if (answer === undefined) return undefined;
  const reason = oneLine(answer.message ?? answer.code ?? "");
  const says =
    reason.length > 0 ? ` It answered: ${reason}${/[.!?]$/u.test(reason) ? "" : "."}` : "";
  if (answer.code === "access_denied")
    return { what: "the sign-in was cancelled or declined in the browser.", tryKey: false };
  if (answer.code === "expired_token")
    return { what: "the code expired before the sign-in was approved.", tryKey: false };
  if (answer.code === "invalid_grant")
    return {
      what: `${who} no longer accepts this sign-in's code: it expired or was already used.`,
      tryKey: false,
    };
  if (/country|region|territory/iu.test(`${answer.code ?? ""} ${answer.message ?? ""}`)) {
    return { what: `${who} does not offer this sign-in in your country or region.`, tryKey: true };
  }
  if (status !== undefined && (status >= 500 || status === 429)) {
    return {
      what: `${who} could not answer right now (HTTP ${status}). Wait a minute.${says}`,
      tryKey: false,
    };
  }
  return {
    what: `${who} refused the sign-in${status !== undefined && code !== "refused_by_vendor" ? ` (HTTP ${status})` : ""}.${says}`,
    tryKey: true,
  };
}

/** The one line the chat shows for a failed sign-in; the chat adds its own way on after it. */
export function signInFailureLine(label: string, words: SignInFailureWords): string {
  return `${label} sign-in failed: ${words.what} Nothing was stored.`;
}

/** A vendor's sentence as one short line without control characters. */
function oneLine(text: string): string {
  return displayText(text, { max: 200, suffix: "…" }).replace(/\s+/gu, " ").trim();
}

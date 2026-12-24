import { displayText } from "../display-cut.js";
import { ownField, regExpTest } from "../own-fields.js";
import { screenedTokenErrorText } from "./token-error-body.js";

/** Room for a whole JSON answer: a cut one does not parse. */
const ANSWER_MAX = 8_000;
const REASON_MAX = 300;
/** The start of JSON or of a page, or more than one line. */
const NOT_A_LINE = /^[[{<]|\n/u;

/**
 * Why a provider refused a request, in its own words and without the JSON or HTML around them. Undefined when the
 * answer holds no sentence that can be shown. The body goes through the token endpoints' screen first.
 */
export async function providerReason(response: Response): Promise<string | undefined> {
  const text = (await screenedTokenErrorText(response, [], ANSWER_MAX)).trim();
  const reason = displayText(reasonIn(text).replace(/\s+/gu, " ").trim(), {
    max: REASON_MAX,
    suffix: "…",
  });
  return reason.length > 0 ? reason : undefined;
}

function reasonIn(text: string): string {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    // One plain line is a sentence; a page or a cut answer is not.
    return regExpTest(NOT_A_LINE, text) ? "" : text;
  }
  if (answer === null || typeof answer !== "object")
    return typeof answer === "string" ? answer : "";
  const own = (from: unknown, name: string): unknown =>
    from !== null && typeof from === "object"
      ? ownField(from as Record<string, unknown>, name)
      : undefined;
  const error = own(answer, "error");
  for (const said of [
    own(answer, "error_description"),
    own(error, "message"),
    own(answer, "message"),
    own(answer, "detail"),
    error,
    own(error, "code"),
    own(error, "type"),
  ]) {
    if (typeof said === "string" && said.trim().length > 0) return said;
  }
  return "";
}

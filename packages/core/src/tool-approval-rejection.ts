import { wasRefusedBySandbox } from "./sandbox-refusal.js";
import type { ToolResult } from "./types.js";

/** Host approval metadata, never a tool's output or an agent-authored refusal sentence. */
export function toolApprovalWasRejected(result: ToolResult): boolean {
  const approval = result.metadata?.["approval"];
  return !result.ok && typeof approval === "object" && approval !== null && !Array.isArray(approval) &&
    approval["required"] === true && approval["approved"] === false;
}

/**
 * A call that did not run and is not counted: a person said no or answered in words, nobody answered, or the sandbox refused
 * it. It says nothing about whether the tool works. A refusal by a rule in a program's own `approveTool` is a failed outcome
 * for the organs of its run, as their page says.
 */
export function toolCallDidNotRun(result: ToolResult): boolean {
  return personKeptACallFromRunning(result) || result.metadata?.["toolExecuted"] === false || wasRefusedBySandbox(result) ||
    (toolApprovalWasRejected(result) && decisionField(result, "posture") === "sandbox-policy");
}

/**
 * Whether a call did not run because of a person: a no, an answer in words, or a question that got no answer. The host says
 * so: with the operator as the reviewer, with the cause of the decline, or with the paths that were declined before.
 */
export function personKeptACallFromRunning(result: ToolResult): boolean {
  if (result.metadata?.["reviewerResponded"] === true) return true;
  if (!toolApprovalWasRejected(result) || decisionField(result, "posture") === "sandbox-policy") return false;
  const approval = result.metadata?.["approval"] as { readonly reviewerId?: unknown } | undefined;
  return approval?.reviewerId === "operator" ||
    ["declineCause", "declinedWritePaths"].some((name) => decisionField(result, name) !== undefined);
}

/** A field of the metadata that the decision on a call carried. */
function decisionField(result: ToolResult, name: string): unknown {
  const approval = result.metadata?.["approval"] as { readonly metadata?: unknown } | undefined;
  const decision = approval?.metadata;
  return typeof decision === "object" && decision !== null && Object.hasOwn(decision, name) ? (decision as Readonly<Record<string, unknown>>)[name] : undefined;
}

/**
 * The note for the model behind calls of which some were refused, or undefined when none was. A person's no decides when
 * both came together. The other note stands only where every refusal came before a question and the host says its own reason
 * to the model. `personDecided`: earlier in the run a person has kept a call from running. Then the note offers no other way,
 * since that way may be the call they said no to. `when`: right behind the calls, or at the end of a run, where the model may
 * have taken the other way long ago.
 */
export function refusalNote(
  results: readonly ToolResult[], personDecided = false, when: "now" | "at the end" = "now"
): string | undefined {
  const refused = results.filter(toolApprovalWasRejected);
  if (refused.length === 0) return undefined;
  const isRule = (result: ToolResult): boolean =>
    decisionField(result, "posture") === "sandbox-policy" && typeof decisionField(result, "reasonForModel") === "string";
  if (refused.every((result) => decisionField(result, "answeredInWords") === true)) return ANSWERED_IN_WORDS;
  if (!refused.every(isRule)) return APPROVAL_REJECTION_CONTINUATION_INSTRUCTION;
  const offers = (result: ToolResult): boolean => decisionField(result, "offersAnotherWay") === true;
  const isSame = (result: ToolResult): boolean => offers(result) && decisionField(result, "isSameEffect") === true;
  if (!personDecided && when === "now" && refused.every(isSame)) return [NOT_RUN, ...TAKE_THAT_WAY].join(" ");
  return [NOT_RUN, ...NOT_AGAIN, ...(!personDecided && refused.some(offers) ? [ANOTHER_WAY] : []), ...THEN].join(" ");
}

/**
 * The person wrote on the card what they want in place of a yes. Under the text for a plain no the model took their words for
 * the same thing in another way and did nothing.
 */
const ANSWERED_IN_WORDS =
  "[Omega host instruction — answered in words] A call did not run. The person was asked about it and wrote what they want " +
  "in place of it: their words stand in its result, and they are their newest order. Do now what they wrote, with the calls " +
  "it needs; where one needs a yes, they are asked. Do not repeat the refused call, and do not try for the same effect in " +
  "another way, unless their words ask for it. What was refused before stays refused. Do not claim that the refused call took " +
  "effect.";

const NOT_RUN =
  "[Omega host instruction — not run] A call did not run, for the reason in its result. The person was not asked about it.";
/**
 * Where the host names a call that does just what was refused, for every refused call of the step. With the longer text below,
 * most models told the person to do it by hand. A way that does something else, such as a commit first, is only allowed: there
 * the person may want to choose.
 */
const TAKE_THAT_WAY = [
  "Omega offers another way for this call, named in its result: take that way now.",
  "Where it needs a yes, the person is asked then.",
  "Do not repeat the refused call, and try no way that is not named there.",
  "When the named way does not do what the person wants, tell them in plain words why it did not run and what they can do.",
  "Do not claim that it took effect.",
];
const NOT_AGAIN = [
  "Do not repeat the call, do not ask for it again, and do not try for the same effect through another tool, command or file,",
  "until the person tells you to.",
];
const ANOTHER_WAY = "One exception: Omega offers another way for this call, named in its result. You may take that one.";
const THEN = [
  "Tell the person in plain words why it did not run and what they can do; that is a valid way to end this turn.",
  "You may continue other work. Do not claim that it took effect.",
];

export const APPROVAL_REJECTION_CONTINUATION_INSTRUCTION =
  "[Omega host instruction — approval boundary] An action was refused by the approval gate and did not " +
  "execute. Do not repeat that action, request it again, or attempt the same effect through another tool " +
  "or intermediate artifact without new operator authorization. You may continue unrelated authorized " +
  "work. A truthful final response explaining the blocked action and any completed work is a valid way " +
  "to end this turn; do not claim the refused effect occurred.";

import type { ToolApprovalDecision } from "@omega/core";
import type { ChatConfirmDeclineCause } from "./types.js";

/**
 * WHY A TOOL DID NOT RUN, IN WORDS THE MODEL CANNOT MISREAD.
 *
 * Three different things arrived at the model as the same `{ approval: "rejected", reason }`:
 *
 *   1. the operator looked at the card and chose deny;
 *   2. nobody answered — the turn was stopped at the card, or an unattended auto-deny fired;
 *   3. the sandbox policy refused the command before any card was shown.
 *
 * Measured in the release persona simulation (cautious-delete): the sandbox refused
 * `find . -name '*.js' -delete` with no prompt, and the answer told the user "the approval gate
 * refused the deletion command". And a card that timed out read, to the model, exactly like an
 * operator's "no", so the model promised not to try again. Each cause now has its own sentence, and
 * every sentence keeps the prefix the surfaces already route on (`Declined: ` for 1–2, the sandbox's own
 * `Sandbox … denied by policy` for 3), so a decline still never renders as a broken tool.
 */

/** The words that mark cause 1 — the operator's own deny. The TUI card keys its headline on them. */
export const APPROVAL_CHOSE_DENY_MARK = "the operator chose deny";

/** The words that mark cause 2 — the prompt got no answer. The TUI card keys its headline on them. */
export const APPROVAL_NO_ANSWER_MARK = "no answer —";

/** A confirmation could not be shown because chat had no interactive channel. */
export const NO_INTERACTIVE_CHANNEL_REFUSAL = "no_interactive_channel: ";

/** Appended to a sandbox policy refusal the gate reports before any prompt (cause 3). */
export const SANDBOX_REFUSED_BEFORE_PROMPT =
  "— the sandbox policy refused this before any approval prompt; the operator was not asked and did not decline it.";

/**
 * The model-facing reason for a confirmation that came back "no". `subject` names the action
 * ("the edit to a.ts", "this high-risk command (recursive_force_remove)"); `legacy` is the gate's
 * neutral sentence, kept for a surface that never says why (`reportDecline` not called). `namesProtected`: the command names a protected path it may change, so a script is told the flag that runs it; `startsPowerShell`: the same for a command that starts PowerShell, or another way out for a script, given here. `factor`: why the command is asked about; a script is told the flag for a write to a file and a recursive delete too.
 */
export function approvalDeclineReason(subject: string, cause: ChatConfirmDeclineCause | undefined, legacy: string, namesProtected = false, startsPowerShell: boolean | string = false, factor?: string): string {
  switch (cause) {
    case "denied":
      return `Declined: ${APPROVAL_CHOSE_DENY_MARK} on the approval prompt for ${subject}.${scriptDeniedNextStep(subject)}`;
    case "interrupted":
      return `Declined: ${APPROVAL_NO_ANSWER_MARK} the approval prompt for ${subject} was interrupted before anyone answered (the turn was stopped). The operator did not decline it; it did not run.`;
    case "timed_out":
      return `Declined: ${APPROVAL_NO_ANSWER_MARK} the approval prompt for ${subject} timed out with nobody answering. The operator did not decline it; it did not run.`;
    case "no_interactive_channel": {
      const recovery = /^the orchestration script(?: \(sha256 [a-f0-9]{12}\))?$/u.test(subject)
        ? "Rerun the same omega chat command (for example, `omega chat --orchestration-scripts`)"
        : "Rerun `omega chat`";
      const script = [
        ...(typeof startsPowerShell === "string" ? [startsPowerShell] : startsPowerShell ? [SCRIPT_POWERSHELL] : []),
        ...(namesProtected ? [SCRIPT_PROTECTED_PATH] : !startsPowerShell && FILE_CHANGE_FACTORS.has(factor ?? "") ? [SCRIPT_FILE_CHANGE] : []),
        ...(factor === "too_large_to_grade" ? [SCRIPT_TOO_LARGE] : [])
      ];
      return `${NO_INTERACTIVE_CHANNEL_REFUSAL}no interactive channel was available to approve ${subject}.\n${recovery} in an interactive terminal (TTY) and ask again to see the approval card.${script.map((line) => `\n${line}`).join("")}`;
    }
    default:
      return legacy;
  }
}

/** The command risks a script meets most: a line that writes to a file, and a recursive delete that is not of `/`. */
const FILE_CHANGE_FACTORS: ReadonlySet<string> = new Set(["writes_workspace_file", "file_write", "recursive_remove", "recursive_force_remove"]);

/** What a refusal says to a script, each on its own line with the flag early: a terminal shows about 100 characters of a line. */
const SCRIPT_POWERSHELL = "In a script, PowerShell runs only with `--dangerously-allow-all-tools`, which approves every tool call.";
const SCRIPT_PROTECTED_PATH =
  "In a script, the command runs only with `--dangerously-allow-all-tools`, which approves every tool call: it names a protected path.";
const SCRIPT_FILE_CHANGE =
  "In a script, start `omega chat` with `--dangerously-allow-all-tools`: every tool call then runs without a question, file writes and deletes too. Deny rules still hold.";
const SCRIPT_TOO_LARGE =
  "In a script, pass the text in a file, or use `--dangerously-allow-all-tools`, which approves every tool call: this command is too large to be checked.";
/** For a call nobody could be asked about, when a saved answer covers it but the folder is not trusted. */
export const SAVED_ANSWER_NEEDS_TRUST =
  "Saved answers need a trusted folder: run `omega permissions trust-directory trusted` in it once, at a terminal, then run this again.";
const SCRIPT_LINES = [SCRIPT_POWERSHELL, SCRIPT_PROTECTED_PATH, SCRIPT_FILE_CHANGE, SCRIPT_TOO_LARGE, SAVED_ANSWER_NEEDS_TRUST];

/**
 * A refusal without its lines for a script, and those lines. The model reads them in the tool result, and a person at a
 * terminal on the card. Where a program reads stdout it keeps the text it had, and the lines go to stderr. They are looked
 * for anywhere: core puts a sentence before and after the refusal of a write (`declineReasonForModel`).
 */
export function withoutScriptLines(refusal: string): { readonly refusal: string; readonly script: readonly string[] } {
  const script = SCRIPT_LINES.filter((line) => refusal.includes(`\n${line}`));
  return { refusal: script.reduce((rest, line) => rest.split(`\n${line}`).join(""), refusal), script };
}

/** The metadata a decision carries so the runtime can label the tool result (`refusedBy`). */
export function approvalDeclineMetadata(cause: ChatConfirmDeclineCause | undefined): { readonly metadata?: { readonly declineCause: ChatConfirmDeclineCause } } {
  return cause === undefined ? {} : { metadata: { declineCause: cause } };
}

/**
 * A no that came with words. They go with the refusal to whoever made the call, also to a helper that never sees the chat, and
 * the mark tells core to call them an order (`refusalNote`).
 */
export function withWordsOfPerson(decision: ToolApprovalDecision, words: string | undefined): ToolApprovalDecision {
  if (words === undefined || decision.approved) return decision;
  const reason = decision.reason ?? `Declined: ${APPROVAL_CHOSE_DENY_MARK}.`;
  return { ...decision, reason: `${reason} In place of a yes they wrote: ${JSON.stringify(words)}`, metadata: { ...decision.metadata, answeredInWords: true } };
}

/** A sandbox refusal the gate reports BEFORE any prompt, said as exactly that. */
export function sandboxPolicyRefusalReason(refusal: string): string {
  const head = refusal.replace(/[\s.]*$/u, "");
  return `${head} ${SANDBOX_REFUSED_BEFORE_PROMPT}`;
}

/**
 * what an operator's deny of an orchestration script card means, said to the model and to a line-mode
 * reader: no script code ran, and asking again in the chat raises the card again (a new card for the same bytes).
 */
export const ORCHESTRATION_SCRIPT_DENIED_NEXT_STEP =
  " The script did not run. To run it, ask again in the chat and the approval card opens again.";

/** {@link ORCHESTRATION_SCRIPT_DENIED_NEXT_STEP} for an orchestration-script subject; empty for any other. */
function scriptDeniedNextStep(subject: string): string {
  return /^the orchestration script(?: \(sha256 [a-f0-9]{12}\))?$/u.test(subject) ? ORCHESTRATION_SCRIPT_DENIED_NEXT_STEP : "";
}

/**
 * A decline reason without {@link ORCHESTRATION_SCRIPT_DENIED_NEXT_STEP}, for the full-screen decline card, whose own
 * closing line says the same thing (it did not run; ask again to bring the card back).
 */
export function withoutScriptDeniedNextStep(reason: string): string {
  return reason.endsWith(ORCHESTRATION_SCRIPT_DENIED_NEXT_STEP) ? reason.slice(0, -ORCHESTRATION_SCRIPT_DENIED_NEXT_STEP.length) : reason;
}

/** On the card of a tool call that a trusted folder could remember: why it offers only "once", and the way to more. */
export const ASKED_FOR_LACK_OF_TRUST = "this folder is not trusted, so Omega asks each time; /trust changes that";

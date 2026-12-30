/**
 * What the default view says. One card can hold words for the person, notes for the model ("do not claim …", the receipts of
 * Omega's own tools) and marks for support (`[TUI-TURN-001]`, a diagnosis row). The default view draws the first kind;
 * `/verbose`, the pager and the stored receipts keep all three. Only drawing goes through this file: what is stored, sent to
 * the model or printed for a script does not change.
 */
import { refusalForPerson } from "../plain-command-words.js";
import { PROTECTED_PATH_REFUSAL, refusesOwnFolder } from "../own-folder-refusal.js";
import type { ClassifiedTurnFailureHeadline } from "../auth-error-hint.js";
import { partHiddenFirst } from "../terminal-text-sanitizer.js";
import { toolDisplayName } from "./tool-format.js";
import { VERBOSE_RECEIPT_HINT } from "./turn-summary.js";
import type { TuiMessage, TuiToolCard } from "./types.js";

/** Omega's own tools. Their results are notes for the model, so their card is one line that says what the call does. */
const OWN_TOOLS: ReadonlyMap<string, string> = new Map([
  ["tool_search", "Tool search"],
  ["society_status", "Agent status"],
  ["workflow_status", "Workflow status"],
  ["organism_status", "System status"],
  ["framework_status", "System status"],
  ["harness_status", "Setup status"],
  ["component_status", "Setup status"],
  ["memory_status", "Memory status"],
  ["tooling_status", "Tooling status"],
  ["realtime_status", "Live session status"],
  ["safety_status", "Permission status"],
  ["plan_task_tree", "Plan tasks"],
  ["run_task_tree", "Plan tasks"],
  ["dispatch_task_tree", "Plan tasks"],
  ["run_task_tree_direct", "Plan tasks"],
  ["run_task_tree_society", "Plan tasks"],
  ["run_task_tree_elastic", "Plan tasks"],
  ["drive_task_tree", "Continue plan"],
  ["advance_task_tree", "Continue plan"],
  ["continue_task_tree", "Continue plan"],
  ["inspect_task_tree", "Check plan"],
  ["task_tree_receipts", "Check plan"],
  ["start_background_task", "Start background work"],
  ["continue_background_task", "Continue background work"],
  ["inspect_background_tasks", "Inspect background tasks"],
  ["request_background_merge", "Merge background work"],
]);

/** How a plan call ended (task-tree-result-presentation.ts), for the person. */
const PLAN_OUTCOMES: ReadonlyMap<string, string> = new Map([
  ["direct path selected", "no plan needed"],
  ["merge review pending", "changes ready to bring in"],
  ["waiting for task-tree work", "still working"],
  ["task-tree evidence complete", "finished"],
  ["node result recorded", "one step finished"],
  ["no task-tree step ran", "nothing was ready to run"],
  ["task tree incomplete", "not finished yet"],
  ["task tree blocked", "blocked"],
  ["deferred", "put off, nothing ran"],
  ["task-tree step failed", "a step did not finish"],
  ["task-tree tool failed", "failed"],
]);

export function isOwnTool(name: string): boolean {
  return OWN_TOOLS.has(name);
}

/** The name of a tool on the screen. The line chat keeps {@link toolDisplayName}, whose words scripts read. */
export function screenToolName(name: string): string {
  return (
    OWN_TOOLS.get(name) ?? (name === "delegate_to_society" ? "Run agents" : toolDisplayName(name))
  );
}

/** What the call is about; the settings of an own tool (`route=auto waitMs=300`) say nothing to a person. */
export function screenToolDetail(name: string, detail: string | undefined): string | undefined {
  const text = partHiddenFirst(detail?.trim() ?? "");
  if (text.length === 0 || (isOwnTool(name) && /^[a-z]\w*=/iu.test(text))) return undefined;
  return text;
}

/** How the call ended, in a few words. "done" says no more than the check mark, so it is left out. */
export function screenToolOutcome(name: string, summary: string | undefined): string | undefined {
  if (summary === undefined || summary === "done") return undefined;
  if (!isOwnTool(name)) return summary;
  const known = PLAN_OUTCOMES.get(summary.split(" · ", 1)[0]!) ?? summary;
  return /[_=·]/u.test(known) ? undefined : known;
}

export interface ScreenToolLine {
  readonly detail?: string | undefined;
  readonly outcome?: string | undefined;
}

const OWN_FOLDER = "it names Omega's own folder, so it did not run";

const NOT_COMPLETED_RE =
  /^Tool \S+ couldn't complete\. \[TUI-[A-Z]+-\d{3}\] ([^\n]+)\nCheck the connection and configuration, then retry\.$/u;
/** The card of arguments the runtime refused (turn-error-copy.ts): its second row is the cause, written for the model. */
const ARGUMENTS_REFUSED_RE = /^Tool \S+ did not run — [^\n]* \[TUI-[A-Z]+-\d{3}\]\n(Invalid input for [^\n]+)/u;

/**
 * The card as one line, when a box around it would hold nothing more: a call of an own tool, a result that is only its
 * outcome, a failure with one plain cause. Undefined for a card with a body to read (output, a diff, a refusal).
 */
export function screenToolLine(tool: TuiToolCard): ScreenToolLine | undefined {
  const detail = screenToolDetail(tool.name, tool.detail);
  const output = tool.output?.trim() ?? "";
  const cause =
    tool.state === "failed"
      ? (NOT_COMPLETED_RE.exec(output) ?? ARGUMENTS_REFUSED_RE.exec(output))?.[1]
      : undefined;
  if (cause !== undefined) {
    return { detail, outcome: screenCause(cause) };
  }
  if (tool.state === "failed" && output.split("\n", 1)[0]!.includes("names Omega's own folder"))
    return { detail, outcome: OWN_FOLDER };
  const refused = tool.state === "failed" && /^Tool \S+ /u.test(output);
  if (
    refused ||
    tool.outputPath !== undefined ||
    !(isOwnTool(tool.name) || output === tool.summary)
  )
    return undefined;
  return { detail, outcome: screenToolOutcome(tool.name, tool.summary) };
}

/** Causes that are written for the model, by how they begin, and what they mean for the person. */
const CAUSES: readonly (readonly [string, string])[] = [
  ["Invalid input for ", "did not run, Omega filled in the request wrongly"],
  ["Declined: the operator chose deny", "you declined it, so it did not run"],
  ["Declined: no answer —", "its question got no answer, so it did not run"],
  ["Declined earlier in this turn:", "it could make a change that was not allowed, so it did not run"],
];

/** Why a call failed, for the person. */
export function screenCause(cause: string): string {
  if (refusesOwnFolder(cause)) return OWN_FOLDER;
  return CAUSES.find(([start]) => cause.startsWith(start))?.[1] ?? withoutModelNotes(cause);
}

/** A row of a refused call's card that the rows around it already say to the person. */
function saidAbove(line: string): boolean {
  return line.startsWith("Declined") && CAUSES.some(([start]) => line.startsWith(start));
}

/** A refusal also tells the model what it may not try instead, whether anybody was asked, and, at its end, the name of the rule. */
function withoutModelNotes(text: string): string {
  const cause = text
    .replace(/ — the sandbox policy refused this before any approval prompt.*$/u, "")
    .replace(PROTECTED_PATH_REFUSAL, "Protected path: ");
  return cause.startsWith("Declined: ")
    ? cause.replace(/ The write to .*$/u, "").replace(/ \([a-z]+(?:_[a-z]+)+\)(?=\.?$)/u, "")
    : cause;
}

/**
 * A line of the start that the one safety line (`start-safety-line.ts`) stands for; `/status` has the rest. What this computer
 * cannot do for the project's own agents is said in full.
 */
function isStartDetail({ id, text }: Pick<TuiMessage, "id" | "text">): boolean {
  return (
    /^(?:reduced-trust|trust-withheld|full-access|start-detail)-/u.test(id) ||
    (id === "sys-stored-choice" && !/[,.] /u.test(text)) ||
    (id === "sys-payer" && /^Using .+ with the key in [A-Z0-9_]+\.$/u.test(text)) ||
    (id === "sys-network-none" && !text.includes("this project's"))
  );
}

/** Whether the default view leaves a message out. `/verbose` shows it, and the pager with `r`. */
export function drawsNothing(message: Pick<TuiMessage, "id" | "text" | "role">): boolean {
  return message.role === "system" && message.text !== "" && screenNotice(message, false) === "";
}

/** What Omega does without asking, where it was known before anybody spoke: then the first words of the chat say it. */
export function safetyAtStart(messages: readonly TuiMessage[]): string | undefined {
  const at = messages.findIndex(({ id }) => id.startsWith("start-safety-"));
  const isFirst = !messages.slice(0, Math.max(0, at)).some(({ role }) => role === "user" || role === "assistant");
  return isFirst ? messages[at]?.text : undefined;
}

/** Of the safety line, only what a person must act on or know at the start; the permission level itself stands in the bottom row. */
export function neededAtStart(line: string | undefined): string | undefined {
  if (line === undefined || / changes that\.| not used until you trust this folder: /u.test(line)) return line;
  const kept = line
    .split(/(?<=[a-z]\.) (?=\S)/u)
    .filter((one) => /rarely asks|Files can be lost|outside this folder\.$|held for your last chat/iu.test(one));
  return kept.length === 0 ? undefined : kept.join(" ");
}

/**
 * What the chat on a screen of its own draws. Its first words say what Omega does without asking (`start-safety-`), and the chat does not
 * say it again. Who typed ahead has not read it there: a line that comes behind a message stands in the chat.
 */
export function drawnOnOwnScreen(messages: readonly TuiMessage[], hasStart: boolean): TuiMessage[] {
  const isSaid = hasStart && safetyAtStart(messages) !== undefined;
  return messages.flatMap((message) => {
    if (drawsNothing(message)) return [];
    if (!message.id.startsWith("start-safety-")) return [message];
    return isSaid ? [] : [message];
  });
}

/** A masked-secret notice that only names a field of Omega's own receipt: no secret of the person was in it. */
export function aboutOwnReceipt(name: string, notice: string): boolean {
  return isOwnTool(name) && /^\d+ secret-named/u.test(notice);
}

const CODE_RE = / ?\[TUI-[A-Z]+-\d{3}\]/gu;
const SUPPORT_ROW_RE = /^(?:Diagnosis: route=.*|Details withheld\.)$/u;

/** A card Omega wrote about a failure, without the rows and codes that are for support or for the model. */
export function screenFailure(text: string): string {
  return text
    .split("\n")
    .filter((line) => !SUPPORT_ROW_RE.test(line) && !saidAbove(line))
    .map((line) =>
      withoutModelNotes(line)
        .replace(CODE_RE, "")
        .replace(
          /^Tool (\S+) (?=was |did not |couldn't )/u,
          (_, name: string) => `${screenToolName(name)} `,
        ),
    )
    .filter((line, index, lines) => line.length > 0 || (index > 0 && index < lines.length - 1))
    .join("\n");
}

/** What went wrong, in the words of a person who uses the chat. The record keeps the exact line, for support and `omega gateway`. */
const PLAIN_FAILURES: Readonly<Partial<Record<ClassifiedTurnFailureHeadline, string>>> = {
  "Message failed: this OAuth session was revoked or replaced.": "Your sign-in has ended.",
  "Message failed: the AI provider rejected the current credential.": "The service did not accept your key or sign-in.",
  "Message failed: your account is not allowed to use this model or route.": "Your account may not use this model.",
  "Message failed: your provider plan's usage limit has been reached.": "The limit of your plan is used up.",
  "Message failed: your provider account is out of credit.": "Your account at the service has no credit left.",
  "Message failed: the limit of your provider account is used up.": "The limit of your account is used up.",
  "Message failed: the AI provider is rate-limiting or overloaded right now.": "The service is busy or away right now.",
  "Message failed: the AI provider hit a temporary request error.": "The service broke off without an answer.",
  "Message failed: blocked by the AI provider's safety policy.": "The service refused this message for its safety rules.",
  "Message failed: the model stream stalled before finishing.": "The answer stopped coming in before it was finished.",
  "Message failed: couldn't reach the AI provider.": "Omega does not reach the service of your model.",
};

/** The ids of the messages that say why a chat did not start. */
const START_FAILED = "sys-start-fix-";

/** The parts of a failure, which notice-words.ts puts into the one form: what happened, what to do now, and what else is known. */
export interface SaidFailure {
  readonly what: string;
  readonly now: readonly string[];
  readonly more: readonly string[];
}

/** The parts of a notice about something that went wrong; undefined for every other notice. */
export function saidFailure({ id, text, failed }: Pick<TuiMessage, "id" | "text" | "failed">, shown: string): SaidFailure | undefined {
  const [first = "", ...rest] = shown.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (failed !== undefined) {
    // One paragraph (ended-access.ts): its first sentence says what ended.
    const [, what = first, then = ""] = /^(.+?[.!?]) (?=[A-Z])(.+)$/u.exec(first) ?? [];
    const steps = then.split(/ (?=Your (?:\d+ )?messages? (?:is|are) )/u);
    return { what, now: [...steps, ...rest].filter((step) => step !== ""), more: [] };
  }
  const isFailure = /^(?:Message (?:failed|stopped)[:.]|Startup failed|The chat did not start: )/u.test(text) || id.startsWith(START_FAILED);
  if (!isFailure || first === "") return undefined;
  const headline = first as ClassifiedTurnFailureHeadline;
  const plain = PLAIN_FAILURES[headline] ?? first.replace(/^Startup failed: /u, "The chat did not start: ").replace(/^✗ /u, "").replace(/^Message failed: (.)/u, (_, sign: string) => sign.toUpperCase());
  const isBack = / back in the box\.$/u.test(rest.at(-1) ?? "");
  const now: string[] = [];
  const more: string[] = [];
  for (const line of rest) {
    if (/^(?:Provider|details|Elapsed|Why): /u.test(line)) more.push(line.replace(/^Provider: /u, "It says: "));
    else now.push((isBack ? withoutResend(line) : line).replace(/^(?:Fix|Next): (.)/u, (_, sign: string) => sign.toUpperCase()));
  }
  if (isBack && PASSES_BY_ITSELF.has(headline)) now.push(now.pop()!.replace(/\.$/u, ", Enter sends it again."));
  return { what: plain, now, more };
}

/** Sending the same message again can help with these; a key, a limit or a model stays as it is. */
const PASSES_BY_ITSELF: ReadonlySet<ClassifiedTurnFailureHeadline> = new Set([
  "Message failed: the AI provider is rate-limiting or overloaded right now.",
  "Message failed: the AI provider hit a temporary request error.",
  "Message failed: the model stream stalled before finishing.",
  "Message failed: couldn't reach the AI provider.",
  "Message failed: the model call took longer than its time limit.",
  "Message failed: the provider did not answer.",
  "Message failed: the provider stopped in the middle of its answer.",
] as const);

/**
 * A message that failed in a chat that is open again: what went wrong then, and the rest of it (what was done, a part of an answer).
 * The page that a server sends instead of an answer is no words for a person.
 */
export function oldFailure({ text, failedTurn }: Pick<TuiMessage, "text" | "failedTurn">): { readonly failure: SaidFailure; readonly rest: string } | undefined {
  const start = "Turn failed: ";
  if (failedTurn === undefined || !text.startsWith(start)) return undefined;
  const said = text.slice(start.length);
  const raw = /^Model provider \S+ failed: (\d)?/u.exec(failedTurn.error);
  if (raw !== null && said.startsWith(failedTurn.error)) {
    const what = raw[1] === "5" ? "The service was busy or away." : "The service did not answer properly.";
    return { failure: { what, now: [], more: [] }, rest: said.slice(failedTurn.error.length).trim() };
  }
  const [first = "", ...rest] = said.split("\n\n");
  const [, what = first, then = ""] = /^(.+?[.!?]) (?=[A-Z])(.+)$/su.exec(first) ?? [];
  return { failure: { what: what.charAt(0).toUpperCase() + what.slice(1), now: then === "" ? [] : [then], more: [] }, rest: rest.join("\n\n") };
}

/** The message stands in the box: nobody has to type `/retry` or write it once more. */
const withoutResend = (line: string): string =>
  line.replace(/^Fix: wait a minute, then \/retry, or switch models with \/model\.$/u, "Fix: wait a minute, or choose another model with /model.").replace(/, (?:then|and) resend\.$/u, ".");

/** The rows of the check of written files that say something is wrong; the others repeat what the answer says. */
export function fileCheckProblems(notice: string): readonly string[] {
  return notice.split("\n").filter((line) => line.startsWith("File check failed"));
}

/**
 * A receipt nobody asked for, about the answer above it, Omega's own memory, or how full the chat is, which the row under the
 * input says: `/verbose` shows it, and the pager with `r`.
 */
function isUnaskedReceipt({ id, text }: Pick<TuiMessage, "id" | "text">): boolean {
  return (
    /^evidence-\d+$/u.test(id) ||
    id.startsWith("dream-ready-") ||
    id.startsWith("autocompact-plan-") ||
    /^▲ (?:context \d+% full|\d+% (?:of )?context left) — /u.test(text) ||
    (id.startsWith("completion-file-check-") && fileCheckProblems(text).length === 0)
  );
}

/** Signs in front of a row that a person would have to learn first. The words behind them say it already. */
const SIGN_IN_FRONT = /^( *)(?:⚠\uFE0F?|▲|↪|↻|↺|◇|⏰) +/gmu;

/** An answer without the indent that all its rows have, so that every answer begins under the margin like Omega's words. */
function atTheMargin(text: string): string {
  const rows = text.split("\n");
  const indent = Math.min(...rows.filter((row) => row.trim() !== "").map((row) => row.length - row.trimStart().length));
  return indent > 0 && Number.isFinite(indent) ? rows.map((row) => row.slice(indent)).join("\n") : text;
}

/**
 * A notice as this view draws it, empty when it draws nothing, without a sign in front. What the person's own `!command` printed
 * stays as it is, and so does the answer of a `/command`, but for the one form in which all of them say that they did not run.
 */
export function screenNotice(message: Pick<TuiMessage, "id" | "text">, verbose: boolean): string {
  const { id, text } = message;
  if (verbose)
    return id.startsWith("worked-")
      ? text.replace(VERBOSE_RECEIPT_HINT, "/verbose hides the details")
      : text;
  if (isUnaskedReceipt(message) || isStartDetail(message)) return "";
  if (id.startsWith("stream-withdrawn-")) return text.replace(/ \([a-z0-9_]+\)\.$/u, ".");
  if (/^cmd-(?!err-)/u.test(id)) return atTheMargin(refusalForPerson(text));
  if (id.startsWith("sh-")) return text;
  const said = /\[TUI-[A-Z]+-\d{3}\]/u.test(text) ? screenFailure(text) : text;
  return said.replace(SIGN_IN_FRONT, "$1");
}

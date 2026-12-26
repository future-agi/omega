// The trigger of the `actionFollowThrough` run option: which pending action, if any, the user's reply answers.
import { OMEGA_PLAN_ACTION_TOOL_NAME } from "./completion-audit.js";
import { contentText } from "./guardrails.js";
import type { JsonObject, Message } from "./types.js";

/** The question's own sentence: the text after the last sentence break (`.`, `!` or `?` before whitespace, or a line break). */
function questionSentence(question: string): string {
  let start = 0;
  for (const match of question.matchAll(/[.!?](?=\s)|\n/g)) start = match.index + match[0].length;
  return question.slice(start).trimStart();
}

const proposalOpener = /^(?:(?:shall|should|can|may)\s+i|do\s+you\s+want|would\s+you\s+like|want\s+me\s+to)\b/i;
const negationOrReport = /\b(?:don['’]t|not|never|avoid|instead\s+of|fail(?:ed)?|couldn['’]t|can['’]t|ran|did|i\s+(?:used|called|updated)|already|done)\b/i;
// Match only the opening words; a decline with a new request still leaves the reply to the model. Leading spaces,
// punctuation, symbols (such as `>`, `+` and `~`), emoji (keycaps such as 1️⃣ too) and list numbers ("1." or "2)") are skipped.
// The skip alternatives share no input: digits are in none of the classes, so the first class alone takes `#⃣` and `*⃣`,
// and the match stays linear on long runs.
const decline = /^(?:[\s\p{P}\p{S}\p{Extended_Pictographic}\p{M}\u200d]|\d+[.)]|\d\uFE0F?\u20E3)*(?:no|nope|nah|don['’]t|do\s+not|not\s+now|cancel|stop|never\s+mind|skip|leave\s+it|hold\s+on)\b/iu;

/** An exact, case-sensitive tool name, not a longer name or a URL path ("a/b"; "a/ b" lists two). Ordinary words require backticks. */
function toolNamePattern(name: string): RegExp {
  if (/^[A-Za-z]+$/.test(name)) return new RegExp(`\`${name}\``, "g");
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9_/-])(?<![A-Za-z0-9]\\.)${literal}(?![A-Za-z0-9_-])(?!\\/\\S)(?!\\.[A-Za-z0-9])`, "g");
}

function namesTool(sentence: string, name: string): boolean {
  return name !== "" && toolNamePattern(name).test(sentence);
}

// The proposed action names come right after the opener: "Shall I run mark-done?", "Do you want me to call `a` or `b`?",
// "Shall I go ahead with mark-done and set-done?". One of these verbs, or none, may come first, then an optional "the".
const actionVerb = String.raw`(?:run|call|use|execute|invoke|apply|trigger|try|do|perform)`;
const actionListStart = new RegExp(String.raw`^(?:(?:shall|should|can|may)\s+i|do\s+you\s+want|would\s+you\s+like|want\s+me\s+to)` +
  String.raw`(?:\s+(?:me\s+)?to)?(?:\s+go\s+ahead(?:\s+(?:and|with))?)?(?:\s+${actionVerb})?(?:\s+the)?\s+` + "`?$", "i");
// Between two names of that list: a comma, a slash, an ampersand, "or" or "and", optionally followed by one of the verbs
// again ("run mark-done or run set-done"), with optional backticks and spaces, and an optional "tool" after the name
// ("the mark-done tool or the set-done tool"). Nothing else joins two names.
const listSeparator = new RegExp("^`?(?:\\s+tool)?\\s*(?:,\\s*(?:(?:or|and)\\s+)?|(?:or|and)\\s+|\\/\\s*|&\\s*)" + String.raw`(?:${actionVerb}\s+)?(?:the\s+)?` + "`?$", "i");

interface NameSpan { readonly name: string; readonly start: number; readonly end: number }

/** The proposed-name occurrences in the sentence, in order, and the ones that form the action list after the opener. */
interface NameSpans { readonly spans: readonly NameSpan[]; readonly listed: ReadonlySet<NameSpan>; readonly listedNames: ReadonlySet<string> }

function nameSpans(sentence: string, names: ReadonlySet<string>): NameSpans {
  const found: NameSpan[] = [];
  for (const name of names) {
    if (name === "") continue;
    for (const match of sentence.matchAll(toolNamePattern(name))) found.push({ name, start: match.index, end: match.index + match[0].length });
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const spans: NameSpan[] = [];
  for (const span of found) if (spans.length === 0 || span.start >= spans.at(-1)!.end) spans.push(span);
  const listed = new Set<NameSpan>(), listedNames = new Set<string>();
  if (spans.length > 0 && actionListStart.test(sentence.slice(0, spans[0]!.start))) {
    for (let index = 0; index < spans.length; index += 1) {
      if (index > 0 && !listSeparator.test(sentence.slice(spans[index - 1]!.end, spans[index]!.start))) break;
      listed.add(spans[index]!);
      listedNames.add(spans[index]!.name);
    }
  }
  return { spans, listed, listedNames };
}

/**
 * A negation, failure or past-action report in the sentence. When the asked-about tool is in the action list right after
 * the opener, the names in that list are blanked first, so a token inside one, such as `done` in `mark-done`, is not a
 * report. Nothing else is blanked, and a token inside any other word or name counts, a later mention of a listed tool
 * too: "or is it already-done?" reports, even when `already-done` is a proposed tool.
 */
function reportsOrNegates(sentence: string, tool: string, names: NameSpans): boolean {
  if (!names.listedNames.has(tool)) return negationOrReport.test(sentence);
  let text = "", at = 0;
  for (const span of names.spans) {
    if (!names.listed.has(span)) continue;
    text += `${sentence.slice(at, span.start)} `;
    at = span.end;
  }
  return negationOrReport.test(text + sentence.slice(at));
}

/**
 * The proposal test for one tool; `others` lists the other proposed (candidate, mutating) tool names. A name in the
 * action list with the tool is read as a name, not as a report. The name spans are found once per `others` array,
 * and each tool's result is cached, so a question naming many tools stays cheap.
 * `candidate` holds for a tool the user may pick (named after the opener, or planned), whatever the report check says.
 */
export interface ActionFollowThroughProposal {
  (tool: string, others?: readonly string[]): boolean;
  readonly candidate: (tool: string) => boolean;
}

const declined: ActionFollowThroughProposal = Object.assign(() => false, { candidate: () => false });

/**
 * A human reply to a tool-free assistant question can trigger follow-through, unless the reply opens with a decline
 * or the question sentence contains a negation, failure or past-action report. A proposed tool must either:
 * - appear by name in that sentence after a proposal opener (e.g. "Shall I run update_record?"), or
 * - appear in an `omega_plan_action` frame since the last user-role message, including runtime continuations, with
 *   no later call of that tool, or result of it, before the question.
 * The caller restricts the resulting predicate to offered, mutating tools.
 */
export function actionFollowThroughProposal(messages: readonly Message[]): ActionFollowThroughProposal | undefined {
  // What background work reported stands right before the reply, as a row of its own: the question is above it.
  const asked = messages.length - (messages.at(-2)?.metadata?.["omegaSyntheticTurn"] === "background-results" ? 3 : 2);
  const reply = messages.at(-1), question = messages[asked];
  if (reply?.role !== "user" || reply.metadata?.["runtimeContinuation"] !== undefined || question?.role !== "assistant" ||
    (question.toolCalls?.length ?? 0) > 0 || typeof question.content !== "string") return undefined;
  const text = question.content.trimEnd();
  if (!text.endsWith("?")) return undefined;
  const sentence = questionSentence(text);
  if (decline.test(contentText(reply.content))) return declined;
  const namedProposal = proposalOpener.test(sentence);
  // Scan back from the question: a call of a tool, or its result, after a plan frame drops that frame's tool.
  const planned = new Set<string>(), ran = new Set<string>();
  // A tool result with only a call id counts as a run of the call it answers.
  const callNames = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "assistant") for (const call of message.toolCalls ?? []) callNames.set(call.id, call.name);
  }
  for (let index = asked - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "user") break;
    if (message.role === "tool") {
      const name = typeof message.name === "string" ? message.name
        : typeof message.toolCallId === "string" ? callNames.get(message.toolCallId) : undefined;
      if (name !== undefined && name !== OMEGA_PLAN_ACTION_TOOL_NAME) ran.add(name);
      continue;
    }
    if (message.role !== "assistant") continue;
    const calls = message.toolCalls ?? [];
    for (let at = calls.length - 1; at >= 0; at -= 1) {
      const call = calls[at]!;
      if (call.name !== OMEGA_PLAN_ACTION_TOOL_NAME) { ran.add(call.name); continue; }
      const tool = typeof call.arguments === "object" && call.arguments !== null && !Array.isArray(call.arguments) &&
        Object.hasOwn(call.arguments, "tool") ? (call.arguments as JsonObject)["tool"] : undefined;
      if (typeof tool === "string" && !ran.has(tool)) planned.add(tool);
    }
  }
  const candidate = (tool: string): boolean => planned.has(tool) || (namedProposal && namesTool(sentence, tool));
  // Per `others` array: its name spans, and each tool's report result. A tool outside the array is checked on its own.
  const byOthers = new WeakMap<readonly string[], { readonly spans: NameSpans; readonly reports: Map<string, boolean> }>();
  const reportsFor = (tool: string, others: readonly string[]): boolean => {
    if (!others.includes(tool)) return reportsOrNegates(sentence, tool, nameSpans(sentence, new Set([tool, ...others])));
    let entry = byOthers.get(others);
    if (entry === undefined) { entry = { spans: nameSpans(sentence, new Set(others)), reports: new Map() }; byOthers.set(others, entry); }
    let found = entry.reports.get(tool);
    if (found === undefined) { found = reportsOrNegates(sentence, tool, entry.spans); entry.reports.set(tool, found); }
    return found;
  };
  return Object.assign((tool: string, others: readonly string[] = []) => candidate(tool) && !reportsFor(tool, others),
    { candidate });
}

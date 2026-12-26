import { createHash } from "node:crypto";
import { canonicalJson, type Message } from "@omega/core";
import { ownField, regExpReplace, regExpTest } from "../own-fields.js";
import { REQUIRED_OMEGA_STATUS_ORGANS } from "./status-organ-catalog.js";

/**
 * A message has no number of steps, and neither has any other run of the program. This is what ends one that goes round
 * in a circle: so many steps in a row that bring nothing new. A message had this many steps in all before.
 */
export const STEPS_WITHOUT_NEWS = 32;
/** A helper of a team only looks and cannot change anything, so nothing becomes new by waiting; it hands over sooner. */
export const HELPER_STEPS_WITHOUT_NEWS = 12;
/**
 * The first time that a step comes again counts for nothing: a file is read again after a change, or because its text is
 * no longer in the context. From the next time on it is no news.
 */
const REPEATS_FOR_FREE = 1;
/** A step that was done longer ago than this is new again: what was read then has left the context since. */
const REMEMBERED_STEPS = 300;
/**
 * Waiting is no circle. A step that waits on purpose (`sleep 30`, `waitMs`, a tool that waits for work that goes on) weighs
 * a hundredth of another one, a step that takes long for any reason a tenth. The step after it, which looks at what was waited for, weighs the same.
 */
const LOOKS_AT_WORK: ReadonlySet<string> = new Set([
  "shell_output",
  "inspect_background_tasks",
  "inspect_task_tree",
  "wait_for_team",
]);
const WAITS_ON_PURPOSE = /(?:\b|_)(?:sleep|wait)/iu;
const WAIT_MS = 1_000;
const LONG_STEP_MS = 10_000;
const FULL_WEIGHT = 100;
/**
 * A step that is new and finds nothing: the part of a file behind its end, a search without a hit, a failure. After so
 * many of them in a row, repeated steps among them, the model is asked once what it looks for. When it says so it goes on,
 * and is asked again after four times as many. When it goes on without a word it has a few steps more, counted from its
 * next reply on, and then its last answer. One step that brings something begins the count anew.
 */
export const STEPS_THAT_FIND_NOTHING = 50;
const PATIENCE_AFTER_A_WORD = 4;
const STEPS_WITHOUT_A_WORD = 16;
/**
 * A step that says nothing and is not known to only look, such as a command that writes a file or a tool that saves
 * something, may have done its work. Many hundreds of them are worth the question too, and never the end.
 */
const SILENT_WORK = 10;
/** Omega's own tools that only look. */
const LOOKING_TOOLS: ReadonlySet<string> = new Set([
  "archive_search",
  "extract_pdf",
  "extract_spreadsheet",
  "fetch_url",
  "file_list",
  "file_read",
  "file_search",
  "find_files",
  "grep",
  "read_file",
  "recall",
  "session_search",
  "tool_search",
  "view_image",
  "web_fetch",
  "web_search",
  "workspace_search",
]);
/** What makes no difference to whether a command only looks: words in quotes, and an output that is thrown away. */
const QUOTED = /'[^']*'|"(?:[^"\\$`]|\\.|\$(?!\())*"/gu;
const THROWN_AWAY = /(?:\d|&)?>+\s*(?:&\d|\/dev\/null)/gu;
const MAY_WRITE =
  /[>`]|\$\(|\s-(?:exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)\b|\s--(?:output|in-place)\b|\bsort\b[^|;&\n]*\s-\w*o|\bsed\b[^|;&\n]*\s-\w*i|\buniq\s+(?:-\S+\s+)*[^-\s|;&]\S*\s+[^\s|;&]/u;
/** awk writes with a ">" and sed with a "w" that stand in quotes. */
const MAY_WRITE_IN_QUOTES = /\bawk\b[^\n]*>|\bsed\b[^\n]*w\s/u;
const PARTS = /\n|;|&&|\|\|?|&/u;
const LOOK =
  /^\s*(?:$|(?:cd|echo|true|cat|sed\s+-n|head|tail|grep|egrep|fgrep|rg|ag|find|fd|ls|tree|awk|cut|sort|uniq|tr|wc|nl|jq|stat|file|diff|cmp|test|\[|git\s+(?:grep|log|show|diff|status|blame|ls-files|rev-parse))(?:\s|$))/u;
const READ_CHARS = 200_000;

/**
 * What these tell is Omega itself, not the work, and every answer differs a little: a list of the steps so far, a count.
 * All of them are one and the same step, whatever they say.
 */
const OWN_STATE: ReadonlySet<string> = new Set([
  ...REQUIRED_OMEGA_STATUS_ORGANS,
  "organism_status",
  "task_tree_receipts",
]);

/** An order given again in the same words is the same step, whatever number or time the answer gives it. */
const ORDERS: ReadonlySet<string> = new Set([
  "remember",
  "schedule_task",
  "start_background_task",
  "delegate_to_society",
  "plan_task_tree",
  "dispatch_task_tree",
  "run_task_tree",
]);

/** Whether a tool of this exact name only tells about Omega itself; `mcp__ci__build_status` tells about the world. */
export function tellsOwnState(name: unknown): boolean {
  return typeof name === "string" && OWN_STATE.has(name);
}

interface StepCall {
  readonly name?: unknown;
  readonly arguments?: unknown;
}
interface StepResult {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly ok?: unknown;
  readonly content?: unknown;
  readonly error?: unknown;
}

export interface NoProgressWatch {
  /** Notes that a step begins, for a caller that does not know how long it took. */
  began(id: string): void;
  /**
   * Notes one step. True from the last of so many in a row on that brought nothing new: each was done before with the
   * same outcome, failed like one before it, or looked for something where there is nothing.
   */
  record(call: StepCall | undefined, result: StepResult, tookMs?: number): boolean;
  /** Steps in a row that brought nothing new; once it stopped, as many as there were then. */
  inARow(): number;
  /** How many steps so far did or found something that no step before them did, or waited on purpose: waiting is no circle. */
  news(): number;
  /** True when it stopped because its steps, new ones among them, found nothing. */
  foundNothing(): boolean;
  /** How many steps in a row found nothing, once each time when that is so many that the model is to say what it looks for. */
  takeQuestion(): number | undefined;
  /**
   * What the model wrote in a reply, "" for none. Words in the next reply after a question are its answer, and it goes on.
   * Words that come later are none: many models write a line beside a call now and then, also in a circle.
   */
  heard(text: string): void;
  /** True once {@link NoProgressWatch.record} was. */
  stopped(): boolean;
  /** The last step waited for something on purpose, or the one before it did. */
  isWaiting(): boolean;
}

export function createNoProgressWatch(limit = STEPS_WITHOUT_NEWS): NoProgressWatch {
  const seen = new Map<string, { times: number; at: number }>();
  const beginnings = new Map<string, number>();
  let step = 0;
  let news = 0;
  let inARow = 0;
  let weightInARow = 0;
  let weight = FULL_WEIGHT;
  let weightBefore = FULL_WEIGHT;
  let stoppedAt: number | undefined;
  let stoppedForNothing = false;
  let empty = 0;
  let emptyWeight = 0;
  let patience = STEPS_THAT_FIND_NOTHING * FULL_WEIGHT;
  let asksAt = patience;
  let isAsked = false;
  /** What the steps weigh that found nothing since the model read the question and went on without a word. */
  let unanswered: number | undefined;
  return {
    began(id) {
      beginnings.set(id, performance.now());
    },
    record(call, result, tookMs) {
      const id = String(result.id ?? "");
      const began = beginnings.get(id);
      beginnings.delete(id);
      const took = tookMs ?? (began === undefined ? 0 : performance.now() - began);
      weightBefore = weight;
      weight = weightOf(call, took);
      if (stoppedAt !== undefined) return true;
      step += 1;
      const key = stepKey(call, result);
      const before = key === undefined ? undefined : seen.get(key);
      const known = before === undefined || step - before.at > REMEMBERED_STEPS ? 0 : before.times;
      const times = isOld(result.content) ? Math.max(known, 1) : known;
      if (key !== undefined) {
        seen.delete(key); // the oldest stand first
        seen.set(key, { times: times + 1, at: step });
        for (const [old, { at }] of seen) {
          if (step - at <= REMEMBERED_STEPS) break;
          seen.delete(old);
        }
      }
      if (times === 0) {
        inARow = 0;
        weightInARow = 0;
      } else if (times > REPEATS_FOR_FREE) {
        inARow += 1;
        weightInARow += Math.min(weight, weightBefore);
      }
      const brought = whatCameOf(call, result);
      if (weight === 1 || (times === 0 && brought !== "nothing")) news += 1;
      if (times === 0 && brought === "something") {
        empty = 0;
        emptyWeight = 0;
        patience = STEPS_THAT_FIND_NOTHING * FULL_WEIGHT;
        asksAt = patience;
        isAsked = false;
        unanswered = undefined;
      } else if (times === 0 || times > REPEATS_FOR_FREE) {
        empty += 1;
        const isSilent = brought === "silence";
        const counts = Math.min(weight, weightBefore, isSilent ? SILENT_WORK : FULL_WEIGHT);
        emptyWeight += counts;
        if (unanswered !== undefined) unanswered = isSilent ? 0 : unanswered + counts;
      }
      if (weightInARow >= limit * FULL_WEIGHT) stoppedAt = inARow;
      else if (unanswered !== undefined && unanswered >= STEPS_WITHOUT_A_WORD * FULL_WEIGHT) {
        stoppedAt = empty;
        stoppedForNothing = true;
      }
      return stoppedAt !== undefined;
    },
    takeQuestion() {
      if (stoppedAt !== undefined || isAsked || emptyWeight < asksAt) return undefined;
      isAsked = true;
      return empty;
    },
    heard(text) {
      if (!isAsked || unanswered !== undefined || stoppedAt !== undefined) return;
      if (text.trim() === "") {
        unanswered = 0;
        return;
      }
      isAsked = false;
      patience *= PATIENCE_AFTER_A_WORD;
      asksAt = emptyWeight + patience;
    },
    news: () => news,
    foundNothing: () => stoppedForNothing,
    inARow: () => stoppedAt ?? inARow,
    stopped: () => stoppedAt !== undefined,
    isWaiting: () => Math.min(weight, weightBefore) === 1,
  };
}

function weightOf(call: StepCall | undefined, tookMs: number): number {
  if (tookMs < WAIT_MS) return FULL_WEIGHT;
  try {
    const name = String(call?.name);
    if (
      LOOKS_AT_WORK.has(name) ||
      WAITS_ON_PURPOSE.test(`${name} ${canonicalJson(argumentsOf(call))}`)
    )
      return 1;
  } catch {
    // Arguments that cannot be written down say nothing about a wait.
  }
  return tookMs < LONG_STEP_MS ? FULL_WEIGHT : 10;
}

/** The same step with the same outcome has the same key. What found nothing counts by that alone, whatever was asked for. */
function stepKey(call: StepCall | undefined, result: StepResult): string | undefined {
  try {
    const name = String(call?.name ?? result.name ?? "");
    if (tellsOwnState(name)) return digest("own state");
    if (ORDERS.has(name)) return digest(name, canonicalJson(argumentsOf(call)));
    const content = result.content;
    if (isOld(content)) return digest(name, "old");
    if (foundNothingAtAll(content)) return digest(name, "nothing");
    if (result.ok === false) {
      const why = canonicalJson([content ?? null, result.error ?? null]);
      return digest(name, "failed", withoutNames(withoutTimes(why)));
    }
    const asked = canonicalJson(argumentsOf(call));
    return digest(name, asked, withoutTimes(canonicalJson(withoutHint(content))));
  } catch {
    return undefined;
  }
}

function argumentsOf(call: StepCall | undefined): unknown {
  return call === undefined ? null : (ownField(call, "arguments") ?? null);
}

function digest(...parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("base64");
}

function fieldsOf(content: unknown): Record<string, unknown> | undefined {
  return typeof content === "object" && content !== null && !Array.isArray(content)
    ? (content as Record<string, unknown>)
    : undefined;
}

/** The engine gave the outcome of an earlier step back instead of running the same one again. */
function isOld(content: unknown): boolean {
  return fieldsOf(content)?.unchangedSincePriorCall === true;
}

/** An empty folder, or a search that had no file to look into. A search through files that has no hit is an answer. */
function foundNothingAtAll(content: unknown): boolean {
  const fields = fieldsOf(content);
  if (fields === undefined) return false;
  return (
    (fields.files === 0 && fields.hits === 0) ||
    (Array.isArray(fields.entries) && fields.entries.length === 0)
  );
}

/**
 * What came of a step. "silence" is no outcome from a step that may have done something; only one that is known to look
 * and nothing else can find nothing. A failure found nothing, whatever it says.
 */
function whatCameOf(
  call: StepCall | undefined,
  result: StepResult,
): "something" | "silence" | "nothing" {
  if (result.ok === false) return "nothing";
  if (!isEmptyOutcome(result.content ?? null)) return "something";
  if (LOOKING_TOOLS.has(String(call?.name ?? result.name))) return "nothing";
  const command = fieldsOf(argumentsOf(call))?.command;
  return typeof command === "string" && onlyLooks(command) ? "nothing" : "silence";
}

function isEmptyOutcome(content: unknown): boolean {
  if (content === null || isBlank(content)) return true;
  if (Array.isArray(content)) return content.every((part) => isBlank(fieldsOf(part)?.text));
  const fields = fieldsOf(content);
  // The answer of a database to a change: no rows, and how many it changed.
  if (fields === undefined || CHANGED.some((name) => Number(fields[name]) > 0)) return false;
  if (foundNothingAtAll(content) || fields.matchCount === 0) return true;
  if (["results", "matches", "hits", "items", "rows"].some((name) => isEmptyList(fields[name])))
    return true;
  if (isBlank(fields.stdout)) return fields.stderr === undefined || isBlank(fields.stderr);
  // The part of a file behind its end. A file that is attached as a picture has no text either.
  return isBlank(fields.content) && fields.attached !== true;
}

const CHANGED = ["rowCount", "changes", "affected", "affectedRows", "rowsAffected"];
const isBlank = (value: unknown): boolean => typeof value === "string" && value.trim() === "";
const isEmptyList = (value: unknown): boolean => Array.isArray(value) && value.length === 0;

/** Whether every part of a command only looks. In doubt it does not: work without a word is nothing to stop for. */
function onlyLooks(command: string): boolean {
  if (regExpTest(MAY_WRITE_IN_QUOTES, regExpReplace(command, THROWN_AWAY, " "))) return false;
  const bare = regExpReplace(regExpReplace(command, QUOTED, "Q"), THROWN_AWAY, " ");
  return !regExpTest(MAY_WRITE, bare) && bare.split(PARTS).every((part) => regExpTest(LOOK, part));
}

/** Omega adds a hint of its own to an outcome now and then (`exploration-budget.ts`). */
function withoutHint(content: unknown): unknown {
  const fields = fieldsOf(content);
  if (fields === undefined) return content ?? null;
  const { hint: _hint, ...rest } = fields;
  return rest;
}

/** "No such file" is the same failure for each path that is tried. */
function withoutNames(text: string): string {
  return text.replace(/(?:[\w.~-]*\/)+[\w.~-]*/gu, "").replace(/\b[\w-]+\.\w{1,5}\b/gu, "");
}

/** A clock in an outcome is no news: how long a step took, when it ran, the number of its process. */
function withoutTimes(json: string): string {
  const text = json.length <= READ_CHARS ? json : `${json.length} ${json.slice(0, READ_CHARS)}`;
  return text
    .replace(
      /"(?:\w*(?:Ms|_ms|At|_at)|ms|time|timing|timestamp|duration|elapsed|pid)":(?:-?[\d.]+|"[^"\\]{0,40}")/gu,
      "",
    )
    .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:[.,]\d+)?)?(?:Z|[+-]\d\d:?\d\d)?/gu, "")
    .replace(/\b\d{1,2}:\d\d(?::\d\d(?:[.,]\d+)?)?\b/gu, "")
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|secs?|seconds?|m|mins?|minutes?)\b/gu, "");
}

/** What the model is told when a run ends so; its next answer is the last one and has no tools. */
export function noProgressInstruction(count: number, foundNothing = false): Message {
  const why = foundNothing ? "found nothing" : "repeated earlier ones and brought nothing new";
  return {
    role: "user",
    content:
      `[no progress] Your last ${count} steps ${why}, so the work stops here. ` +
      "Say in plain words what is done, what you tried again and again and what came back, and what you need to go on. Do not call another tool.",
    metadata: { omegaSyntheticTurn: "steering" },
  };
}

/**
 * The watch of each run whose steps go into one, by the id of the run. It is known for as long as the step hook of the run
 * holds it: other runs, however many, do not push it out, and nothing is kept of a run that is over.
 */
const watches = new Map<string, WeakRef<NoProgressWatch>>();
const isOver = new FinalizationRegistry<string>((runId) => {
  if (watchOf(runId) === undefined) watches.delete(runId);
});

/** The watch that ends this run when it goes round in a circle. A run without one is for core's monitor to end. */
export const watchOf = (runId: string): NoProgressWatch | undefined => watches.get(runId)?.deref();

/**
 * The step hook's answer to a run that goes round in a circle, undefined while it gets on. The model is told once: when
 * one reply holds several calls, or a refused call comes after the stop, the note is there already. With `runId`,
 * {@link watchOf} knows from the first step on that this run has a watch.
 */
export function noProgressStop(
  watch: NoProgressWatch,
  call: StepCall | undefined,
  result: StepResult,
  tookMs?: number,
  runId?: string,
):
  | { readonly action: "finalize"; readonly reason: string; readonly messages: Message[] }
  | undefined {
  if (runId !== undefined && watchOf(runId) !== watch) {
    watches.set(runId, new WeakRef(watch));
    isOver.register(watch, runId);
  }
  const wasStopped = watch.stopped();
  if (!watch.record(call, result, tookMs)) return undefined;
  const messages = wasStopped ? [] : [noProgressInstruction(watch.inARow(), watch.foundNothing())];
  return { action: "finalize", reason: "no_progress", messages };
}

/**
 * What the step hook tells the model beside the outcome of a step, before anything is ended: after many steps that found
 * nothing it says what it looks for, or it finishes. Good long work answers and goes on.
 */
export function noProgressQuestion(watch: NoProgressWatch): Message[] {
  const count = watch.takeQuestion();
  if (count === undefined) return [];
  return [
    {
      role: "user",
      content:
        `[nothing found] Your last ${count} steps found nothing. Say in one sentence what you look for and where it can still be, and go on; ` +
        "or finish now, with what is done and what is missing.",
      metadata: { omegaSyntheticTurn: "steering" },
    },
  ];
}

/** The row in the chat; `run-status.ts` reads its number. */
export function noProgressReceipt(count: number): string {
  return `The last ${count} steps brought nothing new, so the message stopped with partial work. Type /continue to go on.`;
}

/**
 * The reliability guard of one run (`OmegaRuntimeRunOptions.reliabilityGuard`). It watches finished tool calls and does
 * three things, without a model call of its own:
 *
 * 1. It notices a run that is stuck: the same call failing the same way for the third time, or a file put back to a
 *    version that was already tried and changed away from. The next request then carries one short note.
 * 2. It notices an answer given too early: files were changed, and either the last test or build still fails, or nothing
 *    was run since the change. The answer is then sent back, once by default and never more than twice.
 * 3. It counts, for `RunOutput.metadata.reliability`.
 *
 * A run that changes no file is never sent back. Edits that go on, failures that change, and a return to a version whose
 * checks passed are progress and get no note.
 *
 * What it keeps is bounded: hashes, counters, and a few short command and path names for its notes. Tool output is hashed
 * and dropped. It never goes into a note, because a note stands in a trusted place of the request and tool output may
 * hold instructions of somebody else. The summary and the trace events hold counts and fixed words only. A run resumed in
 * the middle starts with an empty guard, which can only make it quieter.
 */
import { createHash } from "node:crypto";
import { readShellCommand, sameCommandText, type ShellPlan } from "./reliability-shell.js";
import { ownField } from "./own-fields.js";
import type { JsonObject, ToolCall, ToolResult } from "./types.js";

/** The most times one run's answer can be sent back, whatever the caller asks for. */
export const RELIABILITY_MAX_FINISH_REMINDERS = 2;
const MAX_CALLS = 64;
const MAX_FILES = 64;
const MAX_VERSIONS = 12;
const MAX_CHECKS = 16;
const MAX_JOBS = 16;
const MAX_NOTES = 8;
const LABEL_CHARS = 120;
/** How much of an output is read, from its end: that is where runners print their result. */
const OUTPUT_CHARS = 16_000;
const FAILURE_LINES = 6;

/** Options of the reliability guard. */
export interface ReliabilityGuardOptions {
  /**
   * How often an answer can be sent back: 0, 1 or 2. `0` leaves the notes about repeated failures on.
   *
   * @default 1
   */
  readonly maxFinishReminders?: number;
  /**
   * How many times the same call has to fail in the same way before the run is told to stop repeating it: 3 to 10.
   *
   * @default 3
   */
  readonly repeatedFailureThreshold?: number;
  /**
   * Whether an answer is also sent back when files were changed and nothing was run since. `false` leaves only the
   * reminder about a test or build that still fails.
   *
   * @default true
   */
  readonly remindUnchecked?: boolean;
}

export type ReliabilityFinishReason = "check_failing" | "change_unchecked";
export type ReliabilitySteerReason = "repeated_failure" | "edit_oscillation";

/**
 * Where a run stood at its end. `no_changes`: no file change was seen. `checked`: something ran without an error after the
 * last change. `check_failing`: the last run of a test or build failed. `unchecked`: nothing ran after the last change.
 * `changed`: only files without anything to run were changed, such as notes.
 */
export type ReliabilityFinalState =
  "no_changes" | "checked" | "check_failing" | "unchecked" | "changed";

/** Counts and fixed words only: no command, path or output. */
export interface ReliabilitySummary {
  readonly protocol: "omega-reliability-summary/v1";
  readonly finalState: ReliabilityFinalState;
  readonly toolCalls: number;
  readonly failedToolCalls: number;
  readonly fileChanges: number;
  readonly checksPassed: number;
  readonly checksFailed: number;
  /** Times the same call came back with the same failure as the time before. */
  readonly repeatedFailures: number;
  /** Times a file went back to a version already tried and not known to work. */
  readonly editOscillations: number;
  /** Notes that reached the model. */
  readonly steers: number;
  readonly finishReminders: number;
}

export interface ReliabilityNote<Reason extends string> {
  readonly reason: Reason;
  readonly message: string;
}

export interface ReliabilityObservation {
  readonly call: ToolCall;
  readonly result: ToolResult;
  readonly isError: boolean;
}

interface FailingCall {
  signature: string;
  streak: number;
  /** The file changes counted when the streak began. */
  changesAtStart: number;
  announceAt: number;
}

interface FileVersions {
  /** Hash of each full text written, or of each edit made, and whether a check passed while it was in place. */
  readonly known: Map<string, { works: boolean; undone: boolean }>;
  current: string | undefined;
  returns: number;
}

interface CommandOutcome {
  readonly exitCode: number | undefined;
  /** False when the command never ran: refused, denied, not found. */
  readonly ran: boolean;
  readonly text: string;
}

const SHELL_TOOLS: ReadonlySet<string> = new Set([
  "shell",
  "terminal_exec",
  "bash",
  "run_command",
  "execute_command",
]);
const WRITE_TOOLS: ReadonlySet<string> = new Set(["file_write", "write_file"]);
const EDIT_TOOLS: ReadonlySet<string> = new Set(["edit_file", "file_edit", "multi_edit"]);
const OTHER_CHANGE_TOOLS: ReadonlySet<string> = new Set([
  "multi_file_patch",
  "apply_patch",
  "file_delete",
  "file_move",
]);
/** Files that something can run, build or parse. A change to any other file needs no command after it. */
const CHECKABLE_FILE =
  /(?:\.(?:[cm]?[jt]sx?|vue|svelte|py|pyi|ipynb|rb|go|rs|java|kts?|scala|groovy|cs|fs|vb|c|cc|cpp|cxx|h|hpp|m|mm|swift|php|pl|pm|lua|r|jl|ex|exs|erl|hs|ml|clj|dart|zig|nim|sh|bash|zsh|fish|ps1|bat|sql|css|scss|less|html?|ya?ml|toml|json|jsonc|ini|cfg|conf|tf|tfvars|hcl|proto|graphql|gradle|cmake|mk|nix|patch|diff-target)|(?:^|\/)(?:Dockerfile|Containerfile|Makefile|GNUmakefile|Jenkinsfile|Procfile|Rakefile|Gemfile))$/iu;
/** A runner's own words for a failure, for a line whose exit code belongs to another command. "0 failed" is none. */
const FAILURE_SUMMARY =
  /\b[1-9]\d*\s+(?:failed|failing|failures?|errors?)\b|^[ \t]*(?:FAIL|FAILED|FAILURES?)\b|npm ERR!|ELIFECYCLE|error TS\d+|error\[E\d+\]|panicked at|Traceback \(most recent call last\)|BUILD FAIL|test result: FAILED/mu;
const FAILURE_LINE =
  /\b(?:errors?|err|fail(?:ed|ing|ures?|s)?|exception|traceback|assert\w*|cannot|can't|denied|refused|not found|no such|undefined|panicked|fatal|expected|unexpected|invalid)\b|error[:[]|✗|✕|×/iu;

/** Reads a field of a value of unknown type. A value put on `Object.prototype` is not seen. */
function own(value: unknown, key: string): unknown {
  return value === null || typeof value !== "object"
    ? undefined
    : ownField(value as Record<string, unknown>, key);
}

const ownText = (value: unknown, ...keys: readonly string[]): string | undefined => {
  for (const key of keys) {
    const found = own(value, key);
    if (typeof found === "string") return found;
  }
  return undefined;
};

const hash = (text: string): string =>
  createHash("sha256").update(text).digest("base64").slice(0, 22);

/** A command or path as one short line that cannot break out of the quotes a note puts around it. */
function label(text: string): string {
  const plain = text
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ")
    .replaceAll("`", "'")
    .replace(/\s+/gu, " ")
    .trim();
  const characters = Array.from(plain.slice(0, LABEL_CHARS * 2));
  return characters.length > LABEL_CHARS
    ? `${characters.slice(0, LABEL_CHARS - 1).join("")}…`
    : characters.join("");
}

function remember<Value>(map: Map<string, Value>, key: string, value: Value, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
}

function sortedJson(value: unknown, depth = 0): string {
  if (depth > 8) return "…";
  if (Array.isArray(value))
    return `[${value.map((item) => sortedJson(item, depth + 1)).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  const keys = Object.keys(value)
    .filter((key) => key !== "callId" && key !== "description")
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${sortedJson(own(value, key), depth + 1)}`).join(",")}}`;
}

const tail = (text: string): string =>
  text.length > OUTPUT_CHARS ? text.slice(-OUTPUT_CHARS) : text;

function outcomeOf(result: ToolResult, isError: boolean): CommandOutcome {
  let content: unknown = result.content;
  if (typeof content === "string" && content.startsWith("{")) {
    try {
      content = JSON.parse(content);
    } catch {
      // Plain text that only looks like JSON.
    }
  }
  const text = [
    ownText(content, "stdout"),
    ownText(content, "stderr"),
    ownText(content, "output"),
    ownText(content, "error"),
    typeof content === "string" ? content : undefined,
    own(result, "error"),
  ]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .map(tail)
    .join("\n");
  const code = own(content, "exitCode");
  const timedOut = own(content, "timedOut") === true;
  const exitCode = timedOut
    ? 124
    : typeof code === "number"
      ? code
      : result.ok === true && !isError
        ? 0
        : undefined;
  return { exitCode, ran: exitCode !== undefined && exitCode !== 126 && exitCode !== 127, text };
}

/**
 * The same for two failures that say the same. What differs between two runs of one failure is taken out: durations,
 * times of day, addresses, process ids and temporary paths. Counts and line numbers stay, because "3 failed" after
 * "5 failed", or an error further down the file, is progress.
 */
function failureSignature(text: string): string {
  const lines = tail(text)
    .replace(/\u001b\[[0-9;]*[A-Za-z]/gu, "")
    .split("\n")
    .map((line) => line.slice(0, 400).trim())
    .filter((line) => line.length > 0);
  const telling = lines.filter((line) => FAILURE_LINE.test(line));
  return (telling.length > 0 ? telling : lines)
    .slice(-FAILURE_LINES)
    .join("\n")
    .replace(
      /\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d)?(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?|\b\d\d:\d\d:\d\d(?:[.,]\d+)?\b/gu,
      "<time>",
    )
    .replace(
      /\b\d+(?:\.\d+)?\s?(?:ms|µs|us|ns|s|secs?|seconds?|m|mins?|minutes?)\b/gu,
      "<duration>",
    )
    .replace(
      /\b0x[0-9a-f]+\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{18,}\b|\b(?=[0-9a-f]*\d)[0-9a-f]{12,}\b/giu,
      "<id>",
    )
    .replace(/\bpid[ :=]+\d+/giu, "pid")
    .replace(/(?:\/private)?\/(?:tmp|var\/folders)\/[^\s:'")\]]+/gu, "<temporary>");
}

/** Resolves the run option. Throws before any model call when a value is outside its range. */
export function resolveReliabilityGuardOptions(
  value: unknown,
): Required<ReliabilityGuardOptions> | undefined {
  if (value === undefined || value === false) return undefined;
  if (value !== true && (value === null || typeof value !== "object" || Array.isArray(value))) {
    throw new TypeError("reliabilityGuard must be a boolean or an object.");
  }
  const maxFinishReminders = own(value, "maxFinishReminders") ?? 1;
  const repeatedFailureThreshold = own(value, "repeatedFailureThreshold") ?? 3;
  if (
    typeof maxFinishReminders !== "number" ||
    !Number.isInteger(maxFinishReminders) ||
    maxFinishReminders < 0 ||
    maxFinishReminders > RELIABILITY_MAX_FINISH_REMINDERS
  ) {
    throw new RangeError(
      `reliabilityGuard.maxFinishReminders must be an integer from 0 to ${RELIABILITY_MAX_FINISH_REMINDERS}.`,
    );
  }
  if (
    typeof repeatedFailureThreshold !== "number" ||
    !Number.isInteger(repeatedFailureThreshold) ||
    repeatedFailureThreshold < 3 ||
    repeatedFailureThreshold > 10
  ) {
    throw new RangeError(
      "reliabilityGuard.repeatedFailureThreshold must be an integer from 3 to 10.",
    );
  }
  const remindUnchecked = own(value, "remindUnchecked") ?? true;
  if (typeof remindUnchecked !== "boolean")
    throw new TypeError("reliabilityGuard.remindUnchecked must be a boolean.");
  return { maxFinishReminders, repeatedFailureThreshold, remindUnchecked };
}

/** The counts as a JSON object, for `RunOutput.metadata`. */
export function reliabilitySummaryToJson(summary: ReliabilitySummary): JsonObject {
  return { ...summary };
}

/** One run's guard. See the head of this file. */
export class ReliabilityGuard {
  readonly #options: Required<ReliabilityGuardOptions>;
  readonly #failing = new Map<string, FailingCall>();
  readonly #files = new Map<string, FileVersions>();
  /** Checks whose last run failed, by runner, with the command to name in the reminder. */
  readonly #failingChecks = new Map<string, string>();
  readonly #jobs = new Map<
    string,
    { readonly plan: ShellPlan; readonly command: string; readonly changes: number }
  >();
  #pending: ReliabilityNote<ReliabilitySteerReason> | undefined;
  #uncheckedFile: string | undefined;
  #everChecked = false;
  #callsAtReminder = -1;
  #toolCalls = 0;
  #failedToolCalls = 0;
  #changes = 0;
  #checksPassed = 0;
  #checksFailed = 0;
  #repeatedFailures = 0;
  #oscillations = 0;
  #notes = 0;
  #steers = 0;
  #reminders = 0;

  constructor(options: Required<ReliabilityGuardOptions>) {
    this.#options = options;
  }

  /** Records the finished calls of one turn, in the order the model made them. */
  observeTurn(items: readonly ReliabilityObservation[]): void {
    this.#pending = undefined;
    for (const { call, result, isError } of items) {
      this.#toolCalls += 1;
      if (isError) this.#failedToolCalls += 1;
      const command = SHELL_TOOLS.has(call.name) ? this.#commandText(call) : undefined;
      let failed = isError;
      if (command !== undefined) failed = this.#observeCommand(command, result, isError) || isError;
      else if (call.name === "shell_output") this.#observeJob(call, result, isError);
      else if (call.name === "python_session") {
        if (!isError && own(call.arguments, "op") === "exec") this.#markChecked();
      } else if (!isError) this.#observeChange(call);
      this.#observeFailure(call, command, result, failed);
    }
  }

  /**
   * The note for the next request, once. `failureAlreadyTold` says that another part of the runtime tells the model about
   * its repeated failures in the same request, so the note about them is dropped; one about a file is not.
   */
  takeSteer(failureAlreadyTold = false): ReliabilityNote<ReliabilitySteerReason> | undefined {
    const note = this.#pending;
    this.#pending = undefined;
    if (note === undefined || (failureAlreadyTold && note.reason === "repeated_failure"))
      return undefined;
    this.#steers += 1;
    return note;
  }

  /** Whether an answer given now would be sent back, and why. Changes nothing. */
  finishReason(input: {
    /** The tools of this turn. Without one that can run a command the model cannot follow the reminder. */
    readonly toolNames: readonly string[];
    /** Another gate of this run already asks for a check after a change, so only a failing check is left to this one. */
    readonly changesGatedElsewhere: boolean;
    /** Reminders other gates have sent in this run. They count against the ceiling of two. */
    readonly otherReminders: number;
  }): ReliabilityFinishReason | undefined {
    if (
      this.#changes === 0 ||
      !input.toolNames.some((name) => SHELL_TOOLS.has(name) || name === "python_session")
    )
      return undefined;
    if (
      this.#reminders >= this.#options.maxFinishReminders ||
      this.#reminders + input.otherReminders >= RELIABILITY_MAX_FINISH_REMINDERS
    )
      return undefined;
    // A model that did nothing after the last reminder has decided; asking again would not change its mind.
    if (this.#callsAtReminder === this.#toolCalls) return undefined;
    if (this.#failingChecks.size > 0) return "check_failing";
    return this.#uncheckedFile !== undefined &&
      this.#options.remindUnchecked &&
      !input.changesGatedElsewhere
      ? "change_unchecked"
      : undefined;
  }

  /** The reminder for `reason`, counted as sent. */
  sendFinishReminder(reason: ReliabilityFinishReason): string {
    this.#reminders += 1;
    this.#callsAtReminder = this.#toolCalls;
    if (reason === "check_failing") {
      const command = [...this.#failingChecks.values()].at(-1) ?? "";
      return (
        `[FINISH CHECK] The last run of \`${command}\` failed, and it has not passed since. ` +
        "Find the cause, fix it, and run it again before you finish. " +
        "If it failed before your change too, or you cannot fix it here, say so plainly in your answer and do not call the work done."
      );
    }
    return (
      `[FINISH CHECK] You changed \`${this.#uncheckedFile ?? ""}\` and have run nothing since that would show a mistake in it. ` +
      "Run the smallest command that would fail if the change were wrong, such as its tests, a build, or the program on an example. " +
      "If nothing can be run here, say in your answer that the change is not tested."
    );
  }

  summary(): ReliabilitySummary {
    return {
      protocol: "omega-reliability-summary/v1",
      finalState: this.#finalState(),
      toolCalls: this.#toolCalls,
      failedToolCalls: this.#failedToolCalls,
      fileChanges: this.#changes,
      checksPassed: this.#checksPassed,
      checksFailed: this.#checksFailed,
      repeatedFailures: this.#repeatedFailures,
      editOscillations: this.#oscillations,
      steers: this.#steers,
      finishReminders: this.#reminders,
    };
  }

  /** How many entries the guard holds now, for a test of its bounds. */
  trackedEntries(): number {
    let versions = 0;
    for (const file of this.#files.values()) versions += file.known.size;
    return (
      this.#failing.size + this.#files.size + versions + this.#failingChecks.size + this.#jobs.size
    );
  }

  #finalState(): ReliabilityFinalState {
    if (this.#changes === 0) return "no_changes";
    if (this.#failingChecks.size > 0) return "check_failing";
    if (this.#uncheckedFile !== undefined) return "unchecked";
    return this.#everChecked ? "checked" : "changed";
  }

  #commandText(call: ToolCall): string | undefined {
    const command = ownText(call.arguments, "command", "cmd", "script");
    const args = own(call.arguments, "args");
    if (command === undefined || !Array.isArray(args)) return command;
    return [
      command,
      ...args.map((arg) =>
        /^[\w./:=@%+,-]+$/u.test(String(arg))
          ? String(arg)
          : `'${String(arg).replaceAll("'", "")}'`,
      ),
    ].join(" ");
  }

  /** True when the line hid a failure behind an exit code of 0. */
  #observeCommand(command: string, result: ToolResult, isError: boolean): boolean {
    const plan = readShellCommand(command);
    const jobId =
      own(result.content, "background") === true ? ownText(result.content, "jobId") : undefined;
    if (jobId !== undefined) {
      // Only the read that sees the job end says how its check went.
      for (const step of plan.steps) if (step.kind === "change") this.#markChanged(step.paths);
      remember(this.#jobs, jobId, { plan, command, changes: this.#changes }, MAX_JOBS);
      return false;
    }
    return this.#settle(plan, command, outcomeOf(result, isError), true);
  }

  #observeJob(call: ToolCall, result: ToolResult, isError: boolean): void {
    const jobId = ownText(call.arguments, "jobId");
    const job = jobId === undefined ? undefined : this.#jobs.get(jobId);
    if (jobId === undefined || job === undefined || own(result.content, "state") !== "exited")
      return;
    this.#jobs.delete(jobId);
    // A job that began before the last change checked the files as they were before it.
    this.#settle(
      {
        ...job.plan,
        steps: job.plan.steps.map((step) => (step.kind === "change" ? { kind: "idle" } : step)),
      },
      job.command,
      outcomeOf(result, isError),
      job.changes === this.#changes,
    );
  }

  #settle(plan: ShellPlan, command: string, outcome: CommandOutcome, current: boolean): boolean {
    let hidden = false;
    for (const [index, step] of plan.steps.entries()) {
      if (step.kind === "change" && (outcome.ran || outcome.exitCode !== undefined))
        this.#markChanged(step.paths);
      if (index !== plan.lastCheck || !outcome.ran) continue;
      const failed = plan.masked
        ? FAILURE_SUMMARY.test(tail(outcome.text))
        : outcome.exitCode !== 0;
      const family = step.kind === "check" ? step.family : "";
      if (failed) {
        this.#checksFailed += 1;
        remember(this.#failingChecks, family, label(sameCommandText(command)), MAX_CHECKS);
        hidden = outcome.exitCode === 0;
        // The check ran: what is open now is its failure, not a missing check.
        if (current) this.#uncheckedFile = undefined;
      } else if (!plan.masked || outcome.exitCode === 0) {
        this.#checksPassed += 1;
        this.#failingChecks.delete(family);
        if (!plan.masked)
          for (const other of plan.steps)
            if (other.kind === "check") this.#failingChecks.delete(other.family);
        if (current) this.#markChecked();
      } else if (current) this.#uncheckedFile = undefined; // `pytest | grep FAIL` with exit code 1: it ran, and said nothing clear
    }
    if (
      plan.lastCheck < 0 &&
      current &&
      outcome.exitCode === 0 &&
      plan.steps.at(-1)?.kind !== "change" &&
      plan.steps.some((step) => step.kind === "program")
    )
      this.#markChecked();
    return hidden;
  }

  #markChecked(): void {
    this.#uncheckedFile = undefined;
    this.#everChecked = true;
    for (const file of this.#files.values())
      for (const version of file.known.values()) if (!version.undone) version.works = true;
  }

  #markChanged(paths: readonly string[]): void {
    this.#changes += 1;
    const checkable = paths.find((path) => CHECKABLE_FILE.test(path));
    if (checkable !== undefined)
      this.#uncheckedFile = checkable.endsWith(".diff-target")
        ? "the patched files"
        : label(checkable);
  }

  #observeChange(call: ToolCall): void {
    const { name, arguments: args } = call;
    if (!WRITE_TOOLS.has(name) && !EDIT_TOOLS.has(name) && !OTHER_CHANGE_TOOLS.has(name)) return;
    const path = ownText(args, "path", "file_path", "filePath", "file", "from");
    const listed = own(args, "files");
    const paths = [
      path,
      ownText(args, "to", "destination", "targetPath"),
      ...(Array.isArray(listed) ? listed.map((file) => ownText(file, "path")) : []),
    ].filter((found): found is string => found !== undefined);
    // A deleted file has nothing left to run.
    this.#markChanged(
      name === "file_delete" ? [] : paths.length > 0 ? paths : ["patch.diff-target"],
    );
    if (path === undefined) return;
    if (WRITE_TOOLS.has(name)) {
      const content = ownText(args, "content", "text");
      if (content !== undefined) this.#noteVersion(path, `written:${hash(content)}`);
    } else if (EDIT_TOOLS.has(name)) {
      const listedEdits = own(args, "edits");
      for (const edit of Array.isArray(listedEdits) ? listedEdits : [args]) {
        const before = ownText(edit, "oldString", "old_string", "oldText");
        const after = ownText(edit, "newString", "new_string", "newText");
        if (before !== undefined && after !== undefined && before !== after)
          this.#noteEdit(path, hash(before), hash(after));
      }
    } else for (const changed of paths) this.#files.delete(changed);
  }

  #fileVersions(path: string): FileVersions {
    const file = this.#files.get(path) ?? { known: new Map(), current: undefined, returns: 0 };
    remember(this.#files, path, file, MAX_FILES);
    return file;
  }

  /** A whole file written: A, then B, then A again is a return, unless A is known to work. */
  #noteVersion(path: string, version: string): void {
    const file = this.#fileVersions(path);
    const known = file.known.get(version);
    if (known !== undefined && !known.works && file.current !== version)
      this.#noteReturn(path, file);
    if (file.current !== version) for (const other of file.known.values()) other.undone = true;
    remember(file.known, version, { works: known?.works ?? false, undone: false }, MAX_VERSIONS);
    file.current = version;
  }

  /**
   * An edit from one text to another. Taking an edit back is ordinary work. Making the same edit again after it was taken
   * back is the return, unless a check passed while it was in place.
   */
  #noteEdit(path: string, before: string, after: string): void {
    const file = this.#fileVersions(path);
    const edit = `edit:${before}:${after}`;
    const known = file.known.get(edit);
    if (known?.undone === true && !known.works) this.#noteReturn(path, file);
    const inverse = file.known.get(`edit:${after}:${before}`);
    if (inverse !== undefined) inverse.undone = true;
    remember(file.known, edit, { works: known?.works ?? false, undone: false }, MAX_VERSIONS);
    file.current = undefined;
  }

  #noteReturn(path: string, file: FileVersions): void {
    file.returns += 1;
    this.#oscillations += 1;
    // The first, second, fourth, eighth return: said again only as the loop goes on.
    if ((file.returns & (file.returns - 1)) !== 0) return;
    this.#note(
      "edit_oscillation",
      `[RECOVERY] \`${label(path)}\` is back to a version you already tried and changed away from. Going back and forth between the same versions will not settle it. ` +
        "Before you edit it again, find out what made each version fail, and write a version that deals with both causes, or look for the cause in another file.",
    );
  }

  #observeFailure(
    call: ToolCall,
    command: string | undefined,
    result: ToolResult,
    failed: boolean,
  ): void {
    const path = EDIT_TOOLS.has(call.name)
      ? ownText(call.arguments, "path", "file_path", "filePath", "file")
      : undefined;
    // Failed edits of one file count together: each guess at the old text is another spelling of the same try.
    const key = hash(
      path !== undefined
        ? `edit\0${path}`
        : command !== undefined
          ? `shell\0${ownText(call.arguments, "cwd") ?? ""}\0${sameCommandText(command)}`
          : `${call.name}\0${sortedJson(call.arguments)}`,
    );
    if (!failed) {
      this.#failing.delete(key);
      return;
    }
    const outcome = outcomeOf(result, true);
    // The quoted text of a failed edit is the guess, not the failure.
    const said =
      path === undefined
        ? outcome.text
        : outcome.text.replace(/(["'`])(?:(?!\1)[^\\]|\\.)*\1/gu, "<text>");
    const signature = hash(failureSignature(said));
    const known = this.#failing.get(key);
    const same = known !== undefined && known.signature === signature;
    const entry: FailingCall = same
      ? { ...known, streak: known.streak + 1 }
      : {
          signature,
          streak: 1,
          changesAtStart: this.#changes,
          announceAt: this.#options.repeatedFailureThreshold,
        };
    if (same) this.#repeatedFailures += 1;
    if (entry.streak >= entry.announceAt) {
      const changed = this.#changes > entry.changesAtStart;
      entry.announceAt = entry.streak * 2;
      this.#note(
        "repeated_failure",
        repeatedFailureMessage(call.name, command ?? path, entry.streak, changed),
      );
    }
    remember(this.#failing, key, entry, MAX_CALLS);
  }

  /** Keeps one note for the next request. A repeated failure stands before a file, because it stops the run now. */
  #note(reason: ReliabilitySteerReason, message: string): void {
    if (
      this.#notes >= MAX_NOTES ||
      (this.#pending?.reason === "repeated_failure" && reason !== "repeated_failure")
    )
      return;
    this.#notes += 1;
    this.#pending = { reason, message };
  }
}

function repeatedFailureMessage(
  tool: string,
  target: string | undefined,
  times: number,
  changed: boolean,
): string {
  const what =
    target === undefined ? `this \`${label(tool)}\` call` : `\`${label(target)}\` (${label(tool)})`;
  return (
    `[RECOVERY] Stop repeating ${what}. It has now failed ${times} times in the same way` +
    (changed
      ? ", and the changes you made in between did not affect the failure. "
      : ", and nothing was changed in between. ") +
    "Do this instead: (1) read the first error in its last result, not only the final line; " +
    (changed
      ? "(2) check that your changes reach what fails: the right file, build output, process or environment; "
      : "(2) look at the file, input or setting that error names; ") +
    "(3) say what else could cause it, and test that with a different, smaller step. " +
    "If you are waiting for something to be ready, wait once and longer. If it cannot be done here, say so in your answer."
  );
}

/**
 * Phase V slice 1 — TIME-trigger scheduler core (pure + a deps-injected service).
 *
 * The pure functions (parse / dueTasks / afterFire / nextFireOf) have NO I/O and NO wall-clock — every `now` is
 * injected — so they unit-test deterministically. `SchedulerService` holds the tasks, persists through an injected
 * store, and FIRES due tasks through an injected `run(task)` callback on `tick()`. The live controller wires `run`
 * to the real turn machinery and `tick` to a `setInterval`, so a scheduled prompt becomes a real chat turn.
 *
 * Monitor + event-deferred triggers are deliberately out of slice 1; the trigger union leaves room for them.
 */

import { ownField } from "../own-fields.js";
import { randomUUID } from "node:crypto";
import { OMEGA_DURABLE_TASK_SCHEDULE_PROTOCOL, omegaDurableTaskScheduleDueState } from "@omega/core";
import { resolveChatHomeShortcut } from "./home-shortcuts.js";
import { detectCorrection } from "./learning-workflow.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";

/**
 * Return a one-line, terminal-safe refusal for a scheduled slash or shell line, or undefined for prompt text.
 * JSON chat skips a refused command silently because its stream has no notice record.
 */
export function scheduledLineRefusal(prompt: string): string | undefined {
  const line = prompt.trim();
  const kind = line.startsWith("/") ? "slash command" : line.startsWith("!") ? "shell line" : undefined;
  if (kind === undefined) return undefined;
  const command = sanitizeExternalTerminalText(line.split(/\s/u, 1)[0]!);
  return `Scheduled task skipped: a scheduled task runs prompt text only, so its ${kind} (${command}) did not run. Next: edit the task in .omega/scheduled-tasks.json to plain prompt text, or type the command yourself.`;
}

/** A condition a monitor trigger watches. (V.2a file existence · V.2b command success · V.2c URL reachable.) */
export type MonitorCheck =
  | { readonly kind: "file-exists"; readonly path: string }
  | {
    readonly kind: "command";
    readonly command: string;
    /**
     * The factors the operator confirmed when the monitor was created (`schedule-monitor-admission.ts`);
     * `[]` when none were needed. Absent on a monitor created before commands were checked — a tick
     * then stops it rather than run what nobody vetted.
     */
    readonly confirmed?: readonly string[];
  }
  | { readonly kind: "url"; readonly url: string };

/** A monitor evaluation that must END the monitor (the sandbox refused its command), not count as "not met". */
export interface MonitorStop {
  readonly stop: string;
}

export type ScheduleTrigger =
  | { readonly kind: "once"; readonly at: number } // epoch ms
  | { readonly kind: "every"; readonly intervalMs: number; readonly nextAt: number }
  // monitor: fire once when `check` first becomes true (edge: monitoring → fired). Evaluated on each tick.
  | { readonly kind: "monitor"; readonly check: MonitorCheck }
  // event: dormant (status "waiting") until a named event fires. Every task completion auto-emits `task:<id>`,
  // so an event task can chain off another task ("run B after A"). Fires once.
  | { readonly kind: "event"; readonly event: string };

export type ScheduledTaskStatus = "pending" | "recurring" | "monitoring" | "waiting" | "fired" | "cancelled";

export interface ScheduledWorkflowTarget {
  /** The saved workflow slash command, for example `/nightly`. */
  readonly command: string;
  /** The input passed to the saved workflow when it starts. */
  readonly args: string;
}

export interface ScheduledTask {
  readonly id: string;
  readonly prompt: string;
  /** Set when this task starts a validated saved workflow instead of a model prompt. */
  readonly workflow?: ScheduledWorkflowTarget;
  readonly trigger: ScheduleTrigger;
  readonly status: ScheduledTaskStatus;
  readonly createdAt: number;
  readonly lastFiredAt?: number;
  readonly fireCount: number; readonly takenBy?: readonly ScheduledRunOwner[]; // whose run of this task has not ended yet
  /** The `--user` whose chat created it: only that user's chats see it and run it. Absent: every chat of the folder. */
  readonly userId?: string;
  /** Where the model of the chat was that created it (words-of-chats.ts). */
  readonly ranAt?: string;
  /** The event that made a task due which had to wait for another chat (`stillDue`). */
  readonly cameWith?: string;
  /** Set when the last fire did not run, until one does. The schedule lists show it. */
  readonly notRun?: ScheduledTaskNotRun;
}

/** Why Omega's own prompt to continue a task tree did not run (`createScheduledContinuations`). */
export type ScheduledTaskNotRun = "other-tree" | "permissions";

const NOT_RUN_TEXT: ReadonlyMap<unknown, string> = new Map<ScheduledTaskNotRun, string>([
  ["other-tree", "the plan is not the one it was scheduled for"],
  ["permissions", "the permission settings changed after it was scheduled"]
]);

/** The reason in words. The schedule file can say anything here, so an unknown value has no words. */
export function scheduledTaskNotRunText(notRun: unknown): string | undefined {
  return NOT_RUN_TEXT.get(notRun);
}

/** Whether the schedule lists show a task: one that can still fire, or one whose last fire did not run. */
export function isListedScheduledTask(task: ScheduledTask): boolean {
  return task.status === "pending" || task.status === "recurring" || task.status === "monitoring" || task.status === "waiting"
    || (task.status === "fired" && scheduledTaskNotRunText(task.notRun) !== undefined);
}

export type ScheduleCommand =
  | { readonly kind: "create"; readonly prompt: string; readonly workflow?: ScheduledWorkflowTarget; readonly trigger: ScheduleTrigger }
  | { readonly kind: "list" }
  | { readonly kind: "cancel"; readonly id: string }
  | { readonly kind: "fireEvent"; readonly event: string }
  | { readonly kind: "error"; readonly message: string };

const USAGE =
  "usage: /schedule in <dur> <prompt|workflow /name [input]> | at <iso> <prompt|workflow /name [input]> | every <dur> <prompt|workflow /name [input]> | when-file <path> <prompt> | when <cmd…> then <prompt> | when-url <url> <prompt> | on-event <name> <prompt> | fire-event <name> | list | cancel <id>   (dur = 30s/5m/2h/1d)";

const SAVED_WORKFLOW_COMMAND = /^\/[a-z][a-z0-9-]{0,47}$/u;

interface SchedulePayload {
  readonly prompt: string;
  readonly workflow?: ScheduledWorkflowTarget;
}

/** `text`: the prompt as typed ({@link argvTail}). */
function parseSchedulePayload(text: string, requiredMessage: string): SchedulePayload | { readonly error: string } {
  const prompt = text.trim();
  if (prompt.length === 0) return { error: `${requiredMessage} ${USAGE}` };
  const parts = prompt.split(/\s+/u);
  if (parts[0]?.toLowerCase() !== "workflow") return { prompt };
  const command = parts[1];
  if (command === undefined || !SAVED_WORKFLOW_COMMAND.test(command)) {
    return { error: `workflow needs a saved workflow command such as /nightly. ${USAGE}` };
  }
  const args = parts.slice(2).join(" ");
  return { prompt, workflow: { command, args } };
}

/**
 * The slash line a fired scheduled workflow may run, or undefined. The schedule store is a file a
 * repository can ship and is loaded unchecked, so the target is re-checked every time it fires: a
 * saved-workflow command name, single-line text input, and a line that `runsSavedWorkflow` confirms
 * resolves to that saved workflow (never a built-in such as /approve or /permission-profile).
 */
export function scheduledWorkflowLine(
  workflow: unknown,
  runsSavedWorkflow: (line: string, command: string) => boolean
): { readonly line: string; readonly workflow: ScheduledWorkflowTarget } | undefined {
  if (typeof workflow !== "object" || workflow === null) return undefined;
  const command: unknown = (workflow as { readonly command?: unknown }).command;
  const args: unknown = (workflow as { readonly args?: unknown }).args;
  if (typeof command !== "string" || !SAVED_WORKFLOW_COMMAND.test(command)) return undefined;
  if (typeof args !== "string" || /[\r\n\u2028\u2029]/u.test(args)) return undefined;
  const line = args.length > 0 ? `${command} ${args}` : command;
  return runsSavedWorkflow(line, command) ? { line, workflow: { command, args } } : undefined;
}

function createScheduleCommand(trigger: ScheduleTrigger, payload: SchedulePayload | { readonly error: string }): ScheduleCommand {
  return "error" in payload
    ? { kind: "error", message: payload.error }
    : { kind: "create", prompt: payload.prompt, ...(payload.workflow !== undefined ? { workflow: payload.workflow } : {}), trigger };
}

/** The last time (epoch ms) a `Date` can hold; formatting a later one throws. */
const LAST_DATE_MS = 8.64e15;

function isDateMs(value: unknown): value is number {
  return typeof value === "number" && Math.abs(value) <= LAST_DATE_MS;
}

/**
 * Whether an entry of a stored schedule can be listed and fired. The file is plain JSON that a person, an older release or
 * another tool may have written, and one time that is no date would end the chat that reads it.
 */
export function isUsableScheduledTask(value: unknown): value is ScheduledTask {
  if (typeof value !== "object" || value === null) return false;
  const task = value as { readonly id?: unknown; readonly prompt?: unknown; readonly trigger?: unknown };
  if (typeof task.id !== "string" || typeof task.prompt !== "string") return false;
  if (typeof task.trigger !== "object" || task.trigger === null) return false;
  const trigger = task.trigger as Readonly<Record<string, unknown>>;
  switch (trigger.kind) {
    case "once": return isDateMs(trigger.at);
    case "every": return isDateMs(trigger.nextAt) && isDateMs(trigger.intervalMs) && trigger.intervalMs > 0;
    case "event": return typeof trigger.event === "string";
    case "monitor": return isUsableCheck(trigger.check);
    default: return false;
  }
}

function isUsableCheck(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const kind = ownField(value, "kind");
  return typeof (kind === "file-exists" ? ownField(value, "path") : kind === "command" ? ownField(value, "command") : kind === "url" ? ownField(value, "url") : undefined) === "string";
}

/** Parse a duration like `30s` `5m` `2h` `1d` → milliseconds, or undefined if malformed. */
export function parseDurationMs(text: string): number | undefined {
  const m = /^(\d+)(s|m|h|d)$/.exec(text.trim());
  if (m === null) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
  return n * unit;
}

/** Parse the tokens after `/schedule`. `now` is injected so `in <dur>` is deterministic; prompts come from `rawArgs` as typed. */
export function parseScheduleCommand(argv: readonly string[], now: number, rawArgs?: string): ScheduleCommand {
  const sub = argv[0]?.toLowerCase();
  if (sub === undefined) return { kind: "error", message: USAGE };
  if (sub === "list" || sub === "ls") return { kind: "list" };
  if (sub === "cancel" || sub === "rm" || sub === "delete") {
    const id = argv[1]?.trim();
    if (id === undefined || id.length === 0) return { kind: "error", message: "cancel needs a task id. /schedule list to see ids." };
    return { kind: "cancel", id };
  }
  if (sub === "in" || sub === "every") {
    const dur = parseDurationMs(argv[1] ?? "");
    if (dur === undefined || !isDateMs(now + dur)) return { kind: "error", message: `bad duration "${argv[1] ?? ""}". ${USAGE}` };
    const payload = parseSchedulePayload(argvTail(argv, 2, rawArgs), "a prompt is required.");
    const trigger: ScheduleTrigger =
      sub === "in" ? { kind: "once", at: now + dur } : { kind: "every", intervalMs: dur, nextAt: now + dur };
    return createScheduleCommand(trigger, payload);
  }
  if (sub === "fire-event" || sub === "fire" || sub === "emit") {
    const event = argv[1]?.trim();
    if (event === undefined || event.length === 0) return { kind: "error", message: `fire-event needs an event name. ${USAGE}` };
    return { kind: "fireEvent", event };
  }
  if (sub === "on-event" || sub === "on" || sub === "when-event") {
    const event = argv[1]?.trim();
    if (event === undefined || event.length === 0) return { kind: "error", message: `on-event needs an event name. ${USAGE}` };
    const payload = parseSchedulePayload(argvTail(argv, 2, rawArgs), "a prompt is required.");
    return createScheduleCommand({ kind: "event", event }, payload);
  }
  if (sub === "when-file" || sub === "whenfile") {
    const filePath = argv[1]?.trim();
    if (filePath === undefined || filePath.length === 0) return { kind: "error", message: `when-file needs a path. ${USAGE}` };
    const payload = parseSchedulePayload(argvTail(argv, 2, rawArgs), "a prompt is required.");
    return createScheduleCommand({ kind: "monitor", check: { kind: "file-exists", path: filePath } }, payload);
  }
  if (sub === "when-url" || sub === "whenurl") {
    const url = argv[1]?.trim();
    if (url === undefined || !/^https?:\/\//i.test(url)) return { kind: "error", message: `when-url needs an http(s) URL. ${USAGE}` };
    const payload = parseSchedulePayload(argvTail(argv, 2, rawArgs), "a prompt is required.");
    return createScheduleCommand({ kind: "monitor", check: { kind: "url", url } }, payload);
  }
  if (sub === "when" || sub === "when-cmd") {
    // `/schedule when <command…> then <prompt…>` — fire the prompt once the command first exits 0.
    const rest = argv.slice(1);
    const thenIdx = rest.findIndex((a) => a.toLowerCase() === "then");
    if (thenIdx === -1) return { kind: "error", message: `when needs "then": /schedule when <command…> then <prompt…>. ${USAGE}` };
    const command = rawArgs === undefined ? rest.slice(0, thenIdx).join(" ").trim() : textBeforeThen(argvTail(argv, 1, rawArgs));
    const payload = parseSchedulePayload(argvTail(argv, thenIdx + 2, rawArgs), "a prompt is required after \"then\".");
    if (command.length === 0) return { kind: "error", message: `a command is required before "then". ${USAGE}` };
    return createScheduleCommand({ kind: "monitor", check: { kind: "command", command } }, payload);
  }
  if (sub === "at") {
    const whenRaw = argv[1] ?? "";
    const at = Date.parse(whenRaw);
    if (Number.isNaN(at)) return { kind: "error", message: `could not read a time from "${whenRaw}". Use ISO, e.g. 2026-06-26T10:00. ${USAGE}` };
    const payload = parseSchedulePayload(argvTail(argv, 2, rawArgs), "a prompt is required.");
    if (at <= now) return { kind: "error", message: "that time is in the past." };
    return createScheduleCommand({ kind: "once", at }, payload);
  }
  return { kind: "error", message: `unknown /schedule subcommand "${sub}". ${USAGE}` };
}

/** When the task next fires (epoch ms), or undefined if it has no scheduled time (monitor/fired/cancelled). */
export function nextFireOf(task: ScheduledTask): number | undefined {
  if (task.status === "fired" || task.status === "cancelled") return undefined;
  if (task.trigger.kind === "once") return task.trigger.at;
  if (task.trigger.kind === "every") return task.trigger.nextAt;
  return undefined; // monitor — fires on a condition, not a clock
}

/**
 * A recurring task's due-ness, decided by the ONE repo-wide cadence engine (the durable-task one): an `every`
 * task is an interval schedule whose last run is `nextAt - intervalMs`. A differential test pins it to the
 * plain `nextAt <= now` rule over 1,000 random cadences.
 */
function everyTaskDue(trigger: { readonly intervalMs: number; readonly nextAt: number }, now: number): boolean {
  if (!Number.isFinite(trigger.nextAt) || !Number.isFinite(now) || !(trigger.intervalMs > 0)) return false;
  if (!isDateMs(trigger.nextAt) || !isDateMs(now) || !isDateMs(trigger.nextAt - trigger.intervalMs)) return trigger.nextAt <= now; // beyond Date range
  return omegaDurableTaskScheduleDueState(
    {
      protocol: OMEGA_DURABLE_TASK_SCHEDULE_PROTOCOL,
      scheduleId: "chat",
      taskId: "chat",
      cadence: "interval",
      intervalMs: trigger.intervalMs,
      lastRunAt: new Date(trigger.nextAt - trigger.intervalMs).toISOString(),
      expectedStepIds: []
    },
    new Date(now).toISOString()
  ).due;
}

/** Tasks due to fire at or before `now` (active triggers only). */
export function dueTasks(tasks: readonly ScheduledTask[], now: number): readonly ScheduledTask[] {
  return tasks.filter((task) => {
    const next = nextFireOf(task);
    if (next === undefined) return false;
    return task.trigger.kind === "every" ? everyTaskDue(task.trigger, now) : next <= now;
  });
}

/**
 * The task state AFTER it fires at `now`: a `once` task becomes `fired`; an `every` task re-arms. `ran` is false for a fire
 * that was refused: only one that ran takes back why an earlier one did not.
 */
export function afterFire(task: ScheduledTask, now: number, ran = true): ScheduledTask {
  const { notRun, ...rest } = task;
  const base = { ...rest, ...(ran || notRun === undefined ? {} : { notRun }), lastFiredAt: now, fireCount: task.fireCount + 1 };
  if (task.trigger.kind === "every") {
    return { ...base, status: "recurring", trigger: { ...task.trigger, nextAt: Math.min(now + task.trigger.intervalMs, LAST_DATE_MS) } };
  }
  // once + monitor are one-shot → fired (a monitor fires when its condition is first met).
  return { ...base, status: "fired" };
}

/** A persistence port — an in-memory impl for tests, a file-backed impl in the live controller. */
export interface ScheduledTaskStore {
  load(): readonly ScheduledTask[];
  save(tasks: readonly ScheduledTask[]): void;
  /** Read, change and save in one step no other process can get between. Throws, in plain words, when it cannot be saved. */
  mutate(change: (tasks: readonly ScheduledTask[]) => readonly ScheduledTask[]): readonly ScheduledTask[];
  /** `mutate`, but what cannot be saved holds for this process. For what a person asks for: a new task, a cancelled one. */
  keep(change: (tasks: readonly ScheduledTask[]) => readonly ScheduledTask[]): readonly ScheduledTask[];
  /** Whether this process alone knows the task, because it could not be saved yet. */
  onlyHere?(id: string): boolean;
  /** The `--user` of the chat, which owns the tasks made in it. */
  readonly userId?: string;
  /** False when the last read found the file: a task it had before and does not have now was taken out by somebody. */
  isGone?(): boolean;
  /** How many entries the last read left out, because they are no usable tasks. They stay in the file. */
  skipped?: number;
}

/** What `admit` says of a due task: it may run, it may not, or it may not for a reason that the schedule lists show. */
export type ScheduleAdmission = boolean | ScheduledTaskNotRun;

export class InMemoryScheduledTaskStore implements ScheduledTaskStore {
  private tasks: readonly ScheduledTask[];
  constructor(initial: readonly ScheduledTask[] = []) {
    this.tasks = initial;
  }
  load(): readonly ScheduledTask[] {
    return this.tasks;
  }
  save(tasks: readonly ScheduledTask[]): void {
    this.tasks = tasks;
  }
  mutate(change: (tasks: readonly ScheduledTask[]) => readonly ScheduledTask[]): readonly ScheduledTask[] {
    return (this.tasks = change(this.tasks));
  }
  keep(change: (tasks: readonly ScheduledTask[]) => readonly ScheduledTask[]): readonly ScheduledTask[] {
    return this.mutate(change);
  }
}

/**
 * W2-08 seam — one shot of the drain cycle, straight against a store (no long-lived service).
 * Used by the schedule daemon (`omega personal`) and by line-mode chat's per-input tick, so a
 * schedule created in any surface fires in whichever process looks at the store next.
 *
 * Semantics: fresh-load the store, take every clock-due task (once/every) with the tasks that wait
 * for its `task:<id>` event (`ScheduledRuns.take`: saved first, so a task that cannot be saved is not
 * fired), then fire the due ones and after them the waiting ones. An admission refusal advances the
 * schedule without running the task or firing its completion event. A thrown `fire` leaves its task due
 * for retry and does not block other due tasks. Monitor tasks are deliberately
 * out of scope here (they need an evaluator; the live TUI's SchedulerService owns them).
 */
/**
 * The chat command's quit words (`CHAT_COMMAND_QUIT_COMMANDS` in chat-command/commands.ts), held here so this module,
 * which the schedule daemon puts on the `omega --help` path, imports nothing from the chat command
 * (scheduler-import-graph.test.ts checks both).
 */
const SCHEDULED_QUIT_WORDS: ReadonlySet<string> = new Set(["/exit", "/quit", ":q", "exit", "quit"]);

/** Answers a card or confirm reads (approve, deny, once, session, always), refused as a scheduled prompt in any case. */
const SCHEDULED_CONFIRM_TOKENS: ReadonlySet<string> = new Set(["y", "yes", "n", "no", "o", "once", "always", "a", "s", "d", "deny", "session"]);

/**
 * Why a fired scheduled prompt is not delivered, or undefined when it may run as a turn. A scheduled prompt is plain
 * prompt text in every trust state: a line a chat surface would read as anything else is not run, and the caller
 * says so. That covers a slash command (an approval, a decision, a setting), a `!` shell line, a quit word, a home
 * shortcut key, a correction lead-in that would be saved as a convention, a confirm answer, an empty line, and text
 * that spans or continues lines or opens a fence (``` or ~~~).
 */
export function scheduledPromptRefusal(prompt: string): string | undefined {
  const line = prompt.trim();
  if (line.length === 0) return "it is empty, and an empty line steps a running wizard";
  if (/[\r\n]/u.test(prompt) || line.endsWith("\\") || line.includes("```") || line.includes("~~~")) return "a scheduled prompt is one line of plain text";
  if (SCHEDULED_CONFIRM_TOKENS.has(line.toLowerCase())) return "it is a confirm answer, and a scheduled prompt answers no card or confirm";
  if (line.startsWith("/")) return "it starts with /, and a scheduled prompt does not run slash commands";
  if (line.startsWith("!")) return "it starts with !, and a scheduled prompt does not run shell lines";
  if (SCHEDULED_QUIT_WORDS.has(line.toLowerCase())) return "it is a quit command";
  if (resolveChatHomeShortcut(line) !== undefined) return "it is a home shortcut key";
  if (detectCorrection(line) !== undefined) return "it reads as a correction to save, and a scheduled prompt does not save one";
  return undefined;
}

export async function drainDueScheduledTaskStore(options: {
  readonly store: ScheduledTaskStore;
  readonly now: number;
  /** Allow a due task to run. A refusal advances its schedule but does not emit a completion event. */
  readonly admit?: (task: ScheduledTask) => ScheduleAdmission;
  /** A task that is not for this chat: it stays due for another one, and `waits` can say so. */
  readonly waits?: (task: ScheduledTask) => boolean;
  /** Run a taken task. "queued" says that the caller runs it later and settles it (`ScheduledRuns.settle`) then. */
  readonly fire: (task: ScheduledTask) => void | "queued" | Promise<void | "queued">;
  /** What this window or daemon has taken; pass the same one on every drain. */
  readonly runs?: ScheduledRuns;
}): Promise<readonly ScheduledTask[]> {
  const { store, now, runs = new ScheduledRuns() } = options;
  runs.retryPutBacks();
  const fired: ScheduledTask[] = [];
  const failed = new Set<string>();
  const fire = async (task: ScheduledTask): Promise<void> => {
    try {
      if (task.trigger.kind === "event" && failed.has(task.trigger.event)) throw new Error("the task before it did not run");
      if (await options.fire(task) !== "queued") runs.settle(store, now, (other) => other.id !== task.id);
      fired.push(task);
    } catch {
      failed.add(`task:${task.id}`);
      runs.putBack(store, task); // stays due, retried on the next drain; never blocks siblings
    }
  };
  const chained: ScheduledTask[] = [];
  for (const due of dueTasks(store.load(), now)) {
    if (options.waits?.(due) === true) continue;
    const [task, ...waiting] = runs.take(store, due, now, options.admit, undefined, options.waits)?.taken ?? [];
    if (task === undefined) continue;
    await fire(task);
    chained.push(...waiting);
  }
  for (const task of chained) await fire(task);
  return fired;
}

export interface SchedulerServiceDeps {
  /** Wall-clock injection (epoch ms). */
  readonly now: () => number;
  /** Allow a due task to run. A refusal advances its schedule but does not emit a completion event. */
  readonly admit?: (task: ScheduledTask) => ScheduleAdmission;
  /** A task that is not for this chat: it stays due for another one, and `waits` can say so. */
  readonly waits?: (task: ScheduledTask) => boolean;
  /** Where the chat's model is now; each new task remembers it. */
  readonly place?: () => string;
  /** Fire a due task — wired to the real turn machinery in the live controller. */
  readonly run: (task: ScheduledTask) => void;
  /**
   * Evaluate a monitor condition (e.g. file existence). Omit to disable monitor triggers. `{ stop }`
   * ends the monitor (cancelled) and is reported through `onMonitorStopped`; a throw is "not met".
   */
  readonly evaluateMonitor?: (check: MonitorCheck) => Promise<boolean | MonitorStop>;
  /** Due tasks are not run because the store cannot be saved: say so, with the reason (once, see `ScheduledRuns`). */
  readonly onPersistenceFailure?: (reason: string) => void;
  /** A monitor was stopped by its evaluator (e.g. the sandbox refused its command) — say so visibly. */
  readonly onMonitorStopped?: (task: ScheduledTask, reason: string) => void;
  /** Persistence (defaults to in-memory). */
  readonly store?: ScheduledTaskStore;
  /** The scheduler of the same window whose place this one takes, with another store: its runs go on here. */
  readonly previous?: SchedulerService;
  /** Id generator (defaults to `sch_` plus a UUID, so two sessions scheduling in one millisecond never share an id). */
  readonly idGen?: () => string;
}

/** Holds scheduled tasks, fires the due ones on tick(), persists every mutation. */
export class SchedulerService {
  private readonly store: ScheduledTaskStore;
  private readonly idGen: () => string;
  private tasks: ScheduledTask[];
  private monitorTickInFlight = false;
  private readonly runs: ScheduledRuns;
  /** Tasks whose event or condition came while the store could not be saved. */
  private readonly owed: Map<string, ScheduledTask>;
  /** The tasks that the store has had. One that is not there any more, although the file is, was erased. */
  private readonly stored = new Set<string>();
  /** Another scheduler has taken the place of this one. */
  private replaced = false;

  constructor(private readonly deps: SchedulerServiceDeps) {
    this.store = deps.store ?? new InMemoryScheduledTaskStore();
    this.idGen = deps.idGen ?? (() => `sch_${randomUUID()}`);
    this.tasks = [...this.store.load()];
    for (const { id } of this.tasks) this.stored.add(id);
    this.runs = deps.previous?.runs ?? new ScheduledRuns(deps.onPersistenceFailure);
    this.owed = deps.previous?.owed ?? new Map();
    if (deps.previous !== undefined) deps.previous.replaced = true;
  }

  list(): readonly ScheduledTask[] {
    return [...this.tasks];
  }

  add(spec: { readonly prompt: string; readonly workflow?: ScheduledWorkflowTarget; readonly trigger: ScheduleTrigger }): ScheduledTask {
    const status: ScheduledTaskStatus =
      spec.trigger.kind === "every" ? "recurring"
        : spec.trigger.kind === "monitor" ? "monitoring"
        : spec.trigger.kind === "event" ? "waiting"
        : "pending";
    const userId = ownField(this.store, "userId"), ranAt = this.deps.place?.();
    const task: ScheduledTask = {
      id: this.idGen(),
      prompt: spec.prompt,
      ...(spec.workflow !== undefined ? { workflow: spec.workflow } : {}),
      trigger: spec.trigger,
      status,
      createdAt: this.deps.now(),
      fireCount: 0,
      ...(userId !== undefined ? { userId } : {}),
      ...(ranAt !== undefined ? { ranAt } : {})
    };
    this.change("not scheduled", (tasks) => [...tasks, task]);
    this.tasks = [...this.tasks, task];
    return task;
  }

  cancel(id: string): boolean {
    const target = this.tasks.find((t) => t.id === id && t.status !== "cancelled");
    if (target === undefined) return false;
    this.change("not cancelled", (tasks) => tasks.map((t) => (t.id === id ? { ...t, status: "cancelled" as const } : t)));
    return true;
  }

  /** Say on a task that its last fire did not run, and why. */
  markNotRun(id: string, notRun: ScheduledTaskNotRun): void {
    const mark = (tasks: readonly ScheduledTask[]) => tasks.map((task) => (task.id === id ? { ...task, notRun } : task));
    this.tasks = [...mark(this.tasks)];
    try { this.change("not marked", mark); } catch { /* the chat has said it all the same */ }
  }

  /** Fire every task due at `now` (+ any downstream event-chained tasks), advance/expire, persist. */
  tick(): readonly ScheduledTask[] {
    this.runs.retryPutBacks();
    return this.fireWithChaining([...dueTasks(this.tasks, this.deps.now()), ...this.owed.values()].filter((task) => this.deps.waits?.(task) !== true));
  }

  /**
   * Fire all tasks WAITING on event `name` (+ downstream chains), advance/expire, persist. Returns every task
   * fired (transitively). Idempotent w.r.t. already-fired tasks (they don't re-fire).
   */
  fireEvent(name: string): readonly ScheduledTask[] {
    const waiting = this.tasks.filter(
      (t) => t.trigger.kind === "event" && t.status === "waiting" && t.trigger.event === name
    );
    return this.fireWithChaining(waiting);
  }

  /**
   * Take each task with those that wait for its completion event `task:<id>`, then run the taken ones: first the
   * given tasks, after them the waiting ones. What cannot be saved as taken is not run and stays due.
   */
  private fireWithChaining(toFire: readonly ScheduledTask[]): readonly ScheduledTask[] {
    const now = this.deps.now();
    const ran: ScheduledTask[] = [];
    const chained: ScheduledTask[] = [];
    const failed = new Set<string>();
    const run = (task: ScheduledTask): void => {
      try {
        if (task.trigger.kind === "event" && failed.has(task.trigger.event)) throw new Error("the task before it did not run");
        this.deps.run(task);
        ran.push(task);
      } catch {
        failed.add(`task:${task.id}`);
        this.runs.putBack(this.store, task); // due (or waiting) as before, so a later tick tries again
        this.tasks = this.tasks.map((other) => (sameTask(other, task) ? task : waitsBehind(other, task) ? again(other, task) : other));
      }
    };
    for (const due of toFire) {
      const result = this.runs.take(this.store, due, now, this.deps.admit, (saved) => this.withOwn(saved), this.deps.waits);
      if (result === undefined) {
        if (nextFireOf(due) === undefined) this.owed.set(due.id, due); // nothing else says again that it is due
        continue;
      }
      this.owed.delete(due.id);
      this.adoptAll(result.tasks);
      const [task, ...waiting] = result.taken;
      if (task === undefined) continue;
      run(task);
      chained.push(...waiting);
    }
    for (const task of chained) run(task);
    return ran;
  }

  /** The runs this window took have ended, except those `running` still names. */
  settle(running: (task: ScheduledTask) => boolean): void {
    this.runs.settle(this.store, this.deps.now(), running);
  }

  /** The tasks whose window was killed before their run ended, each named once. One that still asks is due again here. */
  cutOff(isGone: (owner: ScheduledRunOwner) => boolean): readonly ScheduledTask[] {
    const lost = this.runs.cutOff(this.store, this.deps.now(), isGone);
    this.adopt(lost);
    this.tasks = [...withMissing(this.tasks, lost.filter(asksAgain))];
    return lost;
  }

  /** The approval card of the tasks `running` names opened, or was answered (`ScheduledRuns.setAsking`). */
  setAsking(running: (task: ScheduledTask) => boolean, asking: boolean): string | undefined {
    return this.runs.setAsking(this.store, running, asking);
  }

  /**
   * Evaluate every active monitor task; fire (once) the ones whose condition is now met, mark them fired, persist.
   * Async + separate from the sync time-trigger `tick()` so monitor I/O never blocks/changes the clock path.
   */
  async tickMonitors(): Promise<readonly ScheduledTask[]> {
    const evaluate = this.deps.evaluateMonitor;
    if (evaluate === undefined) return [];
    // Re-entrancy guard: a slow probe (e.g. a command monitor running a build) must not pile up across ticks.
    if (this.monitorTickInFlight) return [];
    const monitors = this.tasks.filter((t) => t.trigger.kind === "monitor" && t.status === "monitoring" && this.deps.waits?.(t) !== true);
    if (monitors.length === 0) return [];
    this.monitorTickInFlight = true;
    try {
      const met: ScheduledTask[] = [];
      const stopped: Array<readonly [ScheduledTask, string]> = [];
      for (const task of monitors) {
        try {
          const verdict = await evaluate((task.trigger as Extract<ScheduleTrigger, { kind: "monitor" }>).check);
          if (typeof verdict === "object") stopped.push([task, verdict.stop]);
          else if (verdict) met.push(task);
        } catch {
          // a failing probe is "not met", not a crash
        }
        if (this.replaced) return []; // the scheduler in its place checks these tasks itself
      }
      if (stopped.length > 0) {
        // A refused monitor is over: cancel it (persisted) and say why, instead of retrying it forever.
        const ids = new Set(stopped.map(([task]) => task.id));
        const stop = (tasks: readonly ScheduledTask[]) => tasks.map((t) => (ids.has(t.id) && t.status === "monitoring" ? { ...t, status: "cancelled" as const } : t));
        this.tasks = stop(this.tasks);
        try { this.change("not stopped", stop); } catch { /* it is over in this window all the same */ }
        for (const [task, reason] of stopped) {
          try { this.deps.onMonitorStopped?.(task, reason); } catch { /* a reporting failure must not break the tick */ }
        }
      }
      return this.fireWithChaining(met);
    } finally {
      this.monitorTickInFlight = false;
    }
  }

  /** Change the tasks as they are saved now: another window may have run, added or cancelled some since. */
  private change(failure: string, apply: (tasks: readonly ScheduledTask[]) => readonly ScheduledTask[]): void {
    try {
      this.adoptAll(this.store.keep((saved) => apply(this.withOwn(saved))));
    } catch (error) {
      throw new Error(`${failure}: ${(error as Error).message}.`);
    }
  }

  /** The saved tasks, and those of this window that the store never had, or lost with its whole file. */
  private withOwn(saved: readonly ScheduledTask[]): readonly ScheduledTask[] {
    return withMissing(saved, this.store.isGone?.() === false ? this.tasks.filter(({ id }) => !this.stored.has(id)) : this.tasks);
  }

  /** The same for all that is saved now: a task that was erased is not one of this window any more. */
  private adoptAll(saved: readonly ScheduledTask[]): void {
    const own = this.withOwn(saved);
    this.tasks = this.tasks.filter((task) => own.some((other) => other.id === task.id));
    for (const { id } of saved) this.stored.add(id);
    this.adopt(saved);
  }

  /** This window keeps to the tasks it knows, as they are saved now. */
  private adopt(saved: readonly ScheduledTask[]): void {
    // By id, and all tasks of an id together: a file edited by hand can have an id twice.
    const known = new Set(saved.map((task) => task.id));
    const seen = new Set<string>();
    this.tasks = this.tasks.flatMap((task) => {
      if (!known.has(task.id)) return [task];
      if (seen.has(task.id)) return [];
      seen.add(task.id);
      return saved.filter((other) => other.id === task.id);
    });
  }

  /** Neither `tick` nor `settle` has anything to ask the disk for now. */
  isIdle(now: number): boolean {
    return this.owed.size === 0 && this.runs.isSettled() && dueTasks(this.tasks, now).length === 0;
  }

  /** Is there a task that is not over? */
  hasTasks(): boolean {
    return this.tasks.some((task) => task.status !== "fired" && task.status !== "cancelled");
  }

  /** Did another process have a run when the file was last read? Only its end tells that the run was cut off. */
  othersRun(): boolean {
    return this.runs.othersRun;
  }
}

/** A process that took a run: its pid, and a time at which it was already running (a pid is used again later). */
export interface ScheduledRunOwner {
  readonly pid: number;
  readonly startedAt: string;
  /** Its first approval card is open and nothing has been done yet. */
  readonly asking?: true;
}

const THIS_PROCESS: ScheduledRunOwner = { pid: process.pid, startedAt: new Date().toISOString() };
const isThisProcess = (owner: ScheduledRunOwner): boolean => owner.pid === THIS_PROCESS.pid && owner.startedAt === THIS_PROCESS.startedAt;
/** The store file is loaded unchecked, so its marks are read as data. */
const ownersOf = (task: ScheduledTask): readonly ScheduledRunOwner[] =>
  Array.isArray(task.takenBy) ? task.takenBy.filter((owner) => typeof owner?.pid === "number" && typeof owner.startedAt === "string") : [];
/** The task with these owners; no mark at all once every run has ended. */
const ownedBy = (task: ScheduledTask, owners: readonly ScheduledRunOwner[]): ScheduledTask => {
  const { takenBy: _ended, ...rest } = task;
  return owners.length > 0 ? { ...rest, takenBy: owners.slice(-8) } : rest;
};
const withMissing = (saved: readonly ScheduledTask[], known: readonly ScheduledTask[]): readonly ScheduledTask[] =>
  [...saved, ...known.filter((task) => !saved.some((other) => other.id === task.id))];
/** The same task at another time. A file edited by hand can have an id twice. */
const sameTask = (one: ScheduledTask, other: ScheduledTask): boolean => one.id === other.id && one.createdAt === other.createdAt && one.prompt === other.prompt;
const taskKey = (task: ScheduledTask): string => `${task.createdAt} ${task.id.length} ${task.id} ${task.prompt}`;

/** A lost task that `cutOff` made due again, or that waits again for such a task. */
export const asksAgain = (task: ScheduledTask): boolean => task.status === "pending" || task.status === "waiting";

/** Why a run does not go on when another window has made its task due again. */
export const TAKEN_OVER = "another Omega window has taken it over";

/** After a save that failed, the store is left alone for this long. */
const SAVE_RETRY_MS = 30_000;

/**
 * What one chat window (or daemon) has taken to run. A run starts only after `take` has saved, under the store's lock,
 * that the task is taken, so windows and processes never run the same due time twice and a store that cannot be written
 * starts nothing.
 */
export class ScheduledRuns {
  private failedAt: number | undefined;
  private problem = "";
  private told = false;
  /** The latest due time run here, by task: a store file put back from a copy does not run it again. */
  private readonly ran = new Map<string, number>();
  /** Taken tasks that did not run and could not be put back yet, with the store that each was taken from. */
  private readonly toPutBack = new Map<string, { readonly task: ScheduledTask; readonly store: ScheduledTaskStore }>();
  /** Whether another process had a run when `cutOff` last read the store. */
  othersRun = false;
  /** The stores this took runs from: when the folder's trust changes, a later settle is given another one. */
  private readonly takenIn = new Set<ScheduledTaskStore>();

  /** `onPersistenceFailure` gets the reason once, and again only after a take has worked in between. */
  constructor(private readonly onPersistenceFailure?: (reason: string, due: ScheduledTask) => void) {}

  /**
   * Take `due` and, transitively, the tasks waiting for its `task:<id>` event. Returns the tasks to run now, in order
   * (none when another window was faster, or `admit` refused), or undefined when it could not be saved. One that `waits`
   * for another chat is due from then on: nobody says its event a second time.
   */
  take(store: ScheduledTaskStore, due: ScheduledTask, now: number, admit?: (task: ScheduledTask) => ScheduleAdmission, withOwn: (saved: readonly ScheduledTask[]) => readonly ScheduledTask[] = (saved) => saved, waits?: (task: ScheduledTask) => boolean):
    { readonly tasks: readonly ScheduledTask[]; readonly taken: readonly ScheduledTask[] } | undefined {
    const onlyHere = store.onlyHere?.(due.id) === true;
    let taken: ScheduledTask[] = [];
    const tasks = this.save(store, now, (saved) => {
      taken = [];
      const all = onlyHere ? saved : withOwn(saved);
      const first = all.find((task) => task.id === due.id && (task.status === "waiting" || task.status === "monitoring" || dueTasks([task], now).length > 0));
      if (first === undefined) return saved;
      const after = new Map<ScheduledTask, ScheduledTask>();
      const queue = [first];
      for (const task of queue) {
        if (waits?.(task) === true) {
          after.set(task, stillDue(task, now));
          continue;
        }
        const admitted = (nextFireOf(task) ?? Infinity) <= (this.ran.get(taskKey(task)) ?? -Infinity) ? false : admit?.(task) ?? true;
        const next = afterFire(task, now, admitted === true);
        after.set(task, typeof admitted === "string" ? { ...next, notRun: admitted } : next);
        if (admitted !== true) continue;
        after.set(task, ownedBy(next, [...ownersOf(task).filter((owner) => !isThisProcess(owner)), THIS_PROCESS]));
        taken.push(task);
        queue.push(...all.filter((other) => other.trigger.kind === "event" && other.status === "waiting" && other.trigger.event === `task:${task.id}` && !queue.includes(other)));
      }
      return all.map((task) => after.get(task) ?? task);
    }, onlyHere);
    if (tasks === undefined) {
      if (!this.told) this.onPersistenceFailure?.(this.problem, due);
      this.told = true;
      return undefined;
    }
    if (taken.length > 0) {
      this.told = false;
      this.takenIn.add(store);
    }
    for (const task of taken) this.ran.set(taskKey(task), nextFireOf(task) ?? -Infinity);
    return { tasks, taken };
  }

  /** The run did not start after all: the task is due (or waiting) as before. */
  putBack(store: ScheduledTaskStore, task: ScheduledTask): void {
    this.ran.delete(taskKey(task));
    try {
      store.mutate((saved) => saved.map((other) => (sameTask(other, task) && other.status !== "cancelled" && other.fireCount === task.fireCount + 1 ? task : waitsBehind(other, task) ? again(other, task) : other)));
      this.toPutBack.delete(taskKey(task));
    } catch {
      this.toPutBack.set(taskKey(task), { task, store });
    }
  }

  /** Put back what a full disk kept as taken, although it never ran: where it was taken from, also when the chat has another store since. */
  retryPutBacks(): void {
    for (const { task, store } of [...this.toPutBack.values()]) this.putBack(store, task);
  }

  /** Take this process's mark off its tasks, except those `running` still names. */
  settle(store: ScheduledTaskStore, now: number, running: (task: ScheduledTask) => boolean): void {
    for (const other of [...this.takenIn]) {
      if (other !== store) this.settleIn(other, now, running);
      if (!this.marked(other)) this.takenIn.delete(other);
    }
    this.settleIn(store, now, running);
  }

  private settleIn(store: ScheduledTaskStore, now: number, running: (task: ScheduledTask) => boolean): void {
    const ended = (task: ScheduledTask): boolean => ownersOf(task).some(isThisProcess) && !running(task);
    let done: readonly ScheduledTask[];
    try {
      done = this.ran.size === 0 ? [] : store.load().filter(ended);
    } catch {
      return; // the file cannot be read: the marks stay
    }
    if (done.length === 0) return;
    this.save(store, now, (saved) => saved.map((task) => (ended(task) ? ownedBy(task, ownersOf(task).filter((owner) => !isThisProcess(owner))) : task)),
      done.every((task) => store.onlyHere?.(task.id) === true));
  }

  /** No run of this process is marked in a store, and nothing waits to be put back. */
  isSettled(): boolean {
    return this.toPutBack.size === 0 && this.takenIn.size === 0;
  }

  /** Whether a task in the store still has this process's mark. */
  private marked(store: ScheduledTaskStore): boolean {
    try {
      return store.load().some((task) => ownersOf(task).some(isThisProcess));
    } catch {
      return true; // the file cannot be read now
    }
  }

  /**
   * Save that the first approval card of a run is open, or that the run goes on. A one-time task whose window is killed
   * at that card is not used up. Returns the reason when it could not be saved, or when this process no longer holds the
   * task: a window that cannot see this process, as in a container, takes it for gone and asks there.
   */
  setAsking(store: ScheduledTaskStore, running: (task: ScheduledTask) => boolean, asking: boolean): string | undefined {
    const mark: ScheduledRunOwner = asking ? { ...THIS_PROCESS, asking } : THIS_PROCESS;
    const marked = (task: ScheduledTask): boolean => ownersOf(task).some(isThisProcess) && running(task);
    let held = false;
    for (const place of new Set([store, ...this.takenIn])) {
      try {
        if (!place.load().some(marked)) continue;
      } catch { /* the change says why the file cannot be read */ }
      try {
        place.mutate((saved) => {
          if (!saved.some(marked)) return saved; // looked at again under the lock
          held = true;
          return saved.map((task) => (marked(task) ? ownedBy(task, ownersOf(task).map((owner) => (isThisProcess(owner) ? mark : owner))) : task));
        });
      } catch (error) {
        return (error as Error).message;
      }
    }
    return held ? undefined : TAKEN_OVER;
  }

  /**
   * The tasks whose process has gone before their run ended. Their marks come off, so one window names each of them. A
   * one-time task that was still asking is due again, and the tasks taken with it wait for it again.
   */
  cutOff(store: ScheduledTaskStore, now: number, isGone: (owner: ScheduledRunOwner) => boolean): readonly ScheduledTask[] {
    const lost = (task: ScheduledTask): boolean => ownersOf(task).some(isGone);
    try {
      const held = store.load(); this.othersRun = held.some((task) => ownersOf(task).some((owner) => !isThisProcess(owner))); if (!held.some(lost)) return [];
    } catch {
      return []; // the file cannot be read: a due task says why it does not start
    }
    let found: readonly ScheduledTask[] = [];
    const done = this.save(store, now, (saved) => {
      const again = new Set(saved.filter((task) => task.status === "fired" && ownersOf(task).some((owner) => owner.asking === true && isGone(owner))).map((task) => task.id));
      const waits = (task: ScheduledTask): boolean => task.status === "fired" && task.trigger.kind === "event" && lost(task) && again.has(task.trigger.event.slice("task:".length));
      for (const id of again) for (const task of saved) if (waits(task) && task.trigger.kind === "event" && task.trigger.event === `task:${id}`) again.add(task.id);
      const next = saved.map((task): ScheduledTask => {
        if (!lost(task)) return task;
        const rest = ownedBy(task, ownersOf(task).filter((owner) => !isGone(owner)));
        if (!again.has(task.id)) return rest;
        const before = { ...rest, fireCount: Math.max(0, task.fireCount - 1) };
        // What it was triggered by has happened, so it is due now; only a task that waits for another one waits again.
        return waits(task) ? { ...before, status: "waiting" } : { ...before, status: "pending", trigger: task.trigger.kind === "once" ? task.trigger : { kind: "once", at: task.lastFiredAt ?? now } };
      });
      found = next.filter((_task, index) => lost(saved[index]!));
      return next;
    });
    return done === undefined ? [] : found; // not saved: the marks are still there for a later look
  }

  /**
   * Change the store; undefined when it could not be saved. After that it is left alone for a while, except for a change
   * of tasks that only this process knows (`onlyHere`), which needs no file.
   */
  private save(store: ScheduledTaskStore, now: number, change: (saved: readonly ScheduledTask[]) => readonly ScheduledTask[], onlyHere = false): readonly ScheduledTask[] | undefined {
    if (!onlyHere && this.failedAt !== undefined && Math.abs(now - this.failedAt) < SAVE_RETRY_MS) return undefined;
    try {
      const tasks = store.mutate(change);
      if (!onlyHere) this.failedAt = undefined;
      return tasks;
    } catch (error) {
      this.failedAt = now;
      this.problem = (error as Error).message;
      return undefined;
    }
  }
}

/** A task that cannot start in this chat although its event came: due from now on, for a chat that can start it. A task with a time is due anyway. */
function stillDue(task: ScheduledTask, now: number): ScheduledTask {
  return nextFireOf(task) !== undefined ? task : { ...task, status: "pending", trigger: { kind: "once", at: now }, ...(task.trigger.kind === "event" ? { cameWith: task.trigger.event } : {}) };
}

/** `other` became due with the run of `task`, which did not start after all: it waits for that run again. */
const waitsBehind = (other: ScheduledTask, task: ScheduledTask): boolean => other.status === "pending" && other.cameWith === `task:${task.id}`;
function again({ cameWith: _, ...other }: ScheduledTask, task: ScheduledTask): ScheduledTask {
  return { ...other, status: "waiting", trigger: { kind: "event", event: `task:${task.id}` } };
}

/** Whether a due task has to wait: this chat has not loaded the saved workflow that it starts. One that names no workflow at all is refused when it runs. */
export function waitsForItsWorkflow(task: ScheduledTask, runsSavedWorkflow: (line: string, command: string) => boolean): boolean {
  const target = scheduledWorkflowLine(task.workflow, () => true);
  return target !== undefined && !runsSavedWorkflow(target.line, target.workflow.command);
}

export function waitingWorkflowNotice(task: ScheduledTask): string {
  return `⏰ scheduled task ${task.id} not run: its workflow is not a loaded saved workflow (${task.workflow?.command ?? ""}). It stays due: save the workflow and open a new chat, or remove the task with /schedule cancel ${task.id}`;
}

/**
 * The words of `argv` from index `start` on. With `rawArgs` (the argument text as typed, receipt flags kept)
 * the prompt keeps its own spacing and any `--json` inside it; `argv` has those flags removed.
 */
function argvTail(argv: readonly string[], start: number, rawArgs: string | undefined): string {
  if (rawArgs === undefined) return argv.slice(start).join(" ").trim();
  let rest = rawArgs;
  for (let seen = 0; seen < start;) {
    const word = /^\s*(\S+)/.exec(rest);
    if (word === null) return "";
    rest = rest.slice(word[0].length);
    if (word[1]!.toLowerCase() !== "--json") seen += 1;
  }
  return rest.trim();
}

/** The text before the first standalone `then` word, as typed. */
function textBeforeThen(text: string): string {
  const match = /^([\s\S]*?)(?:^|\s)then(?:\s|$)/i.exec(text);
  return (match?.[1] ?? text).trim();
}

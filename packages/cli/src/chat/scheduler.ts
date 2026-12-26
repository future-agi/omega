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

/** Whether the task can still fire. */
export function isActiveScheduledTask(task: Pick<ScheduledTask, "status">): boolean {
  return task.status !== "fired" && task.status !== "cancelled";
}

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
  readonly fireCount: number;
  /** The full-screen window that fires it: the one that created it, or the last one that fired it in its place. */
  readonly window?: string;
  /** The `--user` whose chat created it: only that user's chats see it and run it. Absent: every chat of the folder. */
  readonly userId?: string;
  /** Set when the last fire did not run, until one does. The schedule lists show it. */
  readonly notRun?: ScheduledTaskNotRun;
  /** Whose run of this task has not ended yet. */
  readonly takenBy?: readonly ScheduledRunOwner[]; /** The process whose open chat made this monitor and checks it. It says nothing about a confirmation. */ readonly watchedBy?: ScheduledRunOwner;
}

/** Why Omega's continuation prompt did not run (`scheduled-continuation.ts`). */
export type ScheduledTaskNotRun = "other-tree" | "permissions";

const NOT_RUN_TEXT: ReadonlyMap<unknown, string> = new Map<ScheduledTaskNotRun, string>([
  ["other-tree", "the task tree is not the one it was scheduled for"],
  ["permissions", "the permission settings changed after it was scheduled"]
]);

/** The reason in words. The schedule file can say anything here, so an unknown value has no words. */
export function scheduledTaskNotRunText(notRun: unknown): string | undefined {
  return NOT_RUN_TEXT.get(notRun);
}

/** Whether the schedule lists show a task: one that can still fire, or one whose last fire did not run. */
export function isListedScheduledTask(task: ScheduledTask): boolean {
  return isActiveScheduledTask(task) || (task.status === "fired" && scheduledTaskNotRunText(task.notRun) !== undefined);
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

function parseSchedulePayload(argv: readonly string[], requiredMessage: string): SchedulePayload | { readonly error: string } {
  const prompt = argv.join(" ").trim();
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

/** The last time (epoch ms) a `Date` can hold; formatting anything later throws. */
const LAST_DATE_MS = 8.64e15;

function isDateMs(value: unknown): value is number {
  return typeof value === "number" && Math.abs(value) <= LAST_DATE_MS;
}

/**
 * Whether an entry read from a stored schedule can be listed and fired. The file is plain JSON that a person, an
 * older release or another tool may have written, and one time that is not a date used to crash the chat that read it.
 */
export function isUsableScheduledTask(value: unknown): value is ScheduledTask {
  if (typeof value !== "object" || value === null) return false;
  const task = value as { readonly id?: unknown; readonly prompt?: unknown; readonly trigger?: unknown; readonly workflow?: unknown };
  if (typeof task.id !== "string" || typeof task.prompt !== "string") return false;
  if (task.workflow !== undefined) {
    if (typeof task.workflow !== "object" || task.workflow === null) return false;
    const workflow = task.workflow as { readonly command?: unknown; readonly args?: unknown };
    if (typeof workflow.command !== "string" || typeof workflow.args !== "string") return false;
  }
  if (typeof task.trigger !== "object" || task.trigger === null) return false;
  const trigger = task.trigger as Readonly<Record<string, unknown>>;
  switch (trigger.kind) {
    case "once": return isDateMs(trigger.at);
    case "every": return isDateMs(trigger.nextAt) && isDateMs(trigger.intervalMs) && trigger.intervalMs > 0;
    case "event": return typeof trigger.event === "string";
    case "monitor": return typeof trigger.check === "object" && trigger.check !== null;
    default: return false;
  }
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

/** Parse the tokens after `/schedule`. `now` is injected so `in <dur>` is deterministic. */
export function parseScheduleCommand(argv: readonly string[], now: number): ScheduleCommand {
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
    const payload = parseSchedulePayload(argv.slice(2), "a prompt is required.");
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
    const payload = parseSchedulePayload(argv.slice(2), "a prompt is required.");
    return createScheduleCommand({ kind: "event", event }, payload);
  }
  if (sub === "when-file" || sub === "whenfile") {
    const filePath = argv[1]?.trim();
    if (filePath === undefined || filePath.length === 0) return { kind: "error", message: `when-file needs a path. ${USAGE}` };
    const payload = parseSchedulePayload(argv.slice(2), "a prompt is required.");
    return createScheduleCommand({ kind: "monitor", check: { kind: "file-exists", path: filePath } }, payload);
  }
  if (sub === "when-url" || sub === "whenurl") {
    const url = argv[1]?.trim();
    if (url === undefined || !/^https?:\/\//i.test(url)) return { kind: "error", message: `when-url needs an http(s) URL. ${USAGE}` };
    const payload = parseSchedulePayload(argv.slice(2), "a prompt is required.");
    return createScheduleCommand({ kind: "monitor", check: { kind: "url", url } }, payload);
  }
  if (sub === "when" || sub === "when-cmd") {
    // `/schedule when <command…> then <prompt…>` — fire the prompt once the command first exits 0.
    const rest = argv.slice(1);
    const thenIdx = rest.findIndex((a) => a.toLowerCase() === "then");
    if (thenIdx === -1) return { kind: "error", message: `when needs "then": /schedule when <command…> then <prompt…>. ${USAGE}` };
    const command = rest.slice(0, thenIdx).join(" ").trim();
    const payload = parseSchedulePayload(rest.slice(thenIdx + 1), "a prompt is required after \"then\".");
    if (command.length === 0) return { kind: "error", message: `a command is required before "then". ${USAGE}` };
    return createScheduleCommand({ kind: "monitor", check: { kind: "command", command } }, payload);
  }
  if (sub === "at") {
    const whenRaw = argv[1] ?? "";
    const at = Date.parse(whenRaw);
    if (Number.isNaN(at)) return { kind: "error", message: `could not read a time from "${whenRaw}". Use ISO, e.g. 2026-06-26T10:00. ${USAGE}` };
    const payload = parseSchedulePayload(argv.slice(2), "a prompt is required.");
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

/** The task without the reason an earlier fire did not run. */
function withoutNotRun({ notRun: _notRun, ...task }: ScheduledTask): ScheduledTask {
  return task;
}

/**
 * The task state AFTER it fires at `now`: a `once` task becomes `fired`; an `every` task re-arms. `ran` is false for a
 * fire that was refused: only one that ran takes back why an earlier one did not.
 */
export function afterFire(task: ScheduledTask, now: number, ran = true): ScheduledTask {
  const base = { ...(ran ? withoutNotRun(task) : task), lastFiredAt: now, fireCount: task.fireCount + 1 };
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
  /**
   * Replaces the stored list with `change(stored list)`, with no other process writing in between: several chats and
   * the schedule daemon share one store, so nobody may write back a list it read earlier. `change` returns its
   * argument to write nothing. Returns the stored list, or undefined when it could not be written.
   */
  update(change: (tasks: readonly ScheduledTask[]) => readonly ScheduledTask[]): readonly ScheduledTask[] | undefined;
  /** Why the last `update` was not written, in plain words. */
  readonly problem?: string;
  /** Entries the last `load()` left out because they are not usable tasks. */
  readonly skipped?: number;
  /** Whether this process alone knows the task, because it could not be saved yet. */
  onlyHere?(id: string): boolean;
  /** Holds a new task that `update` could not save: only this process knows it, until the store takes it. False when it cannot. */
  keep?(task: ScheduledTask): boolean;
}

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
  update(change: (tasks: readonly ScheduledTask[]) => readonly ScheduledTask[]): readonly ScheduledTask[] {
    this.tasks = change(this.tasks);
    return this.tasks;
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
  readonly admit?: (task: ScheduledTask) => boolean;
  /** Run a taken task. "queued" says that the caller runs it later and settles it (`ScheduledRuns.settle`) then. */
  readonly fire: (task: ScheduledTask) => void | "queued" | Promise<void | "queued">;
  /** What this window or daemon has taken; pass the same one on every drain. */
  readonly runs?: ScheduledRuns;
}): Promise<readonly ScheduledTask[]> {
  const { store, now, runs = new ScheduledRuns() } = options;
  const fired: ScheduledTask[] = [];
  const pass = runs.pass(store, now, options.admit);
  const fire = async (task: ScheduledTask): Promise<void> => {
    if (!pass.starts(task)) return;
    try {
      if (await options.fire(task) !== "queued") runs.settleOne(store, now, task);
      fired.push(task);
    } catch {
      pass.didNotRun(task); // stays due, retried on the next drain; never blocks siblings
    }
  };
  const chained: ScheduledTask[] = [];
  for (const due of dueTasks(store.load(), now)) {
    const [task, ...waiting] = runs.take(store, due, now) ?? [];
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
  readonly admit?: (task: ScheduledTask) => boolean;
  /** Fire a due task — wired to the real turn machinery in the live controller. */
  readonly run: (task: ScheduledTask) => void;
  /**
   * Evaluate a monitor condition (e.g. file existence). Omit to disable monitor triggers. `{ stop }`
   * ends the monitor (cancelled) and is reported through `onMonitorStopped`; a throw is "not met".
   */
  readonly evaluateMonitor?: (check: MonitorCheck) => Promise<boolean | MonitorStop>;
  /** Due tasks are not run because the store cannot be saved: say so, with the reason (once, see `ScheduledRuns`). */
  readonly onPersistenceFailure?: (reason: string) => void;
  /** A new task could not be saved, with the reason: only this window knows it and runs it. */
  readonly onKeptInWindow?: (task: ScheduledTask, reason: string) => void;
  /** A monitor was stopped by its evaluator (e.g. the sandbox refused its command) — say so visibly. */
  readonly onMonitorStopped?: (task: ScheduledTask, reason: string) => void;
  /** Persistence (defaults to in-memory). */
  readonly store?: ScheduledTaskStore;
  /** The scheduler of the same window whose place this one takes, with another store: it does not run tasks from then on. */
  readonly previous?: SchedulerService;
  /** Id generator (defaults to `sch_` plus a UUID, so two sessions scheduling in one millisecond never share an id). */
  readonly idGen?: () => string; /** Whether a process has ended. Without it every other process counts as ended. */ readonly isGone?: (owner: ScheduledRunOwner) => boolean;
}

/** How long a task that is ready to fire is left to its own window before another window fires it. */
const OTHER_WINDOW_GRACE_MS = 5_000;

/**
 * Fires the due tasks of a store on tick(), and persists every mutation. The store is shared with the project's other
 * windows: the list is read again before each use, and a task fires here only after this window saved that it took it.
 */
export class SchedulerService {
  private readonly store: ScheduledTaskStore;
  private readonly idGen: () => string;
  /** The stored list as last read. */
  private tasks: readonly ScheduledTask[];
  /** The monitors and events this window handles: those created here or already stored at start. */
  private readonly own: Set<string>;
  private readonly window: string;
  /** Since when this window has seen another window's task ready to fire. */
  private readonly readySince = new Map<string, { readonly fireCount: number; readonly at: number }>();
  private monitorTickInFlight = false;
  private readonly runs: ScheduledRuns;
  /** The latest due time this window ran, by task (`ScheduledRuns`). */
  private readonly ran: Map<string, number>;
  /** The scheduler before this one, while a run it took goes on. Its marks are in its own store. */
  private previous: SchedulerService | undefined;
  private replaced = false;
  /** Tasks that could not be saved yet. No other window sees them, so their marks can stay in memory too. */
  private readonly unsaved: { readonly store: InMemoryScheduledTaskStore; readonly runs: ScheduledRuns };
  /** Tasks whose event or condition came while the store could not be saved. */
  private readonly owed: Map<string, ScheduledTask>;
  /** Tasks of killed windows that this window asks about again. */
  private readonly again: Set<string>; private readonly made: MonitorsMadeHere;

  constructor(private readonly deps: SchedulerServiceDeps) {
    this.store = deps.store ?? new InMemoryScheduledTaskStore();
    this.idGen = deps.idGen ?? (() => `sch_${randomUUID()}`);
    this.tasks = this.store.load();
    const { previous } = deps;
    this.window = previous?.window ?? randomUUID();
    this.own = new Set([...(previous?.own ?? []), ...this.tasks.map((task) => task.id)]);
    this.ran = previous?.ran ?? new Map();
    this.owed = previous?.owed ?? new Map();
    this.again = previous?.again ?? new Set(); this.made = previous?.made ?? new MonitorsMadeHere();
    this.runs = new ScheduledRuns(deps.onPersistenceFailure, this.window, this.ran);
    this.unsaved = previous?.unsaved ?? { store: new InMemoryScheduledTaskStore(), runs: new ScheduledRuns(undefined, this.window, this.ran) };
    this.previous = previous;
    if (previous !== undefined) previous.replaced = true;
  }

  list(): readonly ScheduledTask[] {
    try { this.tasks = this.store.load(); } catch { /* the file cannot be read now: what was last read; a due task says why it does not start */ }
    return [...this.tasks, ...this.unsaved.store.load()];
  }

  add(spec: { readonly prompt: string; readonly workflow?: ScheduledWorkflowTarget; readonly trigger: ScheduleTrigger }): ScheduledTask {
    const status: ScheduledTaskStatus =
      spec.trigger.kind === "every" ? "recurring"
        : spec.trigger.kind === "monitor" ? "monitoring"
        : spec.trigger.kind === "event" ? "waiting"
        : "pending";
    const task: ScheduledTask = {
      id: this.idGen(),
      prompt: spec.prompt,
      ...(spec.workflow !== undefined ? { workflow: spec.workflow } : {}),
      trigger: spec.trigger,
      status,
      createdAt: this.deps.now(),
      fireCount: 0,
      window: this.window, ...(spec.trigger.kind === "monitor" ? { watchedBy: THIS_PROCESS } : {})
    };
    this.own.add(task.id); this.made.add(task);
    const append = (tasks: readonly ScheduledTask[]) => [...tasks, task];
    if (!this.change(append)) {
      this.unsaved.store.update(append);
      this.deps.onKeptInWindow?.(task, problemOf(this.store));
    }
    return task;
  }

  /** Throws, in plain words, when the change could not be saved. */
  cancel(id: string): boolean {
    let found = false;
    const saved = this.change((tasks) => {
      found = tasks.some((task) => task.id === id && task.status !== "cancelled");
      return found ? tasks.map((task) => (task.id === id ? { ...task, status: "cancelled" as const } : task)) : tasks;
    });
    if (!saved && this.isUnsaved(id)) return this.unsaved.store.update((tasks) => tasks.map((task) => (task.id === id ? { ...task, status: "cancelled" as const } : task))).length > 0;
    if (!saved) throw new Error(`not cancelled: ${problemOf(this.store)}.`);
    return found;
  }

  /** Say on a task that its last fire did not run, and why. */
  markNotRun(id: string, notRun: ScheduledTaskNotRun): void {
    this.placeOf(id).store.update((tasks) => tasks.map((t) => (t.id === id ? { ...t, notRun } : t)));
  }

  /** Fire every task due at `now` (+ any downstream event-chained tasks), advance/expire, persist. */
  tick(): readonly ScheduledTask[] {
    const now = this.deps.now();
    this.retryPutBacks();
    if (this.unsaved.store.load().length > 0) this.change((tasks) => tasks, (all) => this.runs.save(this.store, now, all));
    const listed = this.list();
    for (const task of this.runs.keptHere(this.store, listed)) this.deps.onKeptInWindow?.(task, problemOf(this.store));
    const due = dueTasks(listed, now).filter((task) => this.firesHere(task, now));
    return this.fireWithChaining([...due, ...this.owed.values()]);
  }

  /** Whether this window fires `task`, which is ready: at once when it is its own, else once its window had its time. */
  private firesHere(task: ScheduledTask, now: number): boolean {
    if (task.window === this.window || this.again.has(task.id)) return true;
    const seen = this.readySince.get(task.id);
    if (seen?.fireCount === task.fireCount) return now - seen.at >= OTHER_WINDOW_GRACE_MS;
    this.readySince.set(task.id, { fireCount: task.fireCount, at: now });
    return false;
  }

  /**
   * Fire all tasks WAITING on event `name` (+ downstream chains), advance/expire, persist. Returns every task
   * fired (transitively). Idempotent w.r.t. already-fired tasks (they don't re-fire).
   */
  fireEvent(name: string): readonly ScheduledTask[] {
    return this.fireWithChaining(this.list().filter(
      (t) => this.own.has(t.id) && t.trigger.kind === "event" && t.status === "waiting" && t.trigger.event === name
    ));
  }

  /**
   * Take each task with those that wait for its completion event `task:<id>`, then run the taken ones that are admitted:
   * first the given tasks, after them the waiting ones. What cannot be saved as taken is not run and stays due.
   */
  private fireWithChaining(toFire: readonly ScheduledTask[]): readonly ScheduledTask[] {
    if (toFire.length === 0) return [];
    const now = this.deps.now();
    const saved = this.runs.pass(this.store, now, this.deps.admit);
    const unsaved = this.unsaved.runs.pass(this.unsaved.store, now, this.deps.admit);
    const ran: ScheduledTask[] = [];
    const failures: unknown[] = [];
    const run = (task: ScheduledTask): void => {
      const pass = this.isUnsaved(task.id) ? unsaved : saved;
      if (!pass.starts(task)) return;
      try {
        this.deps.run(task);
        ran.push(task);
      } catch (error) {
        failures.push(error);
        pass.didNotRun(task); // put back, so the next tick tries again
      }
    };
    const chained: ScheduledTask[] = [];
    for (const due of toFire) {
      const { store, runs } = this.placeOf(due.id);
      const taken = runs.take(store, due, now);
      if (taken === undefined) {
        if (nextFireOf(due) === undefined) this.owed.set(due.id, due); // nothing else says again that it is due
        continue;
      }
      this.owed.delete(due.id);
      const [task, ...waiting] = taken;
      if (task === undefined) continue;
      this.again.delete(task.id);
      run(task);
      chained.push(...waiting);
    }
    for (const task of chained) run(task);
    // Taken together are only tasks kept in one place: a saved task can wait for one that is not saved, and the other way.
    const downstream = ran.flatMap((task) => this.fireEvent(`task:${task.id}`));
    if (failures.length > 0) throw failures[0];
    return [...ran, ...downstream];
  }

  /** The runs this window took have ended, except those `running` still names. */
  settle(running: (task: ScheduledTask) => boolean): void {
    this.previous?.settle(running);
    if (this.previous?.hasRuns() === false) this.previous = undefined;
    this.runs.settle(this.store, this.deps.now(), running);
    this.unsaved.runs.settle(this.unsaved.store, this.deps.now(), running);
  }

  /** Put back what could not be saved as not run, also what a scheduler before this one took. */
  private retryPutBacks(): void {
    this.previous?.retryPutBacks();
    this.runs.retryPutBacks(this.store);
  }

  /** Whether a run that this scheduler or one before it took still has its mark, or is still to be put back. */
  private hasRuns(): boolean {
    return this.previous !== undefined || this.runs.marked(this.store);
  }

  /** The tasks whose window was killed before their run ended, each named once. One that still asks is due again here. */
  cutOff(isGone: (owner: ScheduledRunOwner) => boolean): readonly ScheduledTask[] {
    const lost = this.runs.cutOff(this.store, this.deps.now(), isGone);
    for (const task of lost.filter(asksAgain)) {
      this.own.add(task.id);
      this.again.add(task.id);
    }
    return lost;
  }

  /** The approval card of the tasks `running` names opened, or was answered (`ScheduledRuns.setAsking`). */
  setAsking(running: (task: ScheduledTask) => boolean, asking: boolean): string | undefined {
    if (this.unsaved.store.load().some((task) => task.takenBy !== undefined && running(task))) return undefined; // only this window knows it
    return this.previous?.setAsking(running, asking) ?? this.runs.setAsking(this.store, running, asking);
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
    const isMonitoring = (t: ScheduledTask): boolean => this.own.has(t.id) && t.trigger.kind === "monitor" && t.status === "monitoring";
    const monitors = this.made.forgetEnded(this.list()).filter((task) => isMonitoring(task) && !this.owed.has(task.id));
    if (monitors.length === 0) return [];
    this.monitorTickInFlight = true;
    try {
      const met: ScheduledTask[] = [];
      const stopped: Array<readonly [ScheduledTask, string]> = [];
      for (const task of monitors) {
        try {
          const verdict = await evaluate(this.made.checkOf(task.id, (task.trigger as Extract<ScheduleTrigger, { kind: "monitor" }>).check));
          if (typeof verdict === "object") { if (!isWatchedElsewhere(task, this.deps.isGone)) stopped.push([task, verdict.stop]); }
          else if (!verdict) this.readySince.delete(task.id);
          else if (this.firesHere(task, this.deps.now())) met.push(task);
        } catch {
          // a failing probe is "not met", not a crash
        }
      }
      if (this.replaced) return []; // the scheduler in its place checks these tasks itself
      for (const [task, reason] of stopped) {
        // A refused monitor is over: cancel it (persisted) and say why, instead of retrying it forever.
        try {
          if (!this.list().some((other) => other.id === task.id && isMonitoring(other)) || !this.cancel(task.id)) continue; // cancelled or fired elsewhere meanwhile
        } catch {
          this.own.delete(task.id); // not saved, but over in this window all the same
        }
        try { this.deps.onMonitorStopped?.(task, reason); } catch { /* a reporting failure must not break the tick */ }
      }
      return this.fireWithChaining(met);
    } finally {
      this.monitorTickInFlight = false;
    }
  }
  leaveMonitors(): void { this.made.leave(this.store); } // this window closes
  /** Save a change together with the tasks that could not be saved before, by `save` when given. */
  private change(next: (tasks: readonly ScheduledTask[]) => readonly ScheduledTask[], save = (all: typeof next): boolean => this.store.update(all) !== undefined): boolean {
    const late = this.unsaved.store.load();
    if (!save((tasks) => next(late.length === 0 ? tasks : [...tasks, ...late]))) return false;
    if (late.length > 0) this.unsaved.store.save([]);
    return true;
  }

  private isUnsaved(id: string): boolean {
    return this.unsaved.store.load().some((task) => task.id === id);
  }

  private placeOf(id: string): { readonly store: ScheduledTaskStore; readonly runs: ScheduledRuns } {
    return this.isUnsaved(id) ? this.unsaved : { store: this.store, runs: this.runs };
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
  Array.isArray(task.takenBy) ? task.takenBy.filter(isOwner) : [];
/** The task with these owners; no mark at all once every run has ended. */
const ownedBy = (task: ScheduledTask, owners: readonly ScheduledRunOwner[]): ScheduledTask => {
  const { takenBy: _ended, ...rest } = task;
  return owners.length > 0 ? { ...rest, takenBy: owners.slice(-8) } : rest;
};
const problemOf = (store: ScheduledTaskStore): string => store.problem || "Omega cannot save the schedule";

/** A lost task that `cutOff` made due again, or that waits again for such a task. */
export const asksAgain = (task: ScheduledTask): boolean => task.status === "pending" || task.status === "waiting";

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
  /** Taken tasks that did not run and could not be put back yet. */
  private readonly toPutBack = new Map<string, ScheduledTask>();
  /** The stores this took runs from: when the folder's trust changes, a later settle is given another one. */
  private readonly takenIn = new Set<ScheduledTaskStore>();
  /** The tasks `keptHere` has given. */
  private readonly toldKept = new Set<string>();

  /**
   * `onPersistenceFailure` gets the reason once, and again only after a take has worked in between. A taken task belongs
   * to `window` from then on. `ran` is the latest due time run here, by task: a store file put back from a copy does not
   * run it again.
   */
  constructor(
    private readonly onPersistenceFailure?: (reason: string, due: ScheduledTask) => void,
    private readonly window?: string,
    private readonly ran = new Map<string, number>()
  ) {}

  /**
   * Take `due` and, transitively, the tasks waiting for its `task:<id>` event. Returns the tasks to start now, in order
   * (none when another window was faster), or undefined when it could not be saved. Whether they run is not known yet, so
   * they keep the reason an earlier fire did not.
   */
  take(store: ScheduledTaskStore, due: ScheduledTask, now: number): readonly ScheduledTask[] | undefined {
    let taken: ScheduledTask[] = [];
    const saved = this.save(store, now, (tasks) => {
      taken = [];
      const byId = new Map(tasks.map((task) => [task.id, task] as const));
      const first = byId.get(due.id);
      if (first === undefined || !(first.status === "waiting" || first.status === "monitoring" || dueTasks([first], now).length > 0)) return tasks;
      const queue = [first];
      for (const task of queue) {
        const next: ScheduledTask = { ...afterFire(task, now, false), ...(this.window !== undefined ? { window: this.window } : {}) };
        byId.set(task.id, next);
        if ((nextFireOf(task) ?? Infinity) <= (this.ran.get(task.id) ?? -Infinity)) continue;
        byId.set(task.id, ownedBy(next, [...ownersOf(task).filter((owner) => !isThisProcess(owner)), THIS_PROCESS]));
        taken.push(task);
        queue.push(...[...byId.values()].filter((other) => other.trigger.kind === "event" && other.status === "waiting" && other.trigger.event === `task:${task.id}`));
      }
      return tasks.map((task) => byId.get(task.id) ?? task);
    }, store.onlyHere?.(due.id));
    if (!saved) {
      if (!this.told) this.onPersistenceFailure?.(this.problem, due);
      this.told = true;
      return undefined;
    }
    if (taken.length > 0) {
      this.told = false;
      this.takenIn.add(store);
    }
    for (const task of taken) this.ran.set(task.id, nextFireOf(task) ?? -Infinity);
    return taken;
  }

  /**
   * One pass over taken tasks: `starts` says whether a taken task runs now, outside the store's lock because `admit` may
   * itself save why it does not. A task that waited for one that did not run waits again.
   */
  pass(store: ScheduledTaskStore, now: number, admit: (task: ScheduledTask) => boolean = () => true): {
    readonly starts: (task: ScheduledTask) => boolean;
    readonly didNotRun: (task: ScheduledTask) => void;
  } {
    const notRun = new Set<string>();
    const didNotRun = (task: ScheduledTask): void => {
      notRun.add(`task:${task.id}`);
      this.putBack(store, task);
    };
    const starts = (task: ScheduledTask): boolean => {
      if (task.trigger.kind === "event" && notRun.has(task.trigger.event)) {
        didNotRun(task);
        return false;
      }
      if (!admit(task)) {
        notRun.add(`task:${task.id}`);
        this.settleOne(store, now, task);
        return false;
      }
      // Before the run, which can start a turn that says again why it does not go on.
      if (task.notRun !== undefined) store.update((tasks) => tasks.map((other) => (other.id === task.id ? withoutNotRun(other) : other)));
      return true;
    };
    return { starts, didNotRun };
  }

  /** The run did not start after all: the task is due (or waiting) as before. */
  private putBack(store: ScheduledTaskStore, task: ScheduledTask): void {
    this.ran.delete(task.id);
    const back = store.update((tasks) => tasks.map((other) => (other.id === task.id && other.status !== "cancelled" && other.fireCount === task.fireCount + 1 ? task : other)));
    if (back === undefined) this.toPutBack.set(task.id, task);
    else this.toPutBack.delete(task.id);
  }

  /** Put back what a full disk kept as taken, although it never ran. */
  retryPutBacks(store: ScheduledTaskStore): void {
    for (const task of [...this.toPutBack.values()]) this.putBack(store, task);
  }

  /** The run of this one task has ended, or never began. */
  settleOne(store: ScheduledTaskStore, now: number, task: ScheduledTask): void {
    this.settle(store, now, (other) => other.id !== task.id);
  }

  /** Those of `tasks` that can still fire and that only this process knows, because the store could not be saved. Each is given once. */
  keptHere(store: ScheduledTaskStore, tasks: readonly ScheduledTask[]): readonly ScheduledTask[] {
    const kept = tasks.filter((task) => isActiveScheduledTask(task) && store.onlyHere?.(task.id) === true && !this.toldKept.has(task.id));
    for (const task of kept) this.toldKept.add(task.id);
    return kept;
  }

  /** Whether a task in the store still has this process's mark, or is still to be put back. */
  marked(store: ScheduledTaskStore): boolean {
    if (this.toPutBack.size > 0) return true;
    try {
      return this.ran.size > 0 && store.load().some((task) => ownersOf(task).some(isThisProcess));
    } catch {
      return true; // the file cannot be read now
    }
  }

  /** Take this process's mark off its tasks, except those `running` still names. */
  settle(store: ScheduledTaskStore, now: number, running: (task: ScheduledTask) => boolean): void {
    for (const other of this.takenIn) {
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
    this.save(store, now, (tasks) => tasks.map((task) => (ended(task) ? ownedBy(task, ownersOf(task).filter((owner) => !isThisProcess(owner))) : task)),
      done.every((task) => store.onlyHere?.(task.id) === true));
  }

  /**
   * Save that the first approval card of a run is open, or that the run goes on. A one-time task whose window is killed
   * at that card is not used up. Returns the reason when it could not be saved.
   */
  setAsking(store: ScheduledTaskStore, running: (task: ScheduledTask) => boolean, asking: boolean): string | undefined {
    const mark: ScheduledRunOwner = asking ? { ...THIS_PROCESS, asking } : THIS_PROCESS;
    const marked = (task: ScheduledTask): boolean => ownersOf(task).some(isThisProcess) && running(task);
    try {
      if (!store.load().some(marked)) return undefined;
    } catch { /* the update says why the file cannot be read */ }
    const saved = store.update((tasks) => tasks.map((task) => marked(task)
      ? ownedBy(task, ownersOf(task).map((owner) => (isThisProcess(owner) ? mark : owner))) : task));
    return saved === undefined ? problemOf(store) : undefined;
  }

  /**
   * The tasks whose process has gone before their run ended. Their marks come off, so one window names each of them. A
   * one-time task that was still asking is due again, and the tasks taken with it wait for it again.
   */
  cutOff(store: ScheduledTaskStore, now: number, isGone: (owner: ScheduledRunOwner) => boolean): readonly ScheduledTask[] {
    const lost = (task: ScheduledTask): boolean => ownersOf(task).some(isGone);
    try {
      if (!store.load().some(lost)) return [];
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
    return done ? found : []; // not saved: the marks are still there for a later look
  }

  /**
   * Change the store, or say that it could not be written; after that it is left alone for a while. A change of tasks
   * that only this process knows (`onlyHere`) needs no file, so it does not wait for that.
   */
  save(store: ScheduledTaskStore, now: number, change: (tasks: readonly ScheduledTask[]) => readonly ScheduledTask[], onlyHere = false): boolean {
    if (onlyHere && store.update(change) !== undefined) return true;
    if (this.failedAt !== undefined && Math.abs(now - this.failedAt) < SAVE_RETRY_MS) return false;
    const saved = store.update(change) !== undefined;
    this.failedAt = saved ? undefined : now;
    if (!saved) this.problem = problemOf(store);
    return saved;
  }
}

/** Whether a mark read from the store file names a process. */
function isOwner(owner: ScheduledRunOwner | null | undefined): owner is ScheduledRunOwner {
  return typeof owner?.pid === "number" && typeof owner.startedAt === "string";
}

/** Whether a chat that is still open in another process checks this monitor, so that it is not this window's to stop. */
function isWatchedElsewhere(
  { watchedBy }: ScheduledTask,
  isGone: (owner: ScheduledRunOwner) => boolean = () => true,
): boolean {
  return isOwner(watchedBy) && !isThisProcess(watchedBy) && !isGone(watchedBy);
}

/**
 * The monitors made in one window. A person's yes to a command belongs to the check object they were asked about
 * (`schedule-monitor-admission.ts`), and the store is read again before each use, so this keeps that object, by task.
 * Nothing in the store file can give a yes: another command, or a task with another id, is not the one kept here.
 */
class MonitorsMadeHere {
  private readonly checks = new Map<string, MonitorCheck>();

  add({ id, trigger }: ScheduledTask): void {
    if (trigger.kind === "monitor") this.checks.set(id, trigger.check);
  }

  /** The object this window was asked about, while the stored command is exactly the same. */
  checkOf(id: string, stored: MonitorCheck): MonitorCheck {
    const made = this.checks.get(id);
    const isSame =
      made?.kind === "command" && stored.kind === "command" && made.command === stored.command;
    return isSame ? made : stored;
  }

  /** A monitor that fired or was cancelled is over: an older copy of the file does not bring its yes back. */
  forgetEnded(listed: readonly ScheduledTask[]): readonly ScheduledTask[] {
    for (const task of listed) if (task.status !== "monitoring") this.checks.delete(task.id);
    return listed;
  }

  /** Take the mark off the monitors made here, so that the next window may stop them. */
  leave(store: ScheduledTaskStore): void {
    if (this.checks.size === 0) return;
    const isLeft = (task: ScheduledTask): boolean =>
      this.checks.has(task.id) && task.watchedBy !== undefined;
    store.update((tasks) =>
      tasks.some(isLeft)
        ? tasks.map((task) => {
            if (!isLeft(task)) return task;
            const { watchedBy: _closed, ...rest } = task;
            return rest;
          })
        : tasks,
    );
  }
}

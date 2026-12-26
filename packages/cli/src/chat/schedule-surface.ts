/**
 * `/schedule` outside the interactive terminal.
 *
 * With a workspace root (line-mode chat always passes one) `/schedule in|at|every|on-event ... | list | cancel <id>`
 * really writes `.omega/scheduled-tasks.json` in a trusted folder, the store the line-mode tick and the schedule daemon
 * drain, so a task created here fires as a real turn. In a folder that is not trusted it schedules for this session
 * only, and the file is neither read nor written. Monitor triggers (when-file / when / when-url) need the interactive
 * evaluator and are refused honestly. A bare `/schedule` still answers where the full scheduler lives.
 */

import { randomBytes } from "node:crypto";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { asksAgain, parseScheduleCommand, TAKEN_OVER, type ScheduledTask } from "./scheduler.js";
import { resolveSavedWorkflowTarget } from "./saved-workflows.js";
import { ScheduledTasksUnreadableError, workspaceScheduledTaskStore } from "./scheduler-store.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js"; import type { ChatCommandIo } from "./types.js";
import { ownField } from "../own-fields.js";
import { writeOut } from "./utils.js";

const SCHEDULE_PROTOCOL = "omega-chat-schedule-availability/v0";
const LINE_MODE_SCHEDULE_SCOPE = "monitor triggers (when-file / when / when-url) need the interactive terminal; line mode supports in / at / every / on-event.";

/** What `/schedule` accepts in the interactive terminal — quoted, not re-implemented. */
const SCHEDULE_USAGE = "/schedule in 5m <prompt> · every 1h <prompt> · at <iso> <prompt> · workflow /name [input] · list · cancel <id>";

/** Local commands that already exist in line mode and do the nearest thing. */
const LOCAL_ALTERNATIVES = ["/tasks --json", "/background researcher <task>", "/goal <condition>"];

export interface ScheduleSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  /**
   * When set, line mode really schedules: tasks are written to `<workspaceRoot>/.omega/scheduled-tasks.json`, the
   * store the line-mode tick (and the schedule daemon) drains. Without it the command only reports availability.
   */
  readonly workspaceRoot?: string;
  /** The chat's `--user`: it sees its own tasks and those that name no user, and a task it creates is its own. */
  readonly userId?: string;
  /** The slash registry's live reservation check, so a workflow can never target a built-in command. */
  readonly isReservedWorkflowCommand?: (command: string) => boolean;
  readonly now?: () => number;
  /** Where the chat's model is; each new task remembers it. */
  readonly place?: () => string;
}

/** Said once by a chat whose model may not be given a due task: it would be sent there by itself. */
export function scheduleWaitsNotice(task: ScheduledTask, model: string): string {
  const text = task.prompt.trim().replace(/\s+/gu, " ");
  const why = ownField(task, "ranAt") === undefined
    ? `An earlier version of Omega planned it and did not write down where that chat's model ran, so it is not sent to ${model} by itself.`
    : `It comes from a chat on a model of your own computer or server, so it is not sent to ${model}; it runs in the next chat there.`;
  // The task's file can come with the project: nothing in it moves the cursor.
  return sanitizeExternalTerminalText(`"${text.length > 80 ? `${text.slice(0, 79)}…` : text}" is due and waits. ${why} To send it here, schedule it again in this chat. /schedule list shows it.`);
}

/** Triggers the line-mode drain can fire: clock tasks and event chains. Monitors need the interactive evaluator. */
function lineModeSupports(task: ScheduledTask): boolean {
  return task.trigger.kind === "once" || task.trigger.kind === "every" || task.trigger.kind === "event";
}

function describeTask(task: ScheduledTask): string {
  const t = task.trigger;
  const when = t.kind === "once" ? `once at ${new Date(t.at).toISOString()}` : t.kind === "every" ? `every ${t.intervalMs / 1000}s, next ${new Date(t.nextAt).toISOString()}` : t.kind === "event" ? `on event ${t.event}` : t.kind;
  const target = task.workflow === undefined ? task.prompt : `workflow ${task.workflow.command}${task.workflow.args.length > 0 ? ` ${task.workflow.args}` : ""}`;
  return `${task.id}  [${task.status}]  ${when}  ${target}`;
}

/**
 * `/schedule <args>` against the workspace's store (the on-disk file in a trusted folder; this session's own
 * schedules in any other folder, see `workspaceScheduledTaskStore`). Returns the text to print.
 */
export function runLineModeSchedule(
  workspaceRoot: string,
  line: string,
  json: boolean,
  now: number,
  env?: NodeJS.ProcessEnv,
  isReservedWorkflowCommand: (command: string) => boolean = () => false, sayNotSaved?: (text: string) => void,
  userId?: string, ranAt?: string
): string {
  const store = workspaceScheduledTaskStore(workspaceRoot, env, sayNotSaved, userId);
  const argv = line.trim().split(/\s+/).slice(1).filter((a) => a !== "--json");
  const reply = (payload: Record<string, unknown>, text: string): string => (json ? `${JSON.stringify({ schedule: payload })}\n` : `${text}\n`);
  const cmd = parseScheduleCommand(argv, now);
  if (cmd.kind === "error") return reply({ error: cmd.message }, cmd.message);
  if (cmd.kind === "list") {
    const tasks = store.load();
    return reply({ tasks }, tasks.length === 0 ? "no scheduled tasks" : tasks.map(describeTask).join("\n"));
  }
  if (cmd.kind === "cancel") {
    const hit = store.load().find((t) => t.id === cmd.id);
    if (hit === undefined) return reply({ error: `no task ${cmd.id}` }, `no task ${cmd.id}. /schedule list shows ids.`);
    store.keep((tasks) => tasks.map((t) => (t.id === cmd.id ? { ...t, status: "cancelled" as const } : t)));
    return reply({ cancelled: cmd.id }, `cancelled ${cmd.id}`);
  }
  if (cmd.kind === "fireEvent") {
    return reply({ error: "fire-event is interactive-only" }, "fire-event works in the interactive terminal; in line mode chain tasks with `on-event task:<id> <prompt>`.");
  }
  if (cmd.workflow !== undefined && resolveSavedWorkflowTarget(workspaceRoot, cmd.workflow.command, env, isReservedWorkflowCommand) === undefined) {
    return reply({ error: `saved workflow ${cmd.workflow.command} was not found or is invalid` }, `saved workflow ${cmd.workflow.command} was not found or is invalid. Edit it, validate it, then schedule again.`);
  }
  const status = cmd.trigger.kind === "every" ? "recurring" : cmd.trigger.kind === "event" ? "waiting" : "pending";
  const task: ScheduledTask = {
    id: `sch_${now.toString(36)}_${randomBytes(3).toString("hex")}`,
    prompt: cmd.prompt,
    ...(cmd.workflow !== undefined ? { workflow: cmd.workflow } : {}),
    trigger: cmd.trigger,
    status,
    createdAt: now,
    fireCount: 0, ...(ranAt !== undefined ? { ranAt } : {})
  };
  if (!lineModeSupports(task)) {
    return reply({ error: "monitor triggers need the interactive terminal" }, LINE_MODE_SCHEDULE_SCOPE);
  }
  store.keep((tasks) => [...tasks, userId === undefined ? task : { ...task, userId }]);
  return reply({ scheduled: task }, `scheduled ${describeTask(task)}`);
}

/** Said once while due tasks are not started because the schedule cannot be saved. */
export function scheduleNotSavedNotice(reason: string): string {
  return `scheduled tasks not started: ${reason}. They start on their own once it can be saved.`;
}

/** Said when a yes to a scheduled task's card does not count, because it could not be saved or the task is no longer held here. */
export function scheduleStoppedNotice(reason: string): string {
  return `the scheduled task did not go on: ${reason}.${reason === TAKEN_OVER ? "" : " Schedule it again once it can be saved."}`;
}

/** Said once by the next window of a person: this task's window was gone while the task ran or waited for its turn. */
export function scheduleCutOffNotice(task: ScheduledTask, queued = false): string {
  if (asksAgain(task)) return `"${sanitizeExternalTerminalText(task.prompt)}" did not run: its window closed ${task.status === "waiting" ? "before its turn. It still waits for the task before it" : "while it waited for your answer. It asks again now"}.`;
  return `"${sanitizeExternalTerminalText(task.prompt)}" was cut off: its window closed before the run ended. ${task.status === "recurring" ? "Its next run stays as planned" : queued ? "It waits in the queue: /queue shows it" : "It is not run again; schedule it anew if you still need it"}.`;
}

export function createScheduleSlashCommand<Ctx>(
  input: ScheduleSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/schedule",
    aliases: ["/schedules"],
    summary: "run a prompt later, on a repeat, or as a reminder — interactive terminal",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => ["/schedule", "/schedules"].includes(slashToken(line)),
    run: async (line) => {
      const json = input.json || /(^|\s)--json(\s|$)/u.test(line);
      const args = line.trim().split(/\s+/).filter((a) => a !== "--json");
      if (input.workspaceRoot !== undefined && args.length > 1) {
        writeOut(input.io, runLineModeSchedule(input.workspaceRoot, line, json, (input.now ?? Date.now)(), input.io.env ?? process.env, input.isReservedWorkflowCommand ?? (() => false), saySchedulesNotSaved(input.io), ownField(input, "userId"), input.place?.()));
        return;
      }
      writeOut(input.io, formatScheduleAvailabilityReceipt(json, input.workspaceRoot !== undefined));
    }
  };
}

export function formatScheduleAvailabilityReceipt(json: boolean, lineModeAvailable = false): string {
  if (json) {
    return `${JSON.stringify({
      schedule: {
        protocol: SCHEDULE_PROTOCOL,
        available: lineModeAvailable,
        surface: lineModeAvailable ? "line-mode" : "interactive-terminal",
        reason: lineModeAvailable ? LINE_MODE_SCHEDULE_SCOPE : "The scheduler runs in the interactive chat terminal; this session is line mode.",
        usage: SCHEDULE_USAGE,
        openInteractive: "omega chat",
        fleetScheduleCommand: "omega fleet schedule create --mode studio",
        localAlternatives: LOCAL_ALTERNATIVES,
        scheduled: false,
        modelTurn: false
      }
    })}\n`;
  }
  if (lineModeAvailable) {
    return [
      "",
      `  ${SCHEDULE_USAGE}`,
      `    ${LINE_MODE_SCHEDULE_SCOPE}`,
      "    Open it: run `omega chat` (no arguments) and type /schedule there.",
      `    ${LOCAL_ALTERNATIVES.join("  ·  ")}`,
      "    Server-side schedules: omega fleet schedule create --mode studio (against omega serve)",
      "    Nothing was scheduled by this command.",
      "    Details: /schedule --json",
      ""
    ].join("\n");
  }
  return [
    "",
    "  /schedule — available in the interactive terminal",
    `    There it runs a prompt later: ${SCHEDULE_USAGE}`,
    "    Open it: run `omega chat` (no arguments) and type /schedule there.",
    `    Here instead: ${LOCAL_ALTERNATIVES.join("  ·  ")}`,
    "    Server-side schedules: omega fleet schedule create --mode studio (against omega serve)",
    "    Nothing was scheduled by this command.",
    "    Details: /schedule --json",
    ""
  ].join("\n");
}

/**
 * Answers a `/schedule` that failed because the scheduled-task file cannot be read, so that it does not end the chat.
 * A `script` gets the reason on stderr too. False when the caller has to throw the error on; after true a script still ends with exit status 1.
 */
export function answeredScheduleProblem(error: unknown, line: string, output: { readonly io: ChatCommandIo; readonly json: boolean; readonly script: boolean }): boolean {
  if (!(error instanceof ScheduledTasksUnreadableError)) return false;
  const json = output.json || line.split(/\s+/u).includes("--json");
  const text = sanitizeExternalTerminalText(error.message);
  writeOut(output.io, json ? `${JSON.stringify({ schedule: { error: error.message } })}\n` : `${text}\n`);
  if (output.script) (output.io.stderr ?? process.stderr).write(`omega chat: /schedule: ${text}\n`);
  return true;
}

/** Line mode's one line about a scheduled-task file that cannot be written; on stderr, so that it is never part of an answer. */
export function saySchedulesNotSaved(io: ChatCommandIo): (text: string) => void {
  return (text) => { (io.stderr ?? process.stderr).write(`${sanitizeExternalTerminalText(text)}\n`); };
}

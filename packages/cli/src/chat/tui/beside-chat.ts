/**
 * What Omega started beside a chat, a server or a watcher, kept in the folder of the chat's long outputs and gone with it. These commands
 * end with the window. Without this a chat that is opened again says that its server runs and will go on running, and nothing says
 * otherwise: not to the person, and not to the model, which then repeats it.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { type RunShellJobs, writeFileAtomicSync } from "@omega/core";
import { ownField } from "../../own-fields.js";
import { makeFolder } from "../running-steps.js";
import { plainNameText } from "../terminal-text-sanitizer.js";
import type { TranscriptTurnCount } from "../transcript-turns.js";
import { fit } from "./step-words.js";
import type { TuiMessage } from "./types.js";

type Job = ReturnType<RunShellJobs["list"]>[number];

export interface CommandBeside {
  /** When it started and its number in that window: a number alone comes again in the next one. */
  readonly id: string;
  readonly command: string;
  /** `left`: it ran until the window was closed. */
  readonly state: "running" | "stopped" | "ended" | "left";
  readonly pid?: number;
  /** What the chat said when the person stopped it, and after how many of their messages. */
  readonly line?: string;
  readonly at?: number;
  /** The model has answered a message that told it of the end. */
  readonly isKnown?: true;
}

const FILE = "beside.json";
const NOTHING = "[]";
/** More than a window keeps of them (32), and the last ones count. */
const MOST = 40;
const MOST_BYTES = 200_000;
const LONGEST_COMMAND = 500;
/** So much of a command stands in a line of the chat. */
const SHOWN_CELLS = 48;
const STATES: readonly unknown[] = ["running", "stopped", "ended", "left"];

const text = (value: unknown, most: number): string | undefined =>
  typeof value === "string" && value.trim() !== ""
    ? plainNameText(value.slice(0, most)).replace(/\s+/gu, " ").trim()
    : undefined;

function commandFrom(value: unknown): CommandBeside | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const get = (name: string): unknown => ownField(value as Record<string, unknown>, name);
  const id = text(get("id"), 100),
    command = text(get("command"), LONGEST_COMMAND),
    state = get("state");
  if (id === undefined || command === undefined || !STATES.includes(state)) return undefined;
  const pid = get("pid"),
    at = get("at"),
    line = text(get("line"), LONGEST_COMMAND);
  return {
    id,
    command,
    state: state as CommandBeside["state"],
    ...(Number.isSafeInteger(pid) && (pid as number) > 1 ? { pid: pid as number } : {}),
    ...(line === undefined ? {} : { line }),
    ...(Number.isSafeInteger(at) && (at as number) >= 0 ? { at: at as number } : {}),
    ...(get("isKnown") === true ? { isKnown: true } : {}),
  };
}

/** What stood beside the chat of this folder. A file that is missing, damaged or not ours to read counts as none. */
export function readBeside(folder: string | undefined): readonly CommandBeside[] {
  if (folder === undefined) return [];
  try {
    const file = path.join(folder, FILE),
      found = statSync(file);
    if (!found.isFile() || found.size > MOST_BYTES) return [];
    const list: unknown = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(list)
      ? list
          .slice(-MOST)
          .map(commandFrom)
          .filter((one) => one !== undefined)
      : [];
  } catch {
    return [];
  }
}

/** Whether the process is there: another window can have the chat open too, and a window that was killed ends nothing. */
function isThere(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The commands of a chat that no longer run, and that the model has not heard of. */
export const endedBeside = (commands: readonly CommandBeside[]): readonly CommandBeside[] =>
  commands.filter(
    ({ state, pid, isKnown }) =>
      isKnown !== true && !((state === "running" || state === "left") && isThere(pid)),
  );

/** `npm start is not running any more.`: one line under a chat that is opened again. Undefined when nothing needs it. */
export function notRunningLine(commands: readonly CommandBeside[]): string | undefined {
  const names = [
    ...new Set(
      endedBeside(commands)
        .filter(({ line }) => line === undefined)
        .map(({ command }) => fit(command, SHOWN_CELLS)),
    ),
  ].reverse();
  if (names.length === 0) return undefined;
  const last = names.length > 3 ? `${names.length - 2} more` : names.at(-1)!;
  const shown =
    names.length === 1
      ? names[0]!
      : `${names.slice(0, names.length > 3 ? 2 : -1).join(", ")} and ${last}`;
  return `${shown} ${names.length === 1 ? "is" : "are"} not running any more.`;
}

/** The messages of a chat that is opened again, with the lines about what the person stopped in the places where they stood. */
export function withStoppedLines(
  messages: readonly TuiMessage[],
  count: TranscriptTurnCount,
  commands: readonly CommandBeside[],
): readonly TuiMessage[] {
  const lines = commands.filter((one) => one.line !== undefined && one.at !== undefined);
  if (lines.length === 0) return messages;
  const shown = [...messages];
  for (const { id, line, at } of lines) {
    // Older messages are folded into a summary: a line that stood among them went with them.
    let left = at! - count.summarized;
    if (left < 1) continue;
    const next = shown.findIndex((message) => message.role === "user" && left-- === 0);
    shown.splice(next < 0 ? shown.length : next, 0, {
      id: `beside-${id}`,
      role: "system",
      text: line!,
    });
  }
  return shown;
}

export interface BesideChat {
  /** Writes what changed. After each turn; `over` when the window is closed. */
  keep(over?: boolean): void;
  /** The person stopped a command in the list, and the chat says `line`. */
  stopped(jobId: string, line: string): void;
  /** The model has answered a message that told it what no longer runs in this chat. */
  known(): void;
  /** The open chat is being deleted: what ran beside it until now is not written again. */
  forget(): void;
}

export function createBesideChat(host: {
  /** The folder of the open chat; undefined when it has none. */
  readonly folder: () => string | undefined;
  /** The commands that this window started in the open chat. */
  readonly jobs: () => readonly Job[];
  /** How many messages of the person the open chat has, with the folded ones. */
  readonly turns: () => number;
  readonly isTold: (jobId: string) => boolean;
}): BesideChat {
  const lines = new Map<string, { readonly line: string; readonly at: number }>();
  let chat:
    | { readonly folder: string; earlier: readonly CommandBeside[]; written: string }
    | undefined;
  const gone = new Set<string>();
  const forget = (): void => {
    for (const job of host.jobs()) gone.add(idOf(job));
    if (chat === undefined || chat.folder !== host.folder()) return;
    chat.earlier = [];
    chat.written = NOTHING;
  };
  const keep = (over = false): void => {
    const folder = host.folder();
    if (folder === undefined) return;
    if (chat?.folder !== folder) {
      const earlier = readBeside(folder);
      chat = { folder, earlier, written: JSON.stringify(earlier) };
    }
    // Only a deletion takes the file away, and another window can have done it.
    if (chat.written !== NOTHING && !existsSync(path.join(folder, FILE))) forget();
    const jobs = host.jobs().filter((job) => !gone.has(idOf(job)));
    const own = jobs.map(
      (job): CommandBeside => ({
        id: idOf(job),
        command: (job.commandLine ?? job.command).slice(0, LONGEST_COMMAND),
        state:
          job.state === "running"
            ? over
              ? "left"
              : "running"
            : job.state === "killed"
              ? "stopped"
              : "ended",
        // A window that is closed ends its commands: the number can belong to another program soon.
        ...(job.pid === undefined || job.state !== "running" || over ? {} : { pid: job.pid }),
        ...lines.get(job.jobId),
        ...(host.isTold(job.jobId) ? { isKnown: true } : {}),
      }),
    );
    const list = [
      ...chat.earlier.filter(({ id }) => !own.some((one) => one.id === id)),
      ...own,
    ].slice(-MOST);
    const now = JSON.stringify(list);
    if (now === chat.written) return;
    try {
      if (!makeFolder(folder)) return;
      writeFileAtomicSync(path.join(folder, FILE), `${now}\n`);
      chat.written = now;
    } catch {
      // The chat goes on without it: a disk that is full has been said already.
    }
  };
  return {
    keep,
    forget,
    stopped(jobId, line) {
      lines.set(jobId, { line, at: host.turns() });
      keep();
    },
    known() {
      keep();
      if (chat === undefined) return;
      chat.earlier = chat.earlier.map((one) =>
        isThere(one.pid) ? one : { ...one, isKnown: true },
      );
      keep();
    },
  };
}

export const idOf = ({ startedAt, jobId }: Pick<Job, "startedAt" | "jobId">): string =>
  `${startedAt} ${jobId}`;

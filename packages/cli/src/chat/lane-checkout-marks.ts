import { readdir, readFile, readlink, realpath, rename, stat, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { execFile } from "../own-programs.js";
import { sanitizeRefPart } from "./background-worktrees.js";
import { isOpenInAnotherChat, processIsAlive } from "./live-sessions.js";
import type { ProcessName } from "./process-name.js";

/**
 * Which open chat has a background lane's checkout. A chat that starts a lane writes a small file into the private git
 * folder of the checkout (`.git/worktrees/<name>/omega-window-<pid>-<number>`): it never shows in the work, and git
 * removes it together with the checkout. Every chat asks here before it removes a checkout or goes on in it.
 *
 * What cannot be read counts as in use: a folder that stays costs disk, and one that goes can cost work.
 */
interface WindowMark extends ProcessName {
  /** The lane runs. Without it the lane has ended, and its chat still lists it. */
  readonly working: boolean;
}

const MARK = /^omega-window-(\d+)-(\d+)$/u;
/** How long the mark of another machine or container protects a checkout: nobody here can ask whether it still runs. */
const UNKNOWN_MACHINE_MS = 24 * 60 * 60 * 1000;
/** A home or a checkout on a drive that hangs must not hold the chat. */
const ANSWER_MS = 1_000;

/** The chats of this process that are open. There is one in the program, and tests open more. */
const openHere = new Set<number>();
let opened = 0;

export interface LaneCheckouts {
  /** Marks the checkout that git makes, before the lane starts in it. */
  readonly begin: <T extends { readonly ok: boolean }>(made: Promise<T>) => Promise<T>;
  /** The lane has ended. The chat still lists it. */
  readonly rest: (checkout: string | undefined) => Promise<void>;
  /** This chat closes: from here on another one may take care of its checkouts. */
  readonly end: () => void;
  /** Whether another window has this conversation open, or runs a lane in one of these checkouts. */
  readonly isChatOpen: (sessionId: string, checkouts: readonly string[]) => Promise<boolean>;
  /** Whether another open chat runs a lane in this checkout now. */
  readonly runsElsewhere: (checkout: string | undefined) => Promise<boolean>;
  /** Whether this chat has to leave the checkout where it is, because another open chat has it. */
  readonly mustStay: (checkout: string) => Promise<boolean>;
  /** Asks for all these checkouts whether another open chat has them, and keeps the answers in `elsewhere`. */
  readonly look: (checkouts: readonly string[]) => Promise<void>;
  readonly elsewhere: ReadonlySet<string>;
}

export function createLaneCheckouts(env: NodeJS.ProcessEnv): LaneCheckouts {
  const number = ++opened;
  openHere.add(number);
  const own = `omega-window-${process.pid}-${number}`;
  const mine = new Map<string, string>();
  const elsewhere = new Set<string>();

  const write = async (checkout: string, working: boolean): Promise<void> => {
    if (!openHere.has(number)) return; // this chat has closed
    try {
      const folder = await privateGitFolder(checkout);
      if (folder === undefined) return;
      const file = path.join(folder, own);
      const mark: WindowMark = { ...(await thisProcess()), working };
      await writeFile(`${file}.tmp`, JSON.stringify(mark), { mode: 0o600 });
      await rename(`${file}.tmp`, file);
      mine.set(checkout, file);
    } catch {
      // A lane never fails for its mark. The list of open chats still protects its checkout.
    }
  };

  /** Whether another chat that is open has left its mark: any mark, or only one of a lane that runs. */
  const isMarked = async (checkout: string, running: boolean): Promise<boolean> => {
    const folder = await privateGitFolder(checkout);
    if (folder === undefined) return false;
    const names = (await readdir(folder)).filter((name) => MARK.test(name) && name !== own);
    const answers = await Promise.all(
      names.map((name) => markCounts(path.join(folder, name), running)),
    );
    return answers.includes(true);
  };

  /** Whether another open chat has this checkout: it made it or works in it, or it has the same conversation open. */
  const isElsewhere = async (checkout: string): Promise<boolean> => {
    if (await isMarked(checkout, false)) return true;
    // A chat of an older version leaves no mark. The folder above a checkout has the name of its conversation.
    const conversation = path.basename(path.dirname(checkout));
    return isOpenInAnotherChat((id) => sanitizeRefPart(id) === conversation, env);
  };

  return {
    begin: async (made) => {
      const result = await made;
      const worktree = result.ok ? (result as { worktree?: { path: string } }).worktree : undefined;
      if (worktree !== undefined) await write(worktree.path, true);
      return result;
    },
    rest: async (checkout) => {
      if (checkout !== undefined && mine.has(checkout)) await write(checkout, false);
    },
    end: () => {
      openHere.delete(number);
      for (const file of mine.values()) {
        try {
          rmSync(file, { force: true });
        } catch {
          // The process ends soon, and then its mark counts no more.
        }
      }
      mine.clear();
    },
    isChatOpen: async (sessionId, checkouts) =>
      (
        await Promise.all([
          inTime(
            isOpenInAnotherChat((id) => id === sessionId, env),
            false,
          ),
          ...checkouts.map((checkout) => inTime(isMarked(checkout, true), false)),
        ])
      ).includes(true),
    runsElsewhere: async (checkout) =>
      checkout !== undefined && (await inTime(isMarked(checkout, true), false)),
    mustStay: (checkout) =>
      inTime(mine.has(checkout) ? isMarked(checkout, true) : isElsewhere(checkout), true),
    look: async (checkouts) => {
      await Promise.all(
        checkouts.map(async (checkout) => {
          // Without an answer the exit names the checkout, and `mustStay` keeps it.
          if (await inTime(isElsewhere(checkout), false, ANSWER_MS / 2)) elsewhere.add(checkout);
          else elsewhere.delete(checkout);
        }),
      );
    },
    elsewhere,
  };
}

async function inTime(
  answer: Promise<boolean>,
  without: boolean,
  withinMs = ANSWER_MS,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(without), withinMs);
    timer.unref();
  });
  try {
    return await Promise.race([answer.catch(() => without), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The private git folder, or `undefined` when there is none or the `.git` file names the folder of another checkout. */
async function privateGitFolder(checkout: string): Promise<string | undefined> {
  const link = path.join(checkout, ".git");
  try {
    const target = /^gitdir: (.+)$/mu.exec(await readFile(link, "utf8"))?.[1];
    if (target === undefined) return undefined;
    const folder = path.resolve(checkout, target);
    const back = path.resolve(folder, (await readFile(path.join(folder, "gitdir"), "utf8")).trim());
    return (await realpath(back)) === (await realpath(link)) ? folder : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return undefined;
    throw error;
  }
}

async function markCounts(file: string, running: boolean): Promise<boolean> {
  let text: string;
  let writtenMs: number;
  try {
    text = await readFile(file, "utf8");
    writtenMs = (await stat(file)).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; // its chat has just closed
    throw error;
  }
  const isRecent = Date.now() - writtenMs < UNKNOWN_MACHINE_MS;
  const mark = parseMark(text);
  if (mark === undefined) return isRecent;
  if (running && !mark.working) return false;
  const runs = await runsHere(mark);
  return runs === "in this process" ? openHere.has(Number(MARK.exec(path.basename(file))?.[2])) : (runs ?? isRecent);
}

/** Whether the program still runs; undefined when it ran on another machine or in another container, which cannot be asked. */
async function runsHere(name: ProcessName): Promise<boolean | "in this process" | undefined> {
  const here = await thisProcess();
  if (name.boot !== here.boot || name.space !== here.space) {
    // The same machine has started again since, so the process is gone.
    const isSameSystem = name.host === here.host && name.boot !== "" && here.boot !== ""; // not Windows beside its WSL
    return isSameSystem && name.boot !== here.boot ? false : undefined;
  }
  if (name.pid === process.pid && name.started === here.started) return "in this process";
  if (!processIsAlive(name.pid)) return false;
  const started = await processStart(name.pid);
  return started === "" || name.started === "" || started === name.started;
}

/**
 * Whether a task that is saved as running can still do so. "maybe" when its program is on another machine or in another container,
 * which nobody here can ask: its word counts for a day. One of an older version names no program, so nobody knows.
 */
export async function canStillRun(task: {
  readonly window?: ProcessName;
  readonly left?: true;
  readonly startedAt: string;
}): Promise<boolean | "maybe"> {
  if (task.left === true) return false;
  if (task.window === undefined) return true;
  const runs = await runsHere(task.window);
  if (runs !== undefined) return runs !== false;
  return Date.now() - Date.parse(task.startedAt) < UNKNOWN_MACHINE_MS ? "maybe" : false;
}

function parseMark(text: string): WindowMark | undefined {
  try {
    const raw: unknown = JSON.parse(text);
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const mark = Object.assign(Object.create(null), raw) as Partial<WindowMark>;
    return Number.isInteger(mark.pid) &&
      [mark.started, mark.host, mark.boot, mark.space].every((part) => typeof part === "string")
      ? (mark as WindowMark)
      : undefined;
  } catch {
    return undefined;
  }
}

let self: Promise<ProcessName> | undefined;
export const thisProcess = (): Promise<ProcessName> =>
  (self ??= (async () => {
    const isLinux = process.platform === "linux";
    const [started, boot, space] = await Promise.all([
      processStart(process.pid),
      isLinux ? readFile("/proc/sys/kernel/random/boot_id", "utf8").catch(() => "") : "",
      isLinux ? readlink("/proc/self/ns/pid").catch(() => "") : "",
    ]);
    return { pid: process.pid, started, host: hostname(), boot: boot.trim(), space };
  })());

/**
 * When a process started, in the words of the system: compared, never counted with, because a clock that is set again
 * after a sleep moves every time that is worked out from it. Empty when the system does not say.
 */
async function processStart(pid: number): Promise<string> {
  try {
    if (process.platform === "linux") {
      const text = await readFile(`/proc/${pid}/stat`, "utf8");
      const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
      return fields[0] === "Z" || fields[0] === "X" ? "ended" : (fields[19] ?? "");
    }
    if (process.platform === "darwin") {
      return await new Promise<string>((resolve) => {
        execFile(
          "/bin/ps",
          ["-o", "lstart=", "-p", String(pid)],
          { encoding: "utf8", timeout: ANSWER_MS / 2, env: { LC_ALL: "C", TZ: "UTC" } },
          (error, stdout) => resolve(error === null ? stdout.trim() : ""),
        );
      });
    }
  } catch {
    // The process has just gone, or the system does not say.
  }
  return "";
}

/** The answer of `/resume-task` and `/cancel-task` for a lane that runs in another open window. */
export function formatLaneElsewhere(
  command: "resumeTask" | "cancelTask",
  id: string,
  json: boolean,
): string {
  if (json) {
    const receipt = {
      protocol: "omega-chat-background-lane/v0",
      ok: false,
      id,
      reason: "open_elsewhere",
    };
    return `${JSON.stringify({ [command]: receipt })}\n`;
  }
  return command === "resumeTask"
    ? `\n  Not resumed: ${id} is at work in another open window of this chat. Follow it there, or close that window first.\n`
    : `\n  Not cancelled: ${id} is at work in another open window of this chat. Cancel it there.\n`;
}

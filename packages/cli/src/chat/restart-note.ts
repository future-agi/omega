/**
 * What a chat hands to itself across `/restart` (restart-surface.ts): the session it comes back to and the version it
 * leaves. The text in the input box is saved with the session anyway (tui/composer-draft-store.ts). It is one file in `<omega home>/restart/`, readable by the user only. Its random
 * name reaches the new process in one environment variable, which is removed when it is read, so nothing the agent runs
 * can hand a note to a later chat. The new chat deletes it; one that was never read (the restart was stopped) is deleted
 * by the first chat that starts more than ten minutes later.
 *
 * The permission mode and the money the hard spend cap has counted are not in the file, which a tool of the agent could
 * change: they are part of the variable's value, and the mode is never full access.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { ownField, regExpExec, regExpTest } from "../own-fields.js";

export const CHAT_RESTART_ENV = "OMEGA_CHAT_RESTART";
const NOTE_NAME = /^[0-9a-f]{32}$/u;
/** The modes a restart can carry over. */
export type RestartMode = "default" | "auto-edit" | "plan";
const RESTART_VALUE =
  /^([0-9a-f]{32})(?:\.(default|auto-edit|plan))?(?::(\d{1,12}(?:\.\d{1,20})?))?$/u;
/** An older note is not used any more. */
const NOTE_MAX_AGE_MS = 10 * 60 * 1000;

export interface RestartNote {
  readonly sessionId: string;
  readonly fromVersion: string;
  /** Full access was turned on inside the chat, not at launch, so the new chat starts without it and says so. */
  readonly fullAccessEnded?: boolean;
  /** Another window saved newer turns in this chat, and the new chat starts from those. */
  readonly changedElsewhere?: boolean;
  /** The permission mode of the chat it comes from; absent when the launch arguments and settings already say it. */
  readonly mode?: RestartMode;
  /** US dollars the hard spend cap had counted; absent without a cap. */
  readonly spentUsd?: number;
}

function noteDir(env: NodeJS.ProcessEnv): string {
  return path.join(connectHomeDir(env), "restart");
}

/** Write a note and return its name. Throws when it cannot be written: the chat then stays open. */
export function writeRestartNote(env: NodeJS.ProcessEnv, note: RestartNote): string {
  const dir = noteDir(env);
  const name = randomBytes(16).toString("hex");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(dir, name), JSON.stringify(note), { mode: 0o600 });
  return name;
}

/** Read and delete the note this process was started with; undefined for every other start. */
export function readRestartNote(
  env: NodeJS.ProcessEnv,
  now: number = Date.now(),
): RestartNote | undefined {
  const value = env[CHAT_RESTART_ENV];
  if (value === undefined) {
    forgetOldNotes(noteDir(env), now);
    return undefined;
  }
  delete env[CHAT_RESTART_ENV];
  delete process.env[CHAT_RESTART_ENV]; // `env` may be a copy
  const [, name, mode, spent] = regExpExec(RESTART_VALUE, value) ?? [];
  if (name === undefined) return undefined;
  const dir = noteDir(env);
  try {
    const file = path.join(dir, name);
    const stat = lstatSync(file);
    const usable =
      stat.isFile() &&
      (process.getuid === undefined || stat.uid === process.getuid()) &&
      now - stat.mtimeMs < NOTE_MAX_AGE_MS;
    const note: unknown = usable ? JSON.parse(readFileSync(file, "utf8")) : undefined;
    rmSync(file, { force: true });
    forgetOldNotes(dir, now);
    const sessionId = ownField(note, "sessionId");
    const fromVersion = ownField(note, "fromVersion");
    if (typeof sessionId !== "string" || typeof fromVersion !== "string") return undefined;
    return {
      sessionId,
      fromVersion,
      ...(ownField(note, "fullAccessEnded") === true ? { fullAccessEnded: true } : {}),
      ...(ownField(note, "changedElsewhere") === true ? { changedElsewhere: true } : {}),
      ...(mode !== undefined ? { mode: mode as RestartMode } : {}),
      ...(spent !== undefined ? { spentUsd: Number(spent) } : {}),
    };
  } catch {
    return undefined;
  }
}

function forgetOldNotes(dir: string, now: number): void {
  try {
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name);
      if (regExpTest(NOTE_NAME, name) && now - lstatSync(file).mtimeMs > NOTE_MAX_AGE_MS)
        rmSync(file, { force: true });
    }
  } catch {
    // no folder: nothing was ever left; or a file another chat has just removed
  }
}

/** The variable's value for the new process. The money is rounded up, so many restarts never gain a call. */
export function restartValue(
  name: string,
  mode: RestartMode | undefined,
  spentUsd?: number,
): string {
  const spent = spentUsd === undefined ? "" : `:${(Math.ceil(spentUsd * 1e9) / 1e9).toFixed(9)}`;
  return `${name}${mode === undefined ? "" : `.${mode}`}${spent}`;
}

let restarted: RestartNote | undefined;
let read = false;

/** The note of this process, read once: several parts of the launch need it. */
export function restartedChat(env: NodeJS.ProcessEnv = process.env): RestartNote | undefined {
  if (!read || env[CHAT_RESTART_ENV] !== undefined) {
    restarted = readRestartNote(env);
    read = true;
  }
  return restarted;
}

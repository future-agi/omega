/**
 * other-folder-chats.ts: the chats a person had in other folders, for the list of chats.
 *
 * A chat is saved in its folder, so a list in another folder does not know of it. The folders are those that a chat was
 * started in (live-sessions.ts) and those of the person's own trust log, but none to which the person said no. Their chats are
 * only looked at: nothing is written, made or moved in a folder, and what stands in the list goes to no model.
 *
 * Opening one is a normal start of Omega in that folder, as `omega chat --session <id>` there. So the folder's own question
 * about trust comes there, and a chat that ran on a model of this computer stays with it. Of the open chat only a stricter
 * permission level goes along: no permission, no provider, and none of the flags that it was started with.
 */
import { realpathSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { printableName } from "../consent-text.js";
import { argumentToCopy } from "../copy-line.js";
import { regExpTest } from "../own-fields.js";
import { resolveProjectId } from "./agent-runtime.js";
import { ownProfileEnvironment } from "./cd-profile.js";
import { requestChatRelaunch } from "./chat-relaunch.js";
import { loadChatConfig, readChatConfigScopes } from "./config.js";
import {
  directoriesInTrustLog,
  directoriesWithNo,
  resolveDirectoryTrust,
} from "./directory-trust.js";
import { farNamesOf } from "./far-folder.js";
import { listLiveSessions, notedChatFolders } from "./live-sessions.js";
import type { ChatPermissionMode } from "./operator-state.js";
import { placeElsewhere } from "./other-computer.js";
import {
  chatSessionSummaries,
  chatSessionSummariesFromIndex,
  resolveSessionStorePath,
  type ChatSessionSummary,
  type OtherFolderChat,
} from "./session-controls.js";
import { peekChatSessionList } from "./session-store-v2.js";
import { orderResumableSessions } from "./session-switch.js";
import { LEGACY_CHAT_STATE_DIR_ENV, withConfiguredChatStateDirectory } from "./state-directory.js";
import type { ChatCommandIo } from "./types.js";
import { hasFlag } from "./utils.js";

const FOLDERS_AT_MOST = 100;
const CHATS_AT_MOST = 200;
/** A name that can stand behind `--session` and is no flag itself: it comes from a file in that folder. */
const CHAT_ID = /^[A-Za-z0-9][\w.:-]{0,199}$/u;

/** How the screen is drawn: these go along. */
const DRAWING = ["--fullscreen", "--plain"];
/**
 * What a start in the other folder does without and nobody misses: which chat, which folder and which model this one was
 * started with, and what allowed it more. Any other flag, also one that comes later, may hold something back that the
 * person counts on, so with it the other chat is not opened from here.
 */
const LEFT_BEHIND = [
  "--session",
  "--continue",
  "--resume",
  "--backend",
  "--model",
  "--tui",
  "--workspace",
  "--worktree",
  "--from",
  "--branch",
  "--yolo",
  "--full-access",
  "--dangerously-allow-all-tools",
  "--trust-directory",
  "--no-onboarding",
  "--onboarding",
  "--getstarted",
];
/** From the strictest to the loosest. */
const MODES: readonly ChatPermissionMode[] = ["plan", "default", "auto-edit", "full-access"];

/** All folders together get this long, and one alone gets this long: the list of the open folder waits for them. */
const LOOK_MS = 1_500;
const LOOK_AT_ONE_MS = 400;
/**
 * The looks that still wait for a disk that sleeps or a share that does not answer. Node has four threads for files, and the
 * chat needs them too: with two that wait nobody looks further, and no second list begins to look.
 */
const waiting = new Set<Promise<unknown>>();
const WAITING_AT_MOST = 2;

/**
 * One folder after the other, the last used first. What another folder holds, or how long its disk takes, never takes away
 * the list of the open one: a folder that is slow, gone or damaged is only missing.
 */
export async function otherFolderChats(input: {
  readonly workspaceRoot: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<readonly OtherFolderChat[]> {
  const env = personsEnv({}, input.env);
  // One store for every folder: the list of this one already has them all.
  if (env[LEGACY_CHAT_STATE_DIR_ENV] !== undefined || waiting.size > 0) return [];
  const { stateDir } = loadChatConfig(input.workspaceRoot, env); // only the person's own settings name it: one for all folders
  const refused = directoriesWithNo(env);
  const seen = new Set([realFolder(input.workspaceRoot)]);
  const found: { readonly folder: string; readonly chats: readonly ChatSessionSummary[] }[] = [];
  const until = Date.now() + LOOK_MS;
  for (const folder of new Set([
    ...notedChatFolders(env),
    ...[...directoriesInTrustLog(env)].reverse(),
  ])) {
    const left = Math.min(until - Date.now(), LOOK_AT_ONE_MS);
    if (left <= 0 || waiting.size >= WAITING_AT_MOST || seen.size > FOLDERS_AT_MOST) break;
    if (refused.has(folder) || !path.isAbsolute(folder) || placeElsewhere(folder) !== undefined)
      continue;
    const look = (async () => {
      if (!(await stat(folder)).isDirectory()) return undefined;
      const real = await realpath(folder);
      if (seen.has(real) || refused.has(real) || farNamesOf(real).length > 0) return undefined;
      seen.add(real);
      return { folder: real, chats: await chatsOf(real, env, stateDir) };
    })().catch(() => undefined);
    const answer = await inTime(look, left);
    if (answer === LATE) {
      waiting.add(look);
      void look.then(() => waiting.delete(look));
    } else if (answer !== undefined && answer.chats.length > 0) found.push(answer);
  }
  const names = shortFolderNames(found.map(({ folder }) => folder));
  const chats = found.flatMap(({ folder, chats: its }, index) =>
    its.map((chat): OtherFolderChat => ({ ...chat, folder, folderName: names[index]! })),
  );
  return orderResumableSessions(chats).slice(0, CHATS_AT_MOST);
}

const LATE = Symbol("late");
/** What `work` gives, or `LATE` when it takes longer. It goes on then: a read of a disk cannot be stopped. */
async function inTime<T>(work: Promise<T>, ms: number): Promise<T | typeof LATE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(() => resolve(LATE), ms);
  });
  return await Promise.race([work, late]).finally(() => clearTimeout(timer));
}

async function chatsOf(
  folder: string,
  env: NodeJS.ProcessEnv,
  stateDir: string | undefined,
): Promise<readonly ChatSessionSummary[]> {
  const there = withConfiguredChatStateDirectory({ env }, folder, stateDir).env ?? env;
  const { entries, records } = await peekChatSessionList(
    resolveSessionStorePath([], folder, there),
  );
  const project = resolveProjectId([], folder);
  const chats =
    entries !== undefined
      ? chatSessionSummariesFromIndex(entries, project, "")
      : chatSessionSummaries(records, project, "");
  return chats.filter(({ id }) => regExpTest(CHAT_ID, id));
}

/**
 * The person's own environment: without the profile that the project of this chat chose, and without the state folder of this
 * project, which chat-command.ts writes into it when the settings name one.
 */
function personsEnv(io: Pick<ChatCommandIo, "profile">, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const own = { ...ownProfileEnvironment(io, env) };
  if (process.env[LEGACY_CHAT_STATE_DIR_ENV] === undefined) delete own[LEGACY_CHAT_STATE_DIR_ENV];
  return own;
}

/** A folder that is there, on this computer, and to which nobody said no. For the one that is opened: its disk has answered. */
function mayBeOpened(folder: string, env: NodeJS.ProcessEnv): boolean {
  try {
    if (!path.isAbsolute(folder) || placeElsewhere(folder) !== undefined) return false;
    if (!statSync(folder).isDirectory() || farNamesOf(folder).length > 0) return false;
    return resolveDirectoryTrust({ workspaceRoot: folder, env }).decision !== "reduced";
  } catch {
    return false;
  }
}

function realFolder(folder: string): string {
  try {
    return realpathSync(folder);
  } catch {
    return path.resolve(folder);
  }
}

/** The last part of each path, and as many parts before it as it takes to tell two apart. */
export function shortFolderNames(folders: readonly string[]): readonly string[] {
  const parts = folders.map((folder) => folder.split(/[\\/]/u).filter((part) => part.length > 0));
  return parts.map((own, index) => {
    for (let count = 1; count < own.length; count += 1) {
      const name = own.slice(-count).join("/");
      if (parts.every((other, at) => at === index || other.slice(-count).join("/") !== name))
        return printableName(name);
    }
    return printableName(folders[index]!);
  });
}

/** The folder as a person writes it: `~/work/shop`. */
export function folderInWords(folder: string, home: string = homedir()): string {
  const below = path.relative(home, folder);
  if (below === "") return "~";
  return printableName(
    below.startsWith("..") || path.isAbsolute(below)
      ? folder
      : `~/${below.split(path.sep).join("/")}`,
  );
}

/** The arguments of the start in that folder. Who opens an old chat needs no first-run setup. Exported for tests. */
export function otherFolderArgs(
  launchArgs: readonly string[],
  sessionId: string,
): readonly string[] {
  return [
    ...DRAWING.filter((flag) => hasFlag(launchArgs, flag)),
    "--no-onboarding",
    "--session",
    sessionId,
  ];
}

/** The first flag of this chat that may hold something back which a start without it would allow. */
export function flagThatHoldsBack(launchArgs: readonly string[]): string | undefined {
  return launchArgs
    .filter((arg) => arg.startsWith("--"))
    .map((arg) => arg.split("=")[0]!)
    .find((flag) => !DRAWING.includes(flag) && !LEFT_BEHIND.includes(flag));
}

/** The level of now, when a start in that folder would begin with a looser one. */
export function stricterLevel(
  now: ChatPermissionMode,
  start: ChatPermissionMode = "default",
): Exclude<ChatPermissionMode, "full-access"> | undefined {
  return now !== "full-access" && MODES.indexOf(now) < MODES.indexOf(start) ? now : undefined;
}

/**
 * Asks for the start of that chat in its folder, once this one has ended. Gives the reason when it cannot be opened: then
 * nothing was asked for, and this chat stays open.
 */
export async function openChatInItsFolder(input: {
  readonly chat: Pick<OtherFolderChat, "id" | "folder">;
  readonly launchArgs: readonly string[];
  readonly io: Pick<ChatCommandIo, "profile">;
  readonly env: NodeJS.ProcessEnv;
  readonly mode: ChatPermissionMode;
}): Promise<string | undefined> {
  const { chat, launchArgs, mode } = input;
  const env = personsEnv(input.io, input.env);
  const where = folderInWords(chat.folder);
  const looks = await inTime(
    stat(chat.folder).catch(() => undefined),
    LOOK_MS,
  );
  if (looks === undefined || looks === LATE || !mayBeOpened(chat.folder, env))
    return `${where} cannot be opened any more. This chat stays open.`;
  if (
    !(
      await chatsOf(chat.folder, env, loadChatConfig(chat.folder, env).stateDir).catch(() => [])
    ).some(({ id }) => id === chat.id)
  )
    return `That chat is no longer in ${where}. This chat stays open.`;
  const held = flagThatHoldsBack(launchArgs);
  if (held !== undefined)
    return `This chat was started with ${held}, and that does not go along. Open the other one from its folder: cd ${argumentToCopy(chat.folder) ?? "FOLDER"}, then omega chat --session ${argumentToCopy(chat.id) ?? "SESSION"}`;
  const place = realFolder(chat.folder);
  if (
    listLiveSessions({ env, prune: false }).some(
      (live) => live.sessionId === chat.id && realFolder(live.workspace) === place,
    )
  )
    return `That chat is open in another window. This chat stays open.`;
  const level = stricterLevel(mode, readChatConfigScopes(chat.folder, env).config.permissionMode);
  requestChatRelaunch({
    args: otherFolderArgs(launchArgs, chat.id),
    cwd: chat.folder,
    env,
    ...(level !== undefined ? { carried: { mode: level } } : {}),
    note: `Omega works in ${where} now.${level === undefined ? "" : " It keeps the stricter level of the chat you came from."}`,
  });
  return undefined;
}

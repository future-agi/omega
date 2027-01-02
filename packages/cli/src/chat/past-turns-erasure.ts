/**
 * What an erase of a remembered fact takes beside the memory file, the same for `/forget` and `omega memory delete --erase`: the
 * records of the project's past turns that have the fact in their words (trajectory-erasure.ts). After it every file is read
 * again, and what can still have the fact is named. Only then is the erase called clean.
 *
 * A turn of the same person in another folder stays, as another project can have been told the same. No chat is given it.
 */
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import type { JsonObject } from "@omega/core";
import { chatWordsLeftFields, chatWordsLeftText, findChatWordsLeft } from "../chat-words-left.js";
import { maskEchoedValue } from "../environment-variable-name.js";
import { ownField } from "../own-fields.js";
import { loadChatConfig } from "./config.js";
import { lineNumbers } from "./damaged-lines.js";
import { forgetTurns, type NamesTurn } from "./deleted-chat-turns.js";
import {
  defaultTrajectDbStorePath,
  trajectoryServerAddress,
  trajectoryUserId,
} from "./trajectdb-bridge.js";
import {
  findTurnsWithFacts,
  type TakenRow,
  type TurnsWithFacts,
  type UnreadFactFile,
} from "./trajectory-erasure.js";

/** Where the past turns that go with a memory are. */
export interface PlacesOfTurns {
  /** The person as the memory names them; undefined for a chat without a user. */
  readonly userId: string | undefined;
  /** The folder the memory is of; undefined when it is not known. */
  readonly workspaceRoot: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  /** Files with records of past turns, besides the default ones. */
  readonly files: readonly string[];
  /** The TrajectDB servers that can have copies. */
  readonly servers?: () => readonly string[];
}

export interface TurnsFound {
  /** How many turns an erase takes out of the files. */
  readonly goes: number;
  /** How many more a chat can be given now. They stay in their files, and no chat is given them after the erase. */
  readonly stays: number;
}

export interface PastTurnsErased {
  /** How many turns are gone from the files. */
  readonly erased: number;
  /** The turns that stay in their files, and that no chat is given from now on. */
  readonly keptOut: readonly string[];
  /** The rows that are gone and that a chat could be given before: what an undo puts back. */
  readonly taken: readonly TakenRow[];
  /** How many turns of this project still have the fact, or can still be given to a chat. */
  readonly left: number;
  /** Why some are left. */
  readonly failed?: string;
  /** What can still have the fact, one line for each. */
  readonly lines: readonly string[];
  /** The same for a `--json` answer. */
  readonly fields: JsonObject;
  /** Every file was read again, and no turn of this project has the fact any more. */
  readonly isClean: boolean;
}

/** The places for the memory file `storePath` and the facts of `userId`. */
export function placesOfStore(storePath: string, userId: string | undefined): PlacesOfTurns {
  const env = process.env,
    workspaceRoot = projectOfMemory(storePath);
  let set: ReturnType<typeof loadChatConfig>["trajectdb"];
  try {
    set = loadChatConfig(workspaceRoot ?? process.cwd(), env).trajectdb;
  } catch {
    // a config that cannot be read names no file
  }
  const [file, url] =
    set === undefined ? [undefined, undefined] : [ownField(set, "storePath"), ownField(set, "url")];
  const server = trajectoryServerAddress(env["OMEGA_TRAJECTDB_URL"] ?? env["TRAJECTDB_URL"] ?? url);
  return {
    userId,
    workspaceRoot,
    env,
    files: [
      path.join(path.dirname(path.resolve(storePath)), "trajectories.jsonl"),
      ...(file === undefined ? [] : [file]),
    ],
    servers: () => (server === undefined ? [] : [server]),
  };
}

/** The folder whose memory is in `storePath`; undefined when that is another folder's state that lies outside of it (OMEGA_STATE_DIR). */
export function projectOfMemory(storePath: string): string | undefined {
  const place = path.dirname(path.resolve(storePath)),
    inProject = /^(.+)[\\/]\.omega$/su.exec(place)?.[1];
  if (inProject !== undefined) return inProject;
  const own = createHash("sha256").update(process.cwd()).digest("hex").slice(0, 16),
    key = /[\\/]projects[\\/]([0-9a-f]{16})$/u.exec(place)?.[1];
  return key === undefined || key === own ? process.cwd() : undefined;
}

const find = (places: PlacesOfTurns, isTurn: NamesTurn): TurnsWithFacts =>
  findTurnsWithFacts([{ userId: places.userId, isTurn }], {
    workspaceRoot: places.workspaceRoot,
    env: places.env,
    files: places.files,
    goesAnyway: () => false,
  });

/** The files of {@link find}, and the turns there that are of the same person in whichever folder. */
function ofPerson(
  { userId, env, files }: PlacesOfTurns,
  isTurn: NamesTurn,
): readonly [readonly string[], NamesTurn] {
  const id = userId === undefined ? undefined : trajectoryUserId(userId);
  return [
    [
      defaultTrajectDbStorePath(env),
      ...files,
      ...(id === undefined ? [] : [defaultTrajectDbStorePath(env, id)]),
    ],
    (turn) => ownField(turn, "userId") === id && isTurn(turn),
  ];
}

/** Only looks. */
export function lookForPastTurns(places: PlacesOfTurns, isTurn: NamesTurn): TurnsFound {
  const { ids } = find(places, isTurn);
  const stays = forgetTurns(...ofPerson(places, isTurn), true).filter((id) => !ids.has(id));
  return { goes: ids.size, stays: stays.length };
}

/**
 * Takes the turns that `isTurn` names out of the files of past turns, keeps those that stay out of every chat, and reads all of it
 * again. Never throws. `facts` are the erased texts: the prompt history is searched for them.
 */
export function erasePastTurns(
  places: PlacesOfTurns,
  isTurn: NamesTurn,
  facts: readonly string[],
): PastTurnsErased {
  const [files, isIts] = ofPerson(places, isTurn),
    given = new Set(forgetTurns(files, isIts, true)),
    done = find(places, isTurn).erase();
  let notMarked: string | undefined;
  try {
    forgetTurns(files, isIts);
  } catch (error) {
    notMarked = error instanceof Error ? error.message : String(error);
  }
  const now = find(places, isTurn),
    stillGiven = forgetTurns(files, isIts, true),
    left = new Set([...now.ids, ...stillGiven]),
    gone = new Set(done.ids.filter((id) => !left.has(id))),
    keptOut = [...given].filter((id) => !gone.has(id) && !left.has(id)),
    unread = onceEach([...done.failed, ...now.unread]);
  const why = [
    ...new Set(unread.map(({ code }) => code)),
    ...(notMarked === undefined ? [] : [notMarked]),
  ];
  const scrubScope = confirmedForgetPromptScrub.getStore();
  if (scrubScope !== undefined && facts.length > 0) {
    scrubInputHistoryFile(tuiInputHistoryFilePath(places.env), facts, scrubScope.query);
  }
  const words = findChatWordsLeft({
    sessions: [],
    typed: [],
    remembered: facts,
    workspaceRoot: places.workspaceRoot,
    env: places.env,
    files: [],
  });
  const typed = chatWordsLeftText(words, shownPath),
    servers = gone.size === 0 ? [] : (places.servers?.() ?? []);
  return {
    erased: gone.size,
    keptOut,
    taken: (done.taken ?? []).filter(({ id }) => given.has(id) && gone.has(id)),
    left: left.size,
    ...(left.size > 0 ? { failed: why.join(", ") || "the file could not be changed" } : {}),
    lines: [
      ...unread.map(
        ({ file, code, lines }) =>
          `The records of past turns in ${shownPath(file)} may still have it (${lines === undefined ? code : `damaged: ${lineNumbers(lines)}`}).`,
      ),
      ...(now.unsure === 0
        ? []
        : [
            `${countWords(now.unsure)} with it ${now.unsure === 1 ? "stays" : "stay"}: nobody can tell of which folder or person.`,
          ]),
      ...(now.elsewhere === now.unsure
        ? []
        : [
            `${countWords(now.elsewhere - now.unsure)} with the same words ${now.elsewhere - now.unsure === 1 ? "stays" : "stay"}: of another folder. No chat is given ${now.elsewhere - now.unsure === 1 ? "it" : "them"}.`,
          ]),
      ...(typed === undefined ? [] : [`Not erased here: ${typed}`]),
      ...(servers.length === 0
        ? []
        : [
            `Copies may be on the TrajectDB server at ${servers.map(shownPath).join(", ")}. No chat here is given them; only whoever runs it can remove them.`,
          ]),
    ],
    fields: {
      ...(done.erased + now.matched === 0
        ? {}
        : {
            trajectoriesMatched: done.erased + now.matched,
            trajectoriesErased: done.erased,
          }),
      ...(now.elsewhere === 0 ? {} : { trajectoriesElsewhere: now.elsewhere }),
      ...(unread.length === 0
        ? {}
        : {
            trajectoryFilesFailed: unread.map(({ file, code, lines }) => ({
              ...{ file, code },
              ...(lines === undefined ? {} : { lines: [...lines] }),
            })),
          }),
      ...chatWordsLeftFields(words),
      ...(servers.length === 0 ? {} : { trajectoryServers: [...servers] }),
    },
    isClean: left.size === 0 && now.unsure === 0 && unread.length === 0 && notMarked === undefined,
  };
}

/** Each file with each trouble once. */
function onceEach(failed: readonly UnreadFactFile[]): readonly UnreadFactFile[] {
  return [...new Map(failed.map((one) => [JSON.stringify([one.file, one.code]), one])).values()];
}

const countWords = (count: number): string =>
  count === 1 ? "1 record of a past turn" : `${count} records of past turns`;

/** A path as a line may show it. */
export function shownPath(file: string): string {
  const home = homedir();
  return maskEchoedValue(home.length > 1 ? file.split(home).join("~") : file);
}

import { AsyncLocalStorage } from "node:async_hooks";
import { scrubInputHistoryFile, tuiInputHistoryFilePath } from "./tui/input-history-store.js";

const confirmedForgetPromptScrub = new AsyncLocalStorage<{ readonly query?: string }>();

/**
 * Run a confirmed `/forget` erasure step with persistent input-history scrubbing enabled so
 * `~/.omega/chat-input-history.jsonl` retains zero plaintext bytes of erased facts or the
 * matching `/forget` command.
 */
export function withConfirmedForgetPromptScrub<T>(query: string | undefined, fn: () => T): T {
  return confirmedForgetPromptScrub.run(query !== undefined ? { query } : {}, fn);
}

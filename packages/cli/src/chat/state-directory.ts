import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  statSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { slashToken } from "../chat-slash-registry.js";
import { chatsPlace, filesOf } from "./chats-place.js";
import {
  chatSessionStoreV2Root,
  ChatSessionStoreV2,
  peekChatSessionRecords,
  type ChatSessionImport,
} from "./session-store-v2.js";
import type { ChatCommandIo } from "./types.js";
import { printableLine } from "./terminal-text-sanitizer.js";
import { savedToolOutputFiles, TOOL_OUTPUT_DIRECTORY } from "./tui/tool-output-artifacts.js";
import { writeOut } from "./utils.js";
import {
  behindLink,
  chatMemoryWay,
  closedMemoryNotice,
  dreamScheduleHeld,
  dreamScheduleNotice,
  foreignMemoryNotice,
  memoryEncryptionHoldNotice,
  memoryPlace,
} from "../project-data-gate.js";
import { sealedKeyId } from "../own-memory-keys.js";

/** The state directory used by chat stores when state is not kept in the project. */
export const CHAT_STATE_DIR_ENV = "OMEGA_STATE_DIR";
/** Kept for compatibility with the short-lived pre-release state-dir switch. */
export const LEGACY_CHAT_STATE_DIR_ENV = "OMEGA_CHAT_STATE_DIR";

export interface ChatStateLocation {
  readonly directory: string;
  readonly source: "workspace" | "legacy-env" | "env" | "config";
  readonly projectKey?: string;
  /** Set when a configured directory was refused (for example a relative path) and another source won. */
  readonly warning?: string;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

function projectKey(workspaceRoot: string): string {
  // A non-cryptographic identifier digest, not a security boundary: it names the project's state directory.
  return createHash("sha256").update(path.resolve(workspaceRoot)).digest("hex").slice(0, 16);
}

/**
 * A configured state directory as an absolute path: a leading `~` is the home directory. A relative
 * value would land under whatever directory omega started in (often the repository, outside the
 * ignored `.omega`), so it is refused rather than resolved.
 */
function absoluteStateDirectory(value: string): string | undefined {
  const expanded =
    value === "~"
      ? homedir()
      : /^~[\\/]/u.test(value)
        ? path.join(homedir(), value.slice(2))
        : value;
  return path.isAbsolute(expanded) ? path.resolve(expanded) : undefined;
}

/**
 * Resolve the directory containing the chat's per-project stores, in this order: `OMEGA_CHAT_STATE_DIR`
 * (a direct directory, kept for backwards compatibility), `OMEGA_STATE_DIR`, then the user config's
 * `chat.stateDir`; both of the last two are roots and get a stable project key so two projects never
 * share a transcript. With none of them, state stays in the workspace `.omega`. XDG_STATE_HOME alone
 * never moves it: many setups export it, and moving state there would hide existing history.
 */
export function resolveChatStateLocation(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  configuredStateDir?: string,
): ChatStateLocation {
  const refused: string[] = [];
  const choose = (label: string, value: string | undefined): string | undefined => {
    const raw = nonEmpty(value);
    if (raw === undefined) return undefined;
    const directory = absoluteStateDirectory(raw);
    if (directory === undefined) refused.push(`${label} "${raw}"`);
    return directory;
  };
  const withWarning = (location: ChatStateLocation): ChatStateLocation =>
    refused.length === 0
      ? location
      : {
          ...location,
          warning: `ignored relative state directory ${refused.join(", ")}; use an absolute path or ~/…`,
        };
  const legacy = choose(LEGACY_CHAT_STATE_DIR_ENV, env[LEGACY_CHAT_STATE_DIR_ENV]);
  if (legacy !== undefined) return withWarning({ directory: legacy, source: "legacy-env" });
  const fromEnv = choose(CHAT_STATE_DIR_ENV, env[CHAT_STATE_DIR_ENV]);
  const root = fromEnv ?? choose("chat.stateDir", configuredStateDir);
  if (root !== undefined) {
    const key = projectKey(workspaceRoot);
    const source = fromEnv !== undefined ? "env" : "config";
    return withWarning({ directory: path.join(root, "projects", key), source, projectKey: key });
  }
  return withWarning({
    directory: path.join(path.resolve(workspaceRoot), ".omega"),
    source: "workspace",
  });
}

export function resolveChatStateDirectory(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  configuredStateDir?: string,
): string {
  return resolveChatStateLocation(workspaceRoot, env, configuredStateDir).directory;
}

/**
 * Make a user-configured state directory visible to old path consumers that only accept an env. It goes
 * through {@link resolveChatStateLocation}, so the stores and `/status` or `/state` agree on one path.
 * The returned object is safe for injected test IO and never mutates process.env.
 */
export function withConfiguredChatStateDirectory<T extends { readonly env?: NodeJS.ProcessEnv }>(
  io: T,
  workspaceRoot: string,
  configuredStateDir?: string,
): T {
  const baseEnv = io.env ?? process.env;
  const location = resolveChatStateLocation(workspaceRoot, baseEnv, configuredStateDir);
  if (location.source !== "config") return io;
  return { ...io, env: { ...baseEnv, [LEGACY_CHAT_STATE_DIR_ENV]: location.directory } };
}

const SHAREABLE_TOP_LEVEL = new Set([
  ".gitignore",
  "team-policy.md",
  "skills",
  "slash-commands",
  "first-run.json",
  "first-run-evidence.json",
  "framework",
]);

function shouldCopyEntry(name: string, parentName: string): boolean {
  if (parentName !== "agents") return !SHAREABLE_TOP_LEVEL.has(name);
  // Agent definitions are authored project files. Runtime subdirectories below agents are state.
  return !name.endsWith(".json") && !name.endsWith(".md");
}

/**
 * `name` as a disk reads it that does not tell capitals apart (macOS and Windows by default): `Chat-Memory.json` is the chat's memory there. Such a disk
 * can also take the long s for an s, and pass over characters that are not shown.
 */
function plainName(name: string): string {
  return name
    .normalize("NFC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .toUpperCase()
    .toLowerCase();
}

/** Whether `source` has a name that is Omega's on such a disk only, and this disk tells the two apart: Omega does not open it here, and would where it is copied to. */
function isOddlyNamed(source: string): boolean {
  const usual = path.join(path.dirname(source), plainName(path.basename(source)));
  if (usual === source) return false;
  const [one, other] = [source, usual].map((file) =>
    lstatSync(file, { bigint: true, throwIfNoEntry: false }),
  );
  return one?.ino !== other?.ino || one?.dev !== other?.dev;
}

/** The memory files Omega opens by themselves; any other is known by its key or by how it is sealed. */
const MEMORY_FILES = new Set(["chat-memory.json", "memory.json"]);

/** The memory file that `source` is or lies beside, as its key and the list of its erased records do. */
function memoryOf(source: string): string | undefined {
  const [usual, name] = [plainName(path.basename(source)), path.basename(source)].map(
    (one) => /^(.+?\.json)(?:\..+)?$/iu.exec(one)?.[1],
  );
  if (usual !== undefined && MEMORY_FILES.has(usual)) return path.join(path.dirname(source), usual);
  if (name === undefined) return undefined;
  const file = path.join(path.dirname(source), name);
  return existsSync(`${file}.key`) || sealedKeyId(file) !== undefined ? file : undefined;
}

/**
 * Why `file` is not this project's: a link that came with the project leads it outside, or one the person made leads into the `.omega` of another project. A
 * chat follows the second kind, but a copy would mix what two projects keep apart. A link of theirs to any other folder is followed.
 */
function ofOtherProject(file: string, env: NodeJS.ProcessEnv): string | undefined {
  const folders = memoryPlace(path.join(file, "any"), env)?.split(path.sep) ?? [];
  return (
    behindLink(file, env) ??
    (folders.some((name) => plainName(name) === ".omega") ? behindLink(file, env, true) : undefined)
  );
}

type MemoryFileHold = typeof import("../project-memory-store.js")["memoryFileHold"];

/**
 * Why a chat in this folder does not use the memory `file` now, asked as the chat asks it (createChatMemoryStore). In the state
 * folder nothing would hold it any more, so it is not copied then.
 */
function unusedMemory(
  file: string,
  memoryFileHold: MemoryFileHold,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const closed = closedMemoryNotice(file, env);
  if (closed !== undefined) return closed;
  const hold = memoryFileHold(file, env);
  if (hold === "came-with-project")
    return foreignMemoryNotice(file, "not-used", env, chatMemoryWay(file, env));
  return hold === "folder-not-trusted"
    ? memoryEncryptionHoldNotice(file, hold, "not-used", env)
    : ofOtherProject(file, env);
}

/** What one `/state move` did, and what it found about each memory file: one is copied with all that lies beside it, or not at all. */
interface StateCopy {
  readonly env: NodeJS.ProcessEnv;
  readonly memoryFileHold: MemoryFileHold;
  readonly copied: string[];
  readonly skipped: string[];
  readonly left: string[];
  readonly memories: Map<string, "copy" | "left" | "there">;
}

function memoryStanding(file: string, target: string, copy: StateCopy): "copy" | "left" | "there" {
  const known = copy.memories.get(file);
  if (known !== undefined) return known;
  const why = unusedMemory(file, copy.memoryFileHold, copy.env);
  if (why !== undefined) copy.left.push(why.replace(/^\[omega\] /u, "").replace(/\.$/u, ""));
  const there = [target, `${target}.key`].some((one) => existsSync(one));
  const standing = why !== undefined ? "left" : there ? "there" : "copy";
  copy.memories.set(file, standing);
  return standing;
}

function oddNameNotice(source: string): string {
  return `${source} is not spelled as Omega spells that name, so Omega does not use it here`;
}

/** Why `source` cannot be copied: a link that leads nowhere, or a file this user may not read. */
function cannotCopy(source: string): string | undefined {
  try {
    accessSync(source, constants.R_OK);
    return undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    return code === "ENOENT"
      ? `${source} is a link that leads nowhere`
      : `${source} cannot be read (${code})`;
  }
}

function copyStateEntry(source: string, target: string, parentName: string, copy: StateCopy): void {
  const { copied, skipped, left, env } = copy;
  const name = path.basename(source);
  if (!shouldCopyEntry(name, parentName)) return;
  const memory = memoryOf(source);
  if (memory !== undefined && MEMORY_FILES.has(path.basename(memory)) && isOddlyNamed(source)) {
    left.push(oddNameNotice(source));
    return;
  }
  const standing =
    memory === undefined
      ? "copy"
      : memoryStanding(memory, path.join(path.dirname(target), path.basename(memory)), copy);
  if (standing === "left") return;
  const why =
    ofOtherProject(source, env) ??
    (memory !== undefined &&
    plainName(name) === plainName(`${path.basename(memory)}.dream-schedule.json`) &&
    dreamScheduleHeld(memory, env)
      ? dreamScheduleNotice(memory, env)
          .replace(/^\[omega\] /u, "")
          .replace(/\.$/u, "")
      : undefined) ??
    cannotCopy(source);
  if (why !== undefined) {
    left.push(why);
    return;
  }
  if (standing === "there" || existsSync(target)) {
    skipped.push(path.relative(path.dirname(source), source));
    return;
  }
  const info = statSync(source);
  if (info.isDirectory()) {
    mkdirSync(target, { recursive: true, mode: 0o700 });
    for (const child of readdirSync(source)) {
      copyStateEntry(path.join(source, child), path.join(target, child), name, copy);
    }
    copied.push(path.relative(path.dirname(source), source));
    return;
  }
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  copyFileSync(source, target);
  copied.push(path.relative(path.dirname(source), source));
}

/** The store of the saved chats, as its old single file and as the folder beside it. Its chats are copied one by one. */
const CHAT_STORE = "chat-sessions.json";
const CHAT_STORE_NAMES = new Set([CHAT_STORE, path.basename(chatSessionStoreV2Root(CHAT_STORE))]);

/**
 * Copy the saved chats of `source` that the store in `target` does not have. The chat that asks for it has its own store there
 * already, so the folder is never copied as a whole.
 */
async function copyChats(
  source: string,
  target: string,
  left: string[],
  env: NodeJS.ProcessEnv,
): Promise<NonNullable<ChatStateMoveResult["chats"]>> {
  const own = path.join(source, CHAT_STORE);
  const store = chatsPlace(own, env);
  if (store !== own)
    left.push(
      [own, chatSessionStoreV2Root(own)].flatMap((file) => behindLink(file, env) ?? [])[0] ??
        `a link in ${chatSessionStoreV2Root(own)} leads outside this project`,
    );
  const shared =
    store === own ? filesOf(own).flatMap((file) => ofOtherProject(file, env) ?? [])[0] : undefined;
  if (shared !== undefined) left.push(shared);
  let unreadable = 0;
  const records =
    shared === undefined ? await peekChatSessionRecords(store, () => void (unreadable += 1)) : [];
  const added =
    records.length === 0
      ? { copied: [], present: 0, deleted: 0, sameName: [] }
      : await new ChatSessionStoreV2(chatsPlace(path.join(target, CHAT_STORE), env)).importRecords(
          records,
        );
  // A chat opens only the outputs beside its own store (restoredToolOutputMessages), and these files are not copied.
  const outputs = path.join(chatSessionStoreV2Root(store), TOOL_OUTPUT_DIRECTORY);
  const withOutputs = records.filter(
    (record) =>
      added.copied.includes(record.id) && savedToolOutputFiles(outputs, "", record).length > 0,
  ).length;
  return {
    ...added,
    copied: added.copied.length,
    unreadable,
    ...(withOutputs > 0 ? { withOutputs, outputs } : {}),
  };
}

export interface ChatStateMoveResult {
  readonly ok: boolean;
  readonly source: string;
  readonly target: string;
  readonly copied: readonly string[];
  /** Entries that stayed because `target` has one of that name. */
  readonly skipped: readonly string[];
  /** The saved chats; `unreadable` counts the files of chats that could not be read. Not there when the copy did not come to them. */
  readonly chats?: Omit<ChatSessionImport, "copied"> & {
    readonly copied: number;
    readonly unreadable: number;
    /** How many of the copied chats have long tool outputs, which stay in the folder `outputs`. */
    readonly withOutputs?: number;
    readonly outputs?: string;
  };
  /** Why each other entry was not copied: a memory that Omega does not use here, what a link brings from outside the project, what cannot be read. */
  readonly left?: readonly string[];
  readonly error?: string;
}

/** Copy private project state to the configured user-level location without deleting the source. */
export async function copyWorkspaceChatState(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  configuredStateDir?: string,
): Promise<ChatStateMoveResult> {
  const source = path.join(path.resolve(workspaceRoot), ".omega");
  const target = resolveChatStateDirectory(workspaceRoot, env, configuredStateDir);
  const copied: string[] = [];
  const skipped: string[] = [];
  const left: string[] = [];
  if (resolveChatStateLocation(workspaceRoot, env, configuredStateDir).source === "workspace") {
    return {
      ok: false,
      source,
      target,
      copied,
      skipped,
      error: "configure OMEGA_STATE_DIR or chat.stateDir first",
    };
  }
  if (target === source || target.startsWith(`${source}${path.sep}`)) {
    return {
      ok: false,
      source,
      target,
      copied,
      skipped,
      error: "the configured state directory is inside the project .omega directory",
    };
  }
  if (!existsSync(source) || !statSync(source).isDirectory()) {
    return { ok: true, source, target, copied, skipped };
  }
  try {
    mkdirSync(target, { recursive: true, mode: 0o700 });
    const { memoryFileHold } = await import("../project-memory-store.js");
    const copy: StateCopy = { env, memoryFileHold, copied, skipped, left, memories: new Map() };
    for (const name of readdirSync(source)) {
      if (CHAT_STORE_NAMES.has(plainName(name))) {
        if (isOddlyNamed(path.join(source, name)))
          left.push(oddNameNotice(path.join(source, name)));
        continue;
      }
      copyStateEntry(path.join(source, name), path.join(target, name), "", copy);
    }
    const chats = await copyChats(source, target, left, env);
    return {
      ok: true,
      source,
      target,
      copied,
      skipped,
      chats,
      ...(left.length > 0 ? { left } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      source,
      target,
      copied,
      skipped,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** The first few names, and how many more there are. */
function someNames(names: readonly string[]): string {
  const shown = names.slice(0, 5).join(", ");
  return names.length > 5 ? `${shown} and ${names.length - 5} more` : shown;
}

/** The answer of `/state move`: what was copied, and what was not and why. */
function stateMoveLines({
  source,
  target,
  copied,
  skipped,
  chats,
  left,
  error,
}: ChatStateMoveResult): string[] {
  const count = (many: number, one: string, more = `${one}s`): string =>
    `${many} ${many === 1 ? one : more}`;
  const done = [
    ...((chats?.copied ?? 0) > 0 ? [count(chats!.copied, "chat")] : []),
    ...(copied.length > 0
      ? [`${count(copied.length, "other entry", "other entries")} of the folder`]
      : []),
  ].join(" and ");
  if (error !== undefined)
    return [
      `State copy to ${target} failed: ${error}`,
      ...(done === "" ? [] : [`Copied before that: ${done}.`]),
    ];
  return [
    done === ""
      ? `Nothing was copied to ${target}.`
      : `Copied ${done} to ${target}. The originals stay in ${source}.`,
    ...((chats?.present ?? 0) > 0
      ? [`${count(chats!.present, "chat was", "chats were")} there already.`]
      : []),
    ...((chats?.sameName.length ?? 0) > 0
      ? [
          `Not copied, because another chat there has the same name: ${someNames(chats!.sameName)}. To open one, start omega chat without the state folder.`,
        ]
      : []),
    ...((chats?.deleted ?? 0) > 0
      ? [
          `${count(chats!.deleted, "chat was", "chats were")} not copied, because you deleted ${chats!.deleted === 1 ? "it" : "them"} there.`,
        ]
      : []),
    ...((chats?.unreadable ?? 0) > 0
      ? [
          `${count(chats!.unreadable, "chat file")} in ${source} could not be read and ${chats!.unreadable === 1 ? "was" : "were"} not copied.`,
        ]
      : []),
    ...(chats?.withOutputs !== undefined
      ? [
          `The long tool outputs of ${count(chats.withOutputs, "chat")} were not copied: there ${chats.withOutputs === 1 ? "it shows" : "they show"} only their beginning. The whole outputs stay in ${chats.outputs}. To read them, start omega chat without the state folder.`,
        ]
      : []),
    ...(left ?? []).slice(0, 5).map((reason) => `Not copied: ${reason}.`),
    ...((left?.length ?? 0) > 5
      ? [`${left!.length - 5} more entries were not copied. \`/state move --json\` names them all.`]
      : []),
    ...(skipped.length > 0
      ? [`Not copied, because the folder has its own: ${skipped.join(", ")}.`]
      : []),
  ];
}

export interface ChatStateSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly configuredStateDir?: string;
}

export function createStateSlashCommand<Ctx>(
  input: ChatStateSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/state",
    summary: "show or copy project chat state",
    source: "builtin",
    acceptsArgs: true,
    match: (line) => slashToken(line) === "/state",
    run: async (line) => {
      const args = line.trim().split(/\s+/u).slice(1);
      const json = input.json || args.includes("--json");
      const extras = args.filter((arg) => arg !== "--json");
      const location = resolveChatStateLocation(
        input.workspaceRoot,
        input.io.env ?? process.env,
        input.configuredStateDir,
      );
      if (extras.length > 1 || (extras.length === 1 && extras[0] !== "move")) {
        const error = {
          protocol: "omega-chat-command-error/v0",
          token: "/state",
          reason: "unexpected-arguments",
          args: extras.join(" "),
          valid: ["move", "--json"],
        };
        writeOut(
          input.io,
          json
            ? `${JSON.stringify({ commandError: error })}\n`
            : "  Command not run: /state accepts only `move` and `--json`.\n",
        );
        return;
      }
      if (extras[0] !== "move") {
        const record = {
          protocol: "omega-chat-state/v0",
          directory: location.directory,
          source: location.source,
          projectKey: location.projectKey,
          ...(location.warning !== undefined ? { warning: location.warning } : {}),
        };
        writeOut(
          input.io,
          json
            ? `${JSON.stringify({ state: record })}\n`
            : `\n  state: ${location.directory} (${location.source})${location.warning === undefined ? "" : `\n  ${location.warning}`}\n\n`,
        );
        return;
      }
      const result = await copyWorkspaceChatState(
        input.workspaceRoot,
        input.io.env ?? process.env,
        input.configuredStateDir,
      );
      const record = { protocol: "omega-chat-state-move/v0", ...result };
      writeOut(
        input.io,
        json
          ? `${JSON.stringify({ stateMove: record })}\n`
          : `\n${stateMoveLines(result)
              .map((text) => `  ${printableLine(text)}\n`)
              .join("")}\n`,
      );
    },
  };
}

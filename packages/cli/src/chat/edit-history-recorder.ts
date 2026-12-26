/**
 * edit-history-recorder.ts: what /undo and /redo can take back. It reads each file right before and right after one of
 * Omega's own file tools runs, so a change counts in every permission mode, and only when it happened. What a shell
 * command, another program or a background lane does is not in here.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { builtInToolCallName, type RuntimeMiddleware, type ToolResult } from "@omega/core";
import { ownField } from "../own-fields.js";
import { realExistingPrefix } from "./approval-write-scope.js";
import { NOT_IN_WORKSPACE, landsInWorkspace } from "./edit-undo-copy.js";
import { asksAsLane } from "./lane-approval-origin.js";
import { placeElsewhere } from "./other-computer.js";
import { OUTSIDE_FILE } from "./outside-files.js";
import { insideBackgroundLane } from "./reduced-run-stop.js";
import { SHELL_TOOL } from "./tui/red-green-shell.js";
import type { ChatEditDelta, ChatEditReply, ChatEditSide } from "./types.js";
import { textAndBytes } from "./utils.js";

let begun = 0;
/** A message of the person begins, or a command such as /save: /undo takes all its file changes back at once. */
export function beginReply(turn: number, asked: string, command = false): ChatEditReply {
  begun += 1;
  return { turn, asked, nth: begun, ...(command ? { command } : {}) };
}

const commandsRun = new WeakMap<ChatEditReply, string[]>();
/** The shell commands that ran for a message. /undo cannot take back what they did, so it says so. */
export const commandsOfReply = (reply: ChatEditReply | undefined): readonly string[] =>
  reply === undefined ? [] : (commandsRun.get(reply) ?? []);

export interface ChatEditHistory {
  /** Oldest first. */
  readonly undoStack: ChatEditDelta[];
  readonly redoStack: ChatEditDelta[];
  /** The answer that is running. All its changes carry this same object. */
  readonly reply: () => ChatEditReply;
}

/** What /undo keeps in memory at most, for all changes of a chat together; also the largest file it keeps. */
export const KEPT_MAX_BYTES = 64 * 1024 * 1024;
const NO_LONGER_KEPT =
  "its old content is no longer kept, because many or large changes came after it";
const UNREADABLE = "its content before the edit could not be read";
const CHANGED_MEANWHILE =
  "something else changed it while Omega did, or the change stopped halfway";

/** What is at a path. `other` is what /undo cannot hold, and why. */
export type FileNow =
  | { readonly kind: "none" }
  | { readonly kind: "file"; readonly bytes: Buffer; readonly mode: number }
  | { readonly kind: "other"; readonly why: string; readonly stamp: string };

/** `itself`: a link counts as a link. Otherwise it stands for the file it names. */
export function readNow(file: string, itself = false): FileNow {
  // A path on another computer is not looked at before a yes, also behind a link.
  if (placeElsewhere(itself ? path.dirname(file) : file) !== undefined)
    return { kind: "other", why: UNREADABLE, stamp: "" };
  let stat: BigIntStats;
  try {
    stat = lstatSync(file, { bigint: true });
  } catch (error) {
    if (isMissing(error)) return { kind: "none" };
    return { kind: "other", why: UNREADABLE, stamp: "" };
  }
  const other = (why: string): FileNow => ({
    kind: "other",
    why,
    stamp: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"),
  });
  try {
    if (stat.isSymbolicLink()) {
      if (itself) return other("it is a link");
      stat = statSync(file, { bigint: true });
    }
    if (stat.isDirectory()) return other("it is a folder");
    if (!stat.isFile()) return other("it is not a regular file");
    if (stat.size > BigInt(KEPT_MAX_BYTES)) return other("it is larger than 64 MB");
    return { kind: "file", bytes: readFileSync(file), mode: Number(stat.mode & 0o7777n) };
  } catch {
    return other(UNREADABLE);
  }
}

const isMissing = (error: unknown): boolean =>
  ["ENOENT", "ENOTDIR"].includes(String((error as NodeJS.ErrnoException).code));

/** Can /undo give this file back when Omega deletes it in the chat? */
export function undoKeepsDeletedFile(workspaceRoot: string, target: string): boolean {
  const file = path.resolve(workspaceRoot, target);
  try {
    return landsInWorkspace(workspaceRoot, file) && readNow(file, true).kind === "file";
  } catch {
    return false;
  }
}

/** Can /undo give this file back as it is now when Omega changes it in the chat? Not one that a link leads to, itself or on the way. */
export function undoKeepsChange(workspaceRoot: string, target: string): boolean {
  const file = path.resolve(workspaceRoot, target);
  try {
    const own = path.join(realpathSync.native(workspaceRoot), path.relative(workspaceRoot, file));
    if (!landsInWorkspace(workspaceRoot, file) || realExistingPrefix(file) !== own) return false;
    const stat = lstatSync(file, { throwIfNoEntry: false });
    return stat === undefined || (stat.isFile() && stat.size <= KEPT_MAX_BYTES);
  } catch {
    return false;
  }
}

/** For the card of a delete, or with `isChange` of a write or an edit. */
export const undoKeeps = (workspaceRoot: string, target: string, isChange = false): boolean =>
  (isChange ? undoKeepsChange : undoKeepsDeletedFile)(workspaceRoot, target);

/**
 * The file a path stands for now. `itself`: a link stands for itself, as it does for a delete and a move. Undefined for
 * a link that leads nowhere: a write through it makes the file it names.
 */
function realFile(file: string, itself: boolean): string | undefined {
  const elsewhere = placeElsewhere(itself ? path.dirname(file) : file); // by its text it lies in no workspace
  if (elsewhere !== undefined)
    return itself ? path.join(elsewhere, path.basename(file)) : elsewhere;
  try {
    if (itself && lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() === true)
      return path.join(realExistingPrefix(path.dirname(file))!, path.basename(file));
    return realExistingPrefix(file) ?? file;
  } catch {
    return undefined;
  }
}

/** One file can be named in two ways, by a link and by its own name. This is its own. */
export function fileOf(workspaceRoot: string, one: ChatEditSide): string {
  const file = path.resolve(workspaceRoot, one.path);
  return one.real ?? realFile(file, false) ?? file;
}

/** The name to tell a person: the one Omega used, or the file's own when that went through a link. */
export function shownName(workspaceRoot: string, one: ChatEditSide): string {
  const own = path.relative(realpathSync.native(workspaceRoot), fileOf(workspaceRoot, one));
  const used = path.relative(workspaceRoot, path.resolve(workspaceRoot, one.path));
  const name =
    own === used || own.startsWith("..") || path.isAbsolute(own) ? path.normalize(one.path) : own;
  // On Windows both of these write backslashes. The receipt names a file the same way on every system.
  return name.split(path.sep).join("/");
}

/** The files of a change: two for a move, else one. */
export const sidesOf = (edit: ChatEditDelta): readonly ChatEditSide[] =>
  edit.also === undefined ? [edit] : [edit, edit.also];

/**
 * The middleware that fills the history. `last` has to be the last in the runtime's list: its reads are then next to
 * the tool. `first` has to be the first: its `afterTool` then runs after the hooks that format a file Omega wrote, so
 * what they did belongs to the change.
 */
export function createEditHistoryMiddleware(options: {
  readonly workspaceRoot: string;
  readonly history: ChatEditHistory;
}): { readonly first: RuntimeMiddleware; readonly last: RuntimeMiddleware } {
  const { workspaceRoot, history } = options;
  let unsettled: { readonly callId: string | undefined; readonly edit: ChatEditDelta }[] = [];
  return {
    first: {
      name: "edit-history-settle",
      editsArguments: false,
      afterTool(result) {
        const its = unsettled.filter((entry) => entry.callId === result.id);
        if (its.length === 0) return;
        unsettled = unsettled.filter((entry) => !its.includes(entry));
        for (const { edit } of its) settle(history.undoStack, workspaceRoot, edit);
      },
    },
    last: {
      name: "edit-history-record",
      editsArguments: false,
      async wrapToolExecution(call, next, context) {
        const tool = ownField(context, "tool");
        const name =
          tool === undefined || insideBackgroundLane() || asksAsLane()
            ? undefined
            : builtInToolCallName({
                toolName: call.name,
                annotations: ownField(tool, "annotations"),
              });
        const targets = filesOfCall(name, call.arguments);
        const command = commandOfCall(name, call.arguments);
        if (command !== undefined) {
          const reply = history.reply();
          commandsRun.set(reply, [...commandsOfReply(reply), command]);
        }
        if (targets.length === 0) return await next();
        // A copy and a write go through a link; a delete and a move take the link.
        const itself =
          name === "file_delete" ||
          (name === "file_move" && field(call.arguments, "copy") !== true);
        const files = targets.map((target) => path.resolve(workspaceRoot, target));
        const read = (): FileNow[] => files.map((file) => readNow(file, itself));
        const reply = history.reply();
        const real = files.map((file) => realFile(file, itself));
        const before = read();
        let result: ToolResult | undefined;
        try {
          return (result = await next());
        } finally {
          // Also after a call that failed: it can have changed a file before it did.
          const sides = targets.map((target, at) => ({
            path: target,
            real: real[at] ?? realFile(files[at]!, itself) ?? files[at]!,
          }));
          const change = editOf(workspaceRoot, sides, before, read(), result, reply);
          if (change !== undefined) {
            const edit = name === "file_write" ? { ...change, written: true as const } : change;
            recordEdit(history, edit);
            unsettled = [
              ...unsettled.filter((entry) => entry.edit.reply === reply),
              { callId: call.id, edit },
            ];
          }
        }
      },
    },
  };
}

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? ownField(value, key) : undefined;

/** The line a shell tool runs, without its `bash -c`. */
function commandOfCall(tool: string | undefined, callArguments: unknown): string | undefined {
  if (tool === undefined || !SHELL_TOOL.test(tool)) return undefined;
  const command = field(callArguments, "command");
  const args = field(callArguments, "args");
  if (typeof command !== "string") return undefined;
  const words = Array.isArray(args) ? args.filter((word) => typeof word === "string") : [];
  return /(?:^|\/)(?:ba|z|da)?sh$/u.test(command) && /^-l?c$/u.test(words[0] ?? "")
    ? words[1]
    : [command, ...words].join(" ");
}

function filesOfCall(tool: string | undefined, callArguments: unknown): readonly string[] {
  const names =
    tool === "file_write" || tool === "edit_file" || tool === "file_delete"
      ? ["path"]
      : tool === "file_move"
        ? field(callArguments, "copy") === true
          ? ["to"]
          : ["from", "to"]
        : [];
  const files = names.map((name) => field(callArguments, name));
  return files.every((file): file is string => typeof file === "string" && file.length > 0)
    ? files
    : [];
}

function editOf(
  workspaceRoot: string,
  targets: readonly Pick<ChatEditSide, "path" | "real">[],
  before: readonly FileNow[],
  after: readonly FileNow[],
  result: ToolResult | undefined,
  reply: ChatEditReply,
): ChatEditDelta | undefined {
  const changed = targets.flatMap((_target, at) => (isSame(before[at]!, after[at]!) ? [] : [at]));
  if (changed.length === 0) return undefined;
  // The person said yes to exactly this file, and /undo takes back what Omega did with it.
  const outside = field(result?.content, OUTSIDE_FILE) === true;
  const why = changed.flatMap((at) => {
    const held = [before[at]!, after[at]!].find((now) => now.kind === "other");
    if (held?.kind === "other") return [held.why];
    return outside || landsInWorkspace(workspaceRoot, path.resolve(workspaceRoot, targets[at]!.path))
      ? []
      : [NOT_IN_WORKSPACE];
  })[0];
  // A move gives the new place the bytes the old one had. Other bytes there are somebody else's.
  const [from, to] = [before[0]!, after[1]];
  const expected =
    to?.kind === "file"
      ? from.kind === "file" && from.bytes.equals(to.bytes)
      : after[0]!.kind === "none" || isWhatTheToolReplaced(from, result);
  return editWith(
    changed.map((at) => ({
      ...side(targets[at]!, before[at]!, after[at]!),
      ...(outside ? { outside: true as const } : {}),
    })),
    reply,
    why !== undefined ? { cannotUndo: why } : expected ? {} : { doubt: CHANGED_MEANWHILE },
  );
}

const isSame = (one: FileNow, other: FileNow): boolean =>
  one.kind === "file" && other.kind === "file"
    ? one.bytes.equals(other.bytes)
    : one.kind === "other" && other.kind === "other"
      ? one.stamp === other.stamp
      : one.kind === other.kind;

/** The result of a write carries the hash of the content it replaced: of the bytes, or of their text. A failed call has none. */
function isWhatTheToolReplaced(before: FileNow, result: ToolResult | undefined): boolean {
  const previous = field(field(result?.content, "evidence"), "previousSha256");
  if (previous === undefined) return result?.ok === true && field(result.content, "ok") !== false;
  if (before.kind !== "file") return previous === null;
  return [before.bytes, before.bytes.toString("utf8")].some(
    (content) => createHash("sha256").update(content).digest("hex") === previous,
  );
}

const contentOf = (now: FileNow): { readonly text: string | null; readonly bytes?: Uint8Array } =>
  now.kind === "file" ? textAndBytes(now.bytes) : { text: null };

function side(
  name: Pick<ChatEditSide, "path" | "real">,
  before: FileNow,
  after: FileNow,
): ChatEditSide {
  const [was, is] = [contentOf(before), contentOf(after)];
  return {
    ...name,
    before: was.text,
    after: is.text,
    ...(was.bytes !== undefined ? { beforeBytes: was.bytes } : {}),
    ...(is.bytes !== undefined ? { afterBytes: is.bytes } : {}),
    ...(before.kind === "file" ? { beforeMode: before.mode } : {}),
    ...(after.kind === "file" ? { afterMode: after.mode } : {}),
  };
}

function editWith(
  sides: readonly ChatEditSide[],
  reply: ChatEditReply | undefined,
  limits: Pick<ChatEditDelta, "cannotUndo" | "doubt">,
): ChatEditDelta {
  const [main, also] =
    limits.cannotUndo === undefined
      ? sides
      : sides.map((one) => ({
          path: one.path,
          ...(one.real !== undefined ? { real: one.real } : {}),
          before: null,
          after: null,
        }));
  return {
    ...main!,
    ...(also !== undefined ? { also } : {}),
    ...(reply !== undefined ? { reply } : {}),
    ...limits,
  };
}

/** A new change ends what /redo could bring back. */
function recordEdit(
  { undoStack, redoStack }: Pick<ChatEditHistory, "undoStack" | "redoStack">,
  edit: ChatEditDelta,
): void {
  redoStack.length = 0;
  undoStack.push(edit);
  // The whole list is added up only once enough is new: a chat can hold very many small changes.
  const added = (addedSince.get(undoStack) ?? 0) + sizeOf(edit);
  if (added > KEPT_MAX_BYTES / 16) forgetOldContent(undoStack);
  addedSince.set(undoStack, added > KEPT_MAX_BYTES / 16 ? 0 : added);
}

/** Content that came to a list since it was added up last. */
const addedSince = new WeakMap<ChatEditDelta[], number>();

/** For a file a command of the chat wrote, such as /save. */
export function recordSavedFile(
  history: Pick<ChatEditHistory, "undoStack" | "redoStack">,
  workspaceRoot: string,
  saved: ChatEditSide,
  turn: number,
): void {
  recordEdit(history, { ...asLeft(workspaceRoot, saved), reply: beginReply(turn, "", true) });
}

/** Drops the content of the oldest changes when all together are too large. They stay in the list, so /undo can name them. */
export function forgetOldContent(undoStack: ChatEditDelta[], max = KEPT_MAX_BYTES): void {
  let total = undoStack.reduce((sum, edit) => sum + sizeOf(edit), 0);
  for (let at = 0; at < undoStack.length - 1 && total > max; at += 1) {
    const edit = undoStack[at]!;
    const size = sizeOf(edit);
    if (size === 0) continue;
    total -= size;
    undoStack[at] = {
      ...editWith(sidesOf(edit), edit.reply, { cannotUndo: NO_LONGER_KEPT }),
      ...(edit.written === true ? { written: true } : {}),
    };
  }
}

const sizeOf = (edit: ChatEditDelta): number =>
  sidesOf(edit).reduce(
    (sum, one) =>
      sum +
      (one.before?.length ?? 0) +
      (one.after?.length ?? 0) +
      (one.beforeBytes?.byteLength ?? 0) +
      (one.afterBytes?.byteLength ?? 0),
    0,
  );

/** The hooks on the call have run: what they made of the file is what Omega left. */
function settle(undoStack: ChatEditDelta[], workspaceRoot: string, edit: ChatEditDelta): void {
  const at = undoStack.lastIndexOf(edit);
  if (at < 0 || edit.cannotUndo !== undefined) return;
  const later = new Set(
    undoStack
      .slice(at + 1)
      .flatMap(sidesOf)
      .map((one) => fileOf(workspaceRoot, one)),
  );
  const [main, also] = sidesOf(edit).map((one) =>
    later.has(fileOf(workspaceRoot, one)) ? one : asLeft(workspaceRoot, one),
  );
  undoStack[at] = { ...edit, ...main!, ...(also !== undefined ? { also } : {}) };
}

function asLeft(workspaceRoot: string, edit: ChatEditSide): ChatEditSide {
  const real = fileOf(workspaceRoot, edit);
  const now = readNow(real, true);
  if (now.kind === "other") return { ...edit, real };
  const { after: _after, afterBytes: _bytes, afterMode: _mode, ...before } = edit;
  const { after, afterBytes, afterMode } = side(edit, { kind: "none" }, now);
  return {
    ...before,
    real,
    after,
    ...(afterBytes !== undefined ? { afterBytes } : {}),
    ...(afterMode !== undefined ? { afterMode } : {}),
  };
}

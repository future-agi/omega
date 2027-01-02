/**
 * edit-history-recorder.ts: what /undo and /redo can take back. It reads each file right before and right after one of
 * Omega's own file tools runs, so a change counts in every permission mode, and only when it happened. What a shell
 * command, another program or a background lane does is not in here.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import path from "node:path";
import {
  applyFileEdits,
  builtInToolCallName,
  type JsonObject,
  type RuntimeMiddleware,
  type ToolCall,
  type ToolDefinition,
  type ToolResult,
} from "@omega/core";
import { ownField } from "../own-fields.js";
import { editRequestsFromArguments } from "./approval-edit-preview.js";
import { realExistingPrefix } from "./approval-write-scope.js";
import { NOT_IN_WORKSPACE, landsInWorkspace } from "./edit-undo-copy.js";
import { lookAt, type FilesReadInWindow } from "./files-read.js";
import { asksAsLane } from "./lane-approval-origin.js";
import { placeElsewhere } from "./other-computer.js";
import { OUTSIDE_FILE } from "./outside-files.js";
import { insideBackgroundLane } from "./reduced-run-stop.js";
import { SHELL_TOOL } from "./tui/red-green-shell.js";
import type { ChatEditDelta, ChatEditReply, ChatEditSide } from "./types.js";
import {
  ALREADY_UNDONE,
  bringsBack,
  leftAs,
  tookBack,
  toolRuns,
  type Content,
  type FileChange,
} from "./undo-once.js";
import { fileWriteResult, textAndBytes } from "./utils.js";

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
  /** The files that the model has read in this chat. */
  readonly filesRead?: FilesReadInWindow;
  /** A person is at this chat and reads what it says (files-seen.ts). */ readonly isPerson?: boolean;
}

/** Largest single file /undo keeps; callers may also pass it as an explicit ceiling to {@link forgetOldContent}. */
export const KEPT_MAX_BYTES = 64 * 1024 * 1024;
/** Default in-memory undo-stack byte ceiling across a long session (drops oldest bodies first, keeps edit metadata). */
export const KEPT_STACK_MAX_BYTES = 8 * 1024 * 1024;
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
  /** The tools of the chat. Without them no call is refused before it is asked for. */
  readonly tools?: readonly Pick<ToolDefinition, "name" | "annotations">[];
}): { readonly first: RuntimeMiddleware; readonly last: RuntimeMiddleware } {
  const { workspaceRoot, history } = options;
  /** Whether the call would bring back what this message has taken back (undo-once.ts). */
  const isUndoneHere = (name: string | undefined, callArguments: unknown): boolean => {
    const targets = filesOfCall(name, callArguments);
    if (targets.length === 0) return false;
    const reply = history.reply();
    if (history.undoStack.at(-1)?.reply !== reply) return false; // nothing changed in this message yet
    const files = targets.map((target) => path.resolve(workspaceRoot, target));
    const now = files.map((file) => readNow(file, name === "file_delete" || name === "file_move"));
    return wouldLeave(name, callArguments, now).some(
      (next, at) =>
        next !== UNKNOWN &&
        bringsBack(changesOf(history, workspaceRoot, files[at]!, reply), reply, next),
    );
  };
  /** Notes the files that a call of Omega has changed as read, once more after the hooks. By its id. */
  const noteAgain = new Map<string, () => void>();
  let unsettled: { readonly callId: string | undefined; readonly edit: ChatEditDelta }[] = [];
  return {
    first: {
      name: "edit-history-settle",
      editsArguments: false,
      afterTool(result) {
        noteAgain.get(result.id)?.();
        noteAgain.delete(result.id);
        const its = unsettled.filter((entry) => entry.callId === result.id);
        if (its.length === 0) return;
        unsettled = unsettled.filter((entry) => !its.includes(entry));
        for (const { edit } of its) settle(history.undoStack, workspaceRoot, edit);
      },
    },
    last: {
      name: "edit-history-record",
      editsArguments: false,
      beforeTool(call) {
        if (insideBackgroundLane() || asksAsLane()) return undefined;
        const tool = options.tools?.find(({ name }) => name === call.name);
        const name =
          tool === undefined
            ? undefined
            : builtInToolCallName({
                toolName: call.name,
                annotations: ownField(tool, "annotations"),
              });
        // As a result, not as a refusal: a call that did not run says nothing about how well the tool works.
        return isUndoneHere(name, call.arguments) ? { result: alreadyUndone(call) } : undefined;
      },
      async wrapToolExecution(call, next, context) {
        const tool = ownField(context, "tool");
        const isLane = insideBackgroundLane() || asksAsLane();
        const name =
          tool === undefined || isLane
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
        if (!isLane) toolRuns(history.reply(), history.undoStack.length, name, command);
        const filesRead = history.filesRead?.ofRun(context.sessionId);
        if (name === "file_read" && filesRead !== undefined) {
          const file = realFile(
            path.resolve(workspaceRoot, String(field(call.arguments, "path"))),
            false,
          );
          // Before the tool reads: what is saved in between counts as a change.
          const look = file === undefined ? undefined : lookAt(file);
          // The model hears now that it is gone, and need not hear it with each message.
          if (file !== undefined && look === undefined) filesRead.forget(file);
          const read = await next();
          if (look !== undefined && didIt(read)) filesRead.note(file!, look);
          return read;
        }
        if (targets.length === 0) return await next();
        // Two calls of one answer are both looked at before the first one runs.
        if (isUndoneHere(name, call.arguments)) return alreadyUndone(call);
        // A copy and a write go through a link; a delete and a move take the link.
        const itself =
          name === "file_delete" ||
          (name === "file_move" && field(call.arguments, "copy") !== true);
        const files = targets.map((target) => path.resolve(workspaceRoot, target));
        const read = (): FileNow[] => files.map((file) => readNow(file, itself));
        const reply = history.reply();
        const real = files.map((file) => realFile(file, itself));
        const before = read();
        // An edit shows the model nothing of the rest of the file, so a change that it has not seen stays one.
        const wasAsRead = real[0] !== undefined && filesRead?.isAsRead(real[0]) === true;
        const isOwnText =
          name === "file_delete" ||
          (name === "file_write" && field(call.arguments, "mode") !== "append");
        let result: ToolResult | undefined;
        try {
          return (result = await next());
        } finally {
          if (wasAsRead || (isOwnText && didIt(result))) {
            const noteAll = (): void =>
              real.forEach((file) => file !== undefined && filesRead?.note(file));
            noteAgain.set(call.id, noteAll);
            noteAll();
          }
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

/** A tool can say in its result that it did not do it. */
const didIt = (result: ToolResult | undefined): boolean =>
  result?.ok === true && field(result.content, "ok") !== false;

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

const alreadyUndone = (call: Pick<ToolCall, "id" | "name">): ToolResult => ({
  id: call.id,
  name: call.name,
  ok: false,
  content: null,
  error: ALREADY_UNDONE,
  metadata: { toolExecuted: false },
});

const UNKNOWN: unique symbol = Symbol("unknown");

/** What the call would leave in each of its files, as far as that can be told before it runs. */
function wouldLeave(
  tool: string | undefined,
  callArguments: unknown,
  now: readonly FileNow[],
): readonly (Content | typeof UNKNOWN)[] {
  const [first] = now;
  if (first === undefined || first.kind === "other") return now.map(() => UNKNOWN);
  const text = first.kind === "file" ? textAndBytes(first.bytes) : undefined;
  if (tool === "file_delete") return [undefined];
  if (tool === "file_move" && field(callArguments, "copy") !== true)
    return text === undefined ? [UNKNOWN, UNKNOWN] : [undefined, contentIn(text.text, text.bytes)];
  if (tool === "file_write") {
    const encoding = field(callArguments, "encoding");
    return [
      (encoding === undefined || encoding === "utf8") && text?.bytes === undefined
        ? fileWriteResult(callArguments, text?.text ?? null)
        : UNKNOWN,
    ];
  }
  if (tool !== "edit_file" || text === undefined || text.bytes !== undefined) return [UNKNOWN];
  const edits = editRequestsFromArguments(callArguments as JsonObject);
  const outcome = edits === undefined ? undefined : applyFileEdits(text.text, edits);
  return [outcome?.ok === true ? outcome.updated : UNKNOWN];
}

/** Bytes that are no text never count as the same as a text. */
const contentIn = (text: string | null, bytes: Uint8Array | undefined): Content =>
  text === null
    ? undefined
    : bytes === undefined
      ? text
      : `\0bytes ${Buffer.from(bytes).toString("latin1")}`;

/** All changes of a file that the chat knows, oldest first. None when it cannot tell what this message did to it. */
function changesOf(
  { undoStack }: Pick<ChatEditHistory, "undoStack">,
  workspaceRoot: string,
  file: string,
  reply: ChatEditReply,
): readonly FileChange[] {
  const real = [realFile(file, false), realFile(file, true)];
  const found = changesIn(undoStack, workspaceRoot, real, reply);
  const last = found.at(-1);
  const sides = last === undefined ? [] : sidesOf(undoStack[last.at]!);
  if (last === undefined || sides.length === 1) return found;
  // A move takes an earlier one back only when both files are as they were.
  const until = undoStack.slice(0, last.at + 1);
  const isWholeUndo = sides.every((one) =>
    tookBack(changesIn(until, workspaceRoot, [fileOf(workspaceRoot, one)], reply), reply),
  );
  return [...found.slice(0, -1), { ...last, isWholeUndo }];
}

function changesIn(
  undoStack: readonly ChatEditDelta[],
  workspaceRoot: string,
  real: readonly (string | undefined)[],
  reply: ChatEditReply,
): readonly FileChange[] {
  const found: FileChange[] = [];
  for (const [at, edit] of undoStack.entries())
    for (const one of sidesOf(edit)) {
      if (!real.includes(fileOf(workspaceRoot, one))) continue;
      if (edit.cannotUndo !== undefined && edit.reply === reply) return [];
      if (edit.cannotUndo === undefined)
        found.push({
          at,
          reply: edit.reply,
          before: contentIn(one.before, one.beforeBytes),
          after: contentIn(one.after, one.afterBytes),
        });
    }
  return found;
}

/**
 * What all these files are like at the end of the message that runs now: as before it, or as before an earlier one. Undefined when they
 * are not all like that. It is read from the files: a command can have changed them after Omega did.
 */
export function filesLeftAs(
  history: ChatEditHistory,
  workspaceRoot: string,
  files: readonly string[],
): ReturnType<typeof leftAs> {
  const reply = history.reply();
  let first: ReturnType<typeof leftAs>;
  for (const [index, name] of files.entries()) {
    const file = path.resolve(workspaceRoot, name);
    const now = readNow(file);
    if (now.kind === "other") return undefined;
    const { text, bytes } = contentOf(now);
    const changes = changesOf(history, workspaceRoot, file, reply);
    const left = leftAs(changes, reply, contentIn(text, bytes));
    if (left === undefined) return undefined;
    if (index === 0) first = left;
    const isSame =
      typeof left === "object" && typeof first === "object"
        ? left.before === first.before
        : left === first;
    if (!isSame) return undefined;
  }
  return first;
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
    return outside ||
      landsInWorkspace(workspaceRoot, path.resolve(workspaceRoot, targets[at]!.path))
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
/** Reuse the prior edit's `after` string when a repeated edit to the same file starts from the exact same text. */
function sharePriorContent(undoStack: readonly ChatEditDelta[], edit: ChatEditDelta): ChatEditDelta {
  if (edit.before === null || edit.before.length < 1_024) return edit;
  for (let i = undoStack.length - 1; i >= Math.max(0, undoStack.length - 64); i -= 1) {
    const prev = undoStack[i]!;
    if (prev.path === edit.path && prev.after === edit.before) {
      return { ...edit, before: prev.after };
    }
  }
  return edit;
}

function recordEdit(
  { undoStack, redoStack }: Pick<ChatEditHistory, "undoStack" | "redoStack">,
  edit: ChatEditDelta,
): void {
  redoStack.length = 0;
  const shared = sharePriorContent(undoStack, edit);
  undoStack.push(shared);
  // The whole list is added up only once enough is new: a chat can hold very many small changes.
  const added = (addedSince.get(undoStack) ?? 0) + sizeOf(shared);
  if (added > KEPT_STACK_MAX_BYTES / 8) forgetOldContent(undoStack, KEPT_STACK_MAX_BYTES);
  addedSince.set(undoStack, added > KEPT_STACK_MAX_BYTES / 8 ? 0 : added);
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
    const trimmed: ChatEditDelta = {
      ...editWith(sidesOf(edit), edit.reply, { cannotUndo: NO_LONGER_KEPT }),
      ...(edit.written === true ? { written: true } : {}),
    };
    copyEditBatch(edit, trimmed);
    undoStack[at] = trimmed;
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

/** Edits that arrived together (e.g. from a writing team) share one batch object so /undo and /redo act on all of them atomically. */
const atomicBatches = new WeakMap<ChatEditDelta, object>();

export function editBatchOf(edit: ChatEditDelta): object | undefined {
  return atomicBatches.get(edit);
}

/** Preserves an atomic batch link when an edit delta is cloned (e.g. content trim or /rewind --files). */
export function copyEditBatch(from: ChatEditDelta, to: ChatEditDelta): void {
  const batch = atomicBatches.get(from);
  if (batch !== undefined) atomicBatches.set(to, batch);
}

/**
 * For files that come into the folder all at once and by no tool of the chat, such as those that agents wrote into a copy of
 * it. Called before they come; what it gives back is called afterwards and notes each file that is another one then.
 */
export function noteFilesThatCome(
  history: Pick<ChatEditHistory, "undoStack" | "redoStack" | "reply">,
  workspaceRoot: string,
  names: readonly string[],
): () => void {
  const reply = history.reply();
  const batch = {};
  const files = [...new Set(names)].map((name) => {
    const file = path.resolve(workspaceRoot, name);
    return { name, file, before: readNow(file, true) };
  });
  return () => {
    for (const { name, file, before } of files) {
      const after = readNow(file, true);
      if (isSame(before, after)) continue;
      if (
        (before.kind === "none" && after.kind === "other" && after.why === "it is a folder") ||
        (before.kind === "other" && before.why === "it is a folder" && after.kind === "none")
      )
        continue;
      const its = side({ path: name, real: realFile(file, true) ?? file }, before, after);
      const odd = [before, after].find((now) => now.kind === "other");
      const delta: ChatEditDelta = {
        ...editWith([its], reply, odd?.kind === "other" ? { cannotUndo: odd.why } : {}),
        written: true,
      };
      atomicBatches.set(delta, batch);
      recordEdit(history, delta);
    }
  };
}

/** The key of a chat's saved record under which its /undo and /redo steps stand. */
export const CHAT_EDIT_HISTORY_METADATA_KEY = "editHistory";
const EDIT_HISTORY_PROTOCOL = "omega-chat-edit-history/v1";
/** What is saved of all changes of a chat together. The record is written at each message, so it is far less than /undo keeps in memory. */
export const SAVED_MAX_BYTES = 2 * 1024 * 1024;
const SAVED_MAX_EDITS = 2_000;
const SAVED_MAX_COMMANDS = 50;
const NOT_SAVED = "its old content was too large to be saved with the chat";
const NOT_AS_SAVED =
  "its old content was not saved with the chat as it was, for example because it holds a key";
const YES_HAS_ENDED =
  "it is outside the open folder, and the yes for it ended when the chat was closed";

/**
 * Both stacks as they are saved with the chat. The store masks keys in what it writes, so each side has a checksum: a
 * side that was masked is never written back into a file. For the same reason bytes are saved as text, one character for each.
 */
export function serializeEditHistory(
  history: Pick<ChatEditHistory, "undoStack" | "redoStack">,
  max = SAVED_MAX_BYTES,
): JsonObject {
  const replies = new Map<ChatEditReply, number>();
  const batches = new Map<object, number>();
  const numberOf = <Key>(known: Map<Key, number>, key: Key): number => {
    const id = known.get(key) ?? known.size + 1;
    known.set(key, id);
    return id;
  };
  let room = max;
  const saved = (stack: readonly ChatEditDelta[]): JsonObject[] => {
    const rows: JsonObject[] = [];
    // The newest first: they are the ones that /undo and /redo take next.
    for (const edit of stack.slice(-SAVED_MAX_EDITS).reverse()) {
      const size = sizeOf(edit);
      const fits = size <= room;
      if (fits) room -= size;
      else room = 0; // nothing older than a change that is left out is saved: /undo could not get to it
      const batch = editBatchOf(edit);
      const { cannotUndo, doubt } = edit;
      const why = cannotUndo ?? (fits ? undefined : NOT_SAVED);
      rows.push({
        sides: sidesOf(edit).map((one) => savedSide(one, why === undefined)),
        ...(why !== undefined ? { cannotUndo: why } : {}),
        ...(doubt !== undefined ? { doubt } : {}),
        ...(edit.written === true ? { written: true } : {}),
        ...(edit.reply !== undefined ? { reply: numberOf(replies, edit.reply) } : {}),
        ...(batch !== undefined ? { batch: numberOf(batches, batch) } : {}),
      });
    }
    return rows.reverse();
  };
  const undo = saved(history.undoStack);
  const redo = saved(history.redoStack);
  return {
    protocol: EDIT_HISTORY_PROTOCOL,
    undo,
    redo,
    replies: [...replies.keys()].map((reply) => ({
      turn: reply.turn,
      ...(reply.asked !== undefined ? { asked: reply.asked } : {}),
      ...(reply.nth !== undefined ? { nth: reply.nth } : {}),
      ...(reply.command === true ? { command: true } : {}),
      commands: commandsOfReply(reply).slice(-SAVED_MAX_COMMANDS),
    })),
  };
}

const asText = (bytes: Uint8Array): string => Buffer.from(bytes).toString("latin1");

function savedSide(one: ChatEditSide, withContent: boolean): JsonObject {
  const content: JsonObject = withContent
    ? {
        before: one.before,
        after: one.after,
        ...(one.beforeBytes !== undefined ? { beforeBytes: asText(one.beforeBytes) } : {}),
        ...(one.afterBytes !== undefined ? { afterBytes: asText(one.afterBytes) } : {}),
        ...(one.beforeMode !== undefined ? { beforeMode: one.beforeMode } : {}),
        ...(one.afterMode !== undefined ? { afterMode: one.afterMode } : {}),
      }
    : {};
  const row: JsonObject = {
    path: one.path,
    ...(one.real !== undefined ? { real: one.real } : {}),
    ...content,
    ...(one.outside === true ? { outside: true } : {}),
  };
  return { ...row, sum: sumOfSide(row) };
}

const sumOfSide = (row: object): string =>
  createHash("sha256")
    .update(
      JSON.stringify(
        ["path", "real", "before", "after", "beforeBytes", "afterBytes"].map(
          (key) => field(row, key) ?? null,
        ),
      ),
    )
    .digest("hex")
    .slice(0, 16);

/**
 * Puts the saved steps of a chat into `target`, in place of what stands there, for a chat that is opened again. A value
 * that is not of this form changes nothing and gives false. Whether a file is still as Omega left it, and lies in the open
 * folder, is looked at by /undo itself.
 */
export function restoreEditHistory(
  value: unknown,
  target: Pick<ChatEditHistory, "undoStack" | "redoStack">,
): boolean {
  const [undo, redo, saidBy] = [
    field(value, "undo"),
    field(value, "redo"),
    field(value, "replies"),
  ];
  if (field(value, "protocol") !== EDIT_HISTORY_PROTOCOL) return false;
  if (!Array.isArray(undo) || !Array.isArray(redo) || !Array.isArray(saidBy)) return false;
  const replies = saidBy.map(restoredReply);
  const batches = new Map<number, object>();
  const restored = [undo, redo].map((rows: unknown[]) =>
    rows.map((row) => restoredEdit(row, replies, batches)),
  );
  const [undoStack, redoStack] = restored.map((edits) =>
    edits.filter((edit): edit is ChatEditDelta => edit !== undefined),
  );
  if (replies.includes(undefined) || restored.some((edits) => edits.includes(undefined)))
    return false;
  // A message that comes now is newer than all of them.
  for (const reply of replies) begun = Math.max(begun, reply?.nth ?? 0);
  target.undoStack.splice(0, target.undoStack.length, ...undoStack!);
  target.redoStack.splice(0, target.redoStack.length, ...redoStack!);
  return true;
}

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;

function restoredReply(row: unknown): ChatEditReply | undefined {
  const [turn, asked, nth] = [field(row, "turn"), field(row, "asked"), field(row, "nth")];
  if (!isCount(turn)) return undefined;
  const reply: ChatEditReply = {
    turn,
    ...(typeof asked === "string" ? { asked } : {}),
    ...(isCount(nth) ? { nth } : {}),
    ...(field(row, "command") === true ? { command: true } : {}),
  };
  const commands = field(row, "commands");
  if (Array.isArray(commands))
    commandsRun.set(
      reply,
      commands.filter((one): one is string => typeof one === "string"),
    );
  return reply;
}

function restoredEdit(
  row: unknown,
  replies: readonly (ChatEditReply | undefined)[],
  batches: Map<number, object>,
): ChatEditDelta | undefined {
  const rows = field(row, "sides");
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 2) return undefined;
  const sides = rows.map(restoredSide);
  if (!sides.every((one): one is ChatEditSide => one !== undefined)) return undefined;
  const [id, batchId] = [field(row, "reply"), field(row, "batch")];
  const reply = isCount(id) ? replies[id - 1] : undefined;
  if (id !== undefined && reply === undefined) return undefined;
  const [why, doubt] = [field(row, "cannotUndo"), field(row, "doubt")];
  const cannotUndo =
    typeof why === "string"
      ? why
      : rows.some((one) => field(one, "sum") !== sumOfSide(one as object))
        ? NOT_AS_SAVED
        : sides.some((one) => one.outside === true)
          ? YES_HAS_ENDED
          : undefined;
  const edit: ChatEditDelta = {
    ...editWith(sides, reply, {
      ...(cannotUndo !== undefined ? { cannotUndo } : {}),
      ...(typeof doubt === "string" ? { doubt } : {}),
    }),
    ...(field(row, "written") === true ? { written: true } : {}),
  };
  if (isCount(batchId)) {
    const batch = batches.get(batchId) ?? {};
    batches.set(batchId, batch);
    atomicBatches.set(edit, batch);
  }
  return edit;
}

function restoredSide(row: unknown): ChatEditSide | undefined {
  const [name, real] = [field(row, "path"), field(row, "real")];
  if (typeof name !== "string" || name === "") return undefined;
  const text = (key: string): string | null => {
    const value = field(row, key);
    return typeof value === "string" ? value : null;
  };
  const [beforeBytes, afterBytes] = [text("beforeBytes"), text("afterBytes")];
  const [beforeMode, afterMode] = [field(row, "beforeMode"), field(row, "afterMode")];
  return {
    path: name,
    ...(typeof real === "string" && real !== "" ? { real } : {}),
    before: text("before"),
    after: text("after"),
    ...(beforeBytes !== null ? { beforeBytes: Buffer.from(beforeBytes, "latin1") } : {}),
    ...(afterBytes !== null ? { afterBytes: Buffer.from(afterBytes, "latin1") } : {}),
    ...(isCount(beforeMode) && beforeMode <= 0o7777 ? { beforeMode } : {}),
    ...(isCount(afterMode) && afterMode <= 0o7777 ? { afterMode } : {}),
    ...(field(row, "outside") === true ? { outside: true } : {}),
  };
}

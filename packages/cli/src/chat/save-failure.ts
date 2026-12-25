/**
 * Why a chat save failed, in words a person can act on: the cause, the system's error code and the path it names.
 *
 * The result holds a local path, so it is printed only where the operator reads it (the terminal, `--json`, `--events`).
 * It never goes into an `Error` message or a lifecycle detail, which can reach a crash report.
 */
import path from "node:path";
import type { DurableRunStore } from "@omega/core";
import { memoryFolderRefused } from "../memory-file-problem.js";
import { ownField } from "../own-fields.js";
import { repairForPath } from "../state-folder-notice.js";
import {
  replaceControlCharsWithSpaces,
  sanitizeExternalTerminalText,
} from "./terminal-text-sanitizer.js";

const CAUSE_BY_CODE: ReadonlyMap<string, string> = new Map([
  ["EACCES", "permission denied"],
  ["EPERM", "permission denied"],
  ["EROFS", "read-only file system"],
  ["ENOSPC", "no space left on the disk"],
  ["EDQUOT", "disk quota reached"],
  ["ENOTDIR", "a file is in the way of the folder"],
]);

/** The flag that moves the session records out of a folder Omega cannot write to. */
const SESSION_STORE_FIX =
  "restart with --session-store <file> in a folder you can write to, to keep the chat.";

/**
 * `permission denied (EACCES) at /work/.omega`, or `write failed` when the error names no system code. A string is the
 * message of an error the runtime already flattened into a trace event (`EACCES: permission denied, mkdir '/work/.omega'`).
 */
export function saveFailureReason(error: unknown): string {
  const held = linkedStoreReason(error) ?? heldLeaseReason(error) ?? heldMemoryFileReason(error);
  if (held !== undefined) return held;
  let code: unknown;
  let failedPath: unknown;
  if (typeof error === "string") {
    const match = /\b(E[A-Z]{3,}): [^\n']*(?:'([^'\n]+)')?/u.exec(error);
    code = match?.[1];
    failedPath = match?.[2];
  } else if (error !== null && typeof error === "object") {
    code = Object.getOwnPropertyDescriptor(error, "code")?.value;
    failedPath = Object.getOwnPropertyDescriptor(error, "path")?.value;
  }
  if (typeof code !== "string" || !/^E[A-Z]{3,}$/u.test(code)) return "write failed";
  const where =
    typeof failedPath === "string" && failedPath.length > 0
      ? ` at ${replaceControlCharsWithSpaces(sanitizeExternalTerminalText(folderOfLock(failedPath)))}`
      : "";
  return `${CAUSE_BY_CODE.get(code) ?? "write failed"} (${code})${where}`;
}

const LINKED = " is a symbolic link that may have come with this project";
/** The chat store refuses a folder or an older chat file that is a link (`LinkedChatSessionStoreError`). Its message names it inside `.omega`. */
function linkedStoreReason(error: unknown): string | undefined {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const [, kind, name] =
    /\bchat (?:session store )?(folder|file) (.+?) is a symbolic link/u.exec(text) ?? [];
  if (name === undefined) return undefined;
  return `the chat ${kind} ${replaceControlCharsWithSpaces(sanitizeExternalTerminalText(name))}${LINKED}`;
}

/** Another program holds the memory and does not give it back: the store's own words, out of the refusal's `details` or of the trace event. */
function heldLeaseWords(from: unknown): string | undefined {
  if (from === null || typeof from !== "object") return undefined;
  const said = ownField(from as { heldLease?: unknown }, "heldLease");
  const held =
    typeof said === "string"
      ? /^The ((?:file|folder) '[^\n]+' has been held since [^\n]+)$/u.exec(said)?.[1]
      : undefined;
  if (held === undefined) return undefined;
  return `the ${replaceControlCharsWithSpaces(sanitizeExternalTerminalText(held)).replace(/\.$/u, "")}`;
}
const heldLeaseReason = (error: unknown): string | undefined =>
  error !== null && typeof error === "object"
    ? heldLeaseWords(ownField(error as { details?: unknown }, "details"))
    : undefined;

/** A lock file has a new name each time and says nothing to a person; its folder is what cannot be written. */
function folderOfLock(file: string): string {
  return /\.lock(?:\.[\w.-]+)?$/u.test(path.basename(file)) ? path.dirname(file) : file;
}

/** Omega holds this memory file itself: git tracks it, or its folder is not trusted yet. No disk is at fault then. */
function heldMemoryFileReason(error: unknown): string | undefined {
  const name = error instanceof Error ? error.name : "";
  const text = typeof error === "string" ? error : "";
  if (name === "MemoryFileReadOnlyError" || text.includes("memory file is read-only"))
    return "the memory file is only read";
  if (
    name === "MemoryFileHeldError" ||
    /memory file is held|memory of this folder came with|nothing in it was changed/u.test(text)
  )
    return "the memory file is held";
  if (memoryFolderRefused(error instanceof Error ? error.message : text))
    return "its folder is not writable";
  // The store's own words when it cannot use the key of a memory: the cause and the way out, and no path.
  const message = name === "MemoryFileKeyError" ? (error as Error).message : text;
  const cause =
    /(?:The memory (?:key )?file is |The key (?:file )?of this memory |The sealed memory file |This disk gives every file )[\s\S]+/u.exec(
      message,
    )?.[0];
  // The start of the chat has named these with the way out (openMemoryKeyNotice).
  if (cause?.startsWith("The key of this memory is not on") === true)
    return "the key of this memory is not on this computer";
  if (cause?.startsWith("The memory file is encrypted and its key file is missing") === true)
    return "the key file of the memory is missing";
  if (cause?.startsWith("The memory key file is ") === true)
    return "other users can read the memory's key file, or it belongs to another user";
  if (cause !== undefined)
    return replaceControlCharsWithSpaces(sanitizeExternalTerminalText(cause)).replace(/\.$/u, "");
  return undefined;
}

const capitalized = (sentence: string): string =>
  `${sentence.slice(0, 1).toUpperCase()}${sentence.slice(1)}`;

/** Per store the line to show at the start of the chat. */
const unavailableStores = new WeakMap<DurableRunStore, string>();
/** The same reason by the stand-in record's id: the full-screen exit line knows the record, not the store. */
const unsavedRecords = new Map<string, string>();

/** Remember why this store could not hold the session's record, so every surface can say it before the first turn. */
export function noteSessionStoreUnavailable(
  store: DurableRunStore,
  recordId: string,
  error: unknown,
): void {
  // A full disk is reported without a path; the store knows its folder.
  const folder = (store as { readonly folder?: unknown }).folder;
  const named = error !== null && typeof error === "object" ? ownField(error, "path") : undefined;
  const place = typeof named === "string" ? named : typeof folder === "string" ? folder : undefined;
  const reason = saveFailureReason(
    error instanceof Error && "code" in error && place !== undefined
      ? { code: error.code, path: place }
      : error,
  );
  const repair = place === undefined ? undefined : repairForPath(folderOfLock(place));
  unavailableStores.set(
    store,
    `This chat will not be saved and cannot be resumed: ${reason}. ${waysOut(reason, repair)}`,
  );
  unsavedRecords.set(recordId, reason);
}

export function noteSessionStoreAvailable(store: DurableRunStore): void {
  unavailableStores.delete(store);
}

/** The launch line for a session with no record: what is lost, why, and how to keep it. Undefined when its record exists. */
export function sessionNotSavedNotice(store: DurableRunStore): string | undefined {
  return unavailableStores.get(store);
}

/** The exit line of a session that has turns and no saved record. */
export function sessionNotSavedExitLine(recordId: string): string {
  return `session not saved — ${unsavedRecords.get(recordId) ?? "the session store was unavailable this run"}, so there is nothing to resume\n`;
}

/** The words after `not saved to ...:`; a busy store or project keeps its own wording at the caller. */
export function memoryWriteFailureReason(events: readonly { readonly data: unknown }[]): string {
  const errors = events.map((event) =>
    event.data !== null && typeof event.data === "object"
      ? String(ownField(event.data as { error?: unknown }, "error") ?? "")
      : "",
  );
  const held = events
    .map((event) => heldLeaseWords(event.data))
    .find((words) => words !== undefined);
  if (held !== undefined) return held;
  // The kind of the error first: a system error and the text about a held file name a path, and a folder may be called `blockchain`.
  const reasons = errors.map((error) => saveFailureReason(error));
  const known = reasons.find((reason) => reason !== "write failed");
  if (known !== undefined) return known;
  return errors.some((error) => /lock|lease|busy/iu.test(error) && !/\bE[A-Z]{3,}: /u.test(error))
    ? "the project is busy"
    : "write failed";
}

/** How to keep the chat; `repair` opens the folder again. Trust does not open a linked `tool-output` folder. */
function waysOut(reason: string, repair: string | undefined): string {
  if (!reason.endsWith(LINKED))
    return repair === undefined
      ? capitalized(SESSION_STORE_FIX)
      : `${repair}, or ${SESSION_STORE_FIX}`;
  return reason.endsWith(`tool-output${LINKED}`)
    ? "Remove the link and start again."
    : "Remove the link, or trust the folder with `omega permissions trust-directory trusted`, and start again.";
}

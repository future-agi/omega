/**
 * Why a memory file cannot be used, in the words a chat shows: the person reads them after a memory command, and the model as the result of a memory
 * tool. So a message names no path and holds nothing from the file. No `@omega/core` import: the full screen reads this before it loads anything else.
 */
import { ownField } from "./own-fields.js";
/** A write to a memory file that is only read. */
export class MemoryFileReadOnlyError extends Error {
  readonly code = "MEMORY_FILE_READ_ONLY";
  constructor() {
    super(
      "This memory file is read-only here: it is not encrypted, and Omega does not change it. Nothing was saved or erased.",
    );
    this.name = "MemoryFileReadOnlyError";
  }
}
/** Until when a chat that started in a folder that was not trusted leaves its memory file closed. */
export type MemoryFileHeldUntil =
  | "trusted"
  | "trusted-came-with-project"
  | "chat-restart"
  | "next-start-tracked"
  | "next-start-git-cannot-tell";
const onlyRead = (why: string): string =>
  `This folder's memory file is held until the chat is started again, because the folder was not trusted when it started. From the next start on it is read, but nothing new is saved in it: it is not encrypted, and ${why}.`;
const HELD: Readonly<Record<MemoryFileHeldUntil, string>> = {
  trusted:
    "This folder's memory file is held until the folder is trusted: nothing in it is shown or used, and nothing is saved in it. The file is not damaged. To use it, trust the folder with /trust in the chat, or run `omega permissions trust-directory trusted` in the folder.",
  "trusted-came-with-project":
    "The memory of this folder came with the project or from another computer, or lies outside this folder, so the memory file is held until the folder is trusted: nothing in it is shown or used, and nothing is saved in it. The file is not damaged. To use it, trust the folder with /trust in the chat, or run `omega permissions trust-directory trusted` in the folder.",
  "chat-restart":
    "This folder's memory file is held until the chat is started again, because the folder was not trusted when it started. The folder is trusted now. Start the chat again to use the file.",
  "next-start-tracked": onlyRead("git tracks it"),
  "next-start-git-cannot-tell": onlyRead("git could not say whether it tracks it"),
};
/** A read or a write of a memory file that waits for the trust decision of its folder. */
export class MemoryFileHeldError extends Error {
  readonly code = "MEMORY_FILE_HELD";
  /** `words`: a command's own, for a person at a shell and not for a chat. */
  constructor(until: MemoryFileHeldUntil, words = HELD[until]) {
    super(words);
    this.name = "MemoryFileHeldError";
  }
}
export interface MemoryFileProblem {
  readonly reason:
    | "memory-held"
    | "memory-read-only"
    | "memory-unreadable"
    | "memory-folder-not-writable";
  readonly text: string;
}
/**
 * Whether `message` is the system's refusal to make the store's lease, which every write does first, in the folder of the memory file. It names a lock,
 * but nobody holds one: Omega may not write in that folder, and trying again does not help.
 */
export function memoryFolderRefused(message: string): boolean {
  return /^(?:EPERM|EACCES|EROFS): [^']*, (?:symlink|open) '.*\.selection-dispatch\.lock/su.test(
    message,
  );
}
/** What `error` says about the memory file, or undefined for an error about something else. */
export function memoryFileProblem(error: unknown): MemoryFileProblem | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error instanceof MemoryFileHeldError) return { reason: "memory-held", text: error.message };
  if (error instanceof MemoryFileReadOnlyError)
    return { reason: "memory-read-only", text: error.message };
  if (memoryFolderRefused(error.message))
    return {
      reason: "memory-folder-not-writable",
      text: "Omega may not write in the folder of this memory file, so nothing was saved or erased. Give your account the right to write there.",
    };
  // The store's own error for a file that is damaged, or whose key is missing or another one. @omega/core is not loaded here, so it is known by name.
  return error.name === "MemoryFileKeyError"
    ? { reason: "memory-unreadable", text: error.message }
    : undefined;
}
/** Why `memory` cannot be read or written now, asked of the store itself, also through the chat's wrappers; undefined for a store that is used as any other. */
export function memoryFileRefusal(memory: object, use: "read" | "write"): Error | undefined {
  const refusal = ownField(memory, "fileRefusal");
  const answer: unknown = typeof refusal === "function" ? refusal.call(memory, use) : undefined;
  return answer instanceof Error ? answer : undefined;
}

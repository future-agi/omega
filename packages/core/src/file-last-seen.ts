/**
 * file-last-seen.ts — says so when a whole-file write replaces a version this process never saw.
 *
 * A model reads a file, somebody else changes it (another chat in the same folder, an editor, a command), and the
 * model then writes the whole file from what it read. The write is allowed, as it always was, but the other change is
 * gone, and `replaced: true` alone reads like any other overwrite. So the file tools remember a digest of what they
 * last read or wrote, and a write over something else tells the model, with the lines it removed.
 */
import { createHash } from "node:crypto";
import { fileMutationKey } from "./file-mutation-queue.js";
import type { FileBeforeWrite } from "./file-write-replaced.js";
import type { JsonObject, Sandbox } from "./types.js";

/** Files remembered at once; the ones used longest ago are forgotten first. */
const MAX_FILES = 2_000;
/** Longest diff a result repeats for the model. */
const MAX_DIFF_CHARS = 4_000;

const lastSeen = new Map<string, string>();

function digest(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Only files of this machine: elsewhere the canonical path would cost a request for each read. */
async function keyOf(sandbox: Sandbox, filePath: string): Promise<string | undefined> {
  if (sandbox.mode !== "local") return undefined;
  const key = await fileMutationKey(sandbox, filePath);
  return key.startsWith("real:") ? key : undefined;
}

/**
 * Remember what a file tool has just read from, or written to, `filePath`. An edit or an append passes the text that
 * was there `before`: it shows the model nothing of the rest of the file, so a change it had not seen stays unseen.
 */
export async function rememberFileContent(
  sandbox: Sandbox,
  filePath: string,
  content: string | Uint8Array,
  before?: string,
): Promise<void> {
  const key = await keyOf(sandbox, filePath);
  if (key === undefined) return;
  const seen = lastSeen.get(key);
  if (before !== undefined && seen !== undefined && seen !== digest(before)) return;
  lastSeen.delete(key);
  lastSeen.set(key, digest(content));
  if (lastSeen.size > MAX_FILES) lastSeen.delete(lastSeen.keys().next().value!);
}

/** Whether a file tool of this process has read or written `filePath`: else there is no version to compare it with. */
export async function hasSeenFile(sandbox: Sandbox, filePath: string): Promise<boolean> {
  const key = await keyOf(sandbox, filePath);
  return key !== undefined && lastSeen.has(key);
}

/** A move or a copy put another file at `key`: what was seen there says nothing about it. */
export function forgetFileContent(key: string): void {
  lastSeen.delete(key);
}

/**
 * Call after a whole-file write, with the file as it was just before. The result fields that tell the model it
 * replaced a change it had not seen; none when it had seen that version, or never read the file at all.
 */
export async function unseenChangeFields(
  sandbox: Sandbox,
  filePath: string,
  before: FileBeforeWrite | undefined,
  written: string | Uint8Array,
  diff: string,
): Promise<JsonObject> {
  const key = await keyOf(sandbox, filePath);
  const seen = key === undefined ? undefined : lastSeen.get(key);
  await rememberFileContent(sandbox, filePath, written);
  if (seen === undefined || before?.state !== "read") return {};
  const found = digest(before.bytes);
  if (found === seen || found === digest(written)) return {};
  return {
    changedSinceRead: true,
    warning:
      `${filePath} had been changed by something else (another chat, a program or a command) after you last read or wrote it, ` +
      `and this write replaced that version. ${diff.length > 0 ? "The lines marked - are what it held. Put back every change that is not yours to remove, and tell" : "Tell"} the user.`,
    ...(diff.length > 0
      ? {
          replacedDiff:
            // Cut between two lines: half a key would pass the secret screen.
            diff.length > MAX_DIFF_CHARS
              ? `${diff.slice(0, Math.max(0, diff.lastIndexOf("\n", MAX_DIFF_CHARS)))}\n… (cut)`
              : diff,
        }
      : {}),
  };
}

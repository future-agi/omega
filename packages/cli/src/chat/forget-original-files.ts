/**
 * What a chat forgets beside the memories themselves, for `/forget`, the model's `forget` tool and `/delete --all`: their original
 * files, and the copies `remember` put in the shared brain.
 *
 * Both follow the rules and give the receipt of `omega memory delete <id> --erase` (memory-erase-command.ts): the file goes with
 * the last memory that uses it, and while one is kept its memories read `verified: false`. Only the wiring is here, so a chat
 * loads the erase code when something is forgotten and not before.
 */
import type { JsonObject, MemoryRecord, MemoryStore } from "@omega/core";
import { unfilteredChatMemory } from "./chat-user-memory.js";

/** Where the chat runs: the memory stores and the folder of original files are found from it. */
export interface ChatFilesPlace {
  readonly workspaceRoot: string;
  /** The chat's arguments, for `--memory-store`. */
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

export interface ForgottenFiles {
  /** Per memory with an original file, the `mediaFiles` of its receipt: folders, counts and reasons, no file name. */
  readonly receipts: ReadonlyMap<string, JsonObject[]>;
  /** The memories whose file, or copy in the shared brain, is kept: their receipts must not read verified. */
  readonly kept: ReadonlySet<string>;
  /** For the screen; a kept file is named with its path. Empty when nothing but the memories was erased and nothing is kept. */
  readonly lines: readonly string[];
  /** Those of `lines` about copies in the shared brain that could not be removed. */
  readonly copyLines: readonly string[];
  /** Those of `lines` about a copy that an upgrade made and that still holds a memory. */
  readonly backupLines: readonly string[];
}

/** What a memory made from a saved file holds: `mmv1:<tenant hash>:<sha256>`. */
const FILE_REFERENCE = /mmv1:[a-f0-9]+:[a-f0-9]{64}/u;

/**
 * Erases the original files of `forgotten`, memories already deleted from `memory`; with `dryRun`, says what a forget would do.
 * It never throws: the memories are gone by then, so a failure is reported as a kept file. With `leaving` the memories are deleted right
 * after this call, not before it: whoever is stopped in between finds them again.
 */
export async function eraseForgottenFiles(
  forgotten: readonly MemoryRecord[],
  memory: MemoryStore,
  place: ChatFilesPlace | undefined,
  dryRun = false,
  leaving = false,
): Promise<ForgottenFiles> {
  const files = await eraseOriginalFiles(forgotten, memory, place, dryRun, leaving);
  if (forgotten.length === 0 || dryRun) return { ...files, copyLines: [], backupLines: [] };
  const { backupCopiesLeft } = await import("../memory-backup-copies.js");
  const backups = backupCopiesLeft(forgotten, place?.env),
    backupLines = backups.lines.map((line) => `  ${line}`);
  if (place === undefined)
    return {
      ...files,
      kept: new Set([...files.kept, ...backups.kept]),
      lines: [...files.lines, ...backupLines],
      copyLines: [],
      backupLines,
    };
  const { eraseBrainCopies } = await import("./forget-brain-copies.js");
  const copies = await eraseBrainCopies(forgotten, place);
  return {
    receipts: files.receipts,
    kept: new Set([...files.kept, ...copies.kept, ...backups.kept]),
    lines: [...files.lines, ...copies.lines, ...backupLines],
    copyLines: copies.lines,
    backupLines,
  };
}

async function eraseOriginalFiles(
  forgotten: readonly MemoryRecord[],
  memory: MemoryStore,
  place: ChatFilesPlace | undefined,
  dryRun: boolean,
  leaving: boolean,
): Promise<Omit<ForgottenFiles, "copyLines" | "backupLines">> {
  if (forgotten.length === 0) return { receipts: new Map(), kept: new Set(), lines: [] };
  if (place === undefined) return keptUnread(forgotten, "this chat does not erase original files");
  try {
    const { eraseOriginalFilesOfForgotten } = await import("../memory-erase-command.js");
    return await eraseOriginalFilesOfForgotten(
      forgotten,
      unfilteredChatMemory(memory), // a file another user's memory uses stays
      place,
      dryRun,
      leaving,
    );
  } catch {
    return keptUnread(forgotten, "it could not be checked");
  }
}

/** The answer when the folder was not read: every memory that names an original file has one that is kept. */
function keptUnread(
  forgotten: readonly MemoryRecord[],
  reason: string,
): Omit<ForgottenFiles, "copyLines" | "backupLines"> {
  const ids = forgotten
    .filter((record) => FILE_REFERENCE.test(JSON.stringify(record)))
    .map(({ id }) => id);
  return {
    receipts: new Map(ids.map((id) => [id, [{ recordIds: [id], erased: false, reason }]])),
    kept: new Set(ids),
    lines: ids.map((id) => `  the original file of memory ${id} NOT erased: ${reason}`),
  };
}

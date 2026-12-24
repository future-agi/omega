/**
 * The copies of memory files that Omega made before an upgrade changed them (`backups/upgrade-*` in the Omega home, user-data-migration.ts).
 * An erase does not reach them and Omega never deletes one by itself, so whoever erases a memory asks here whether one still holds it:
 * then the erase is not verified, and the person is told which file to remove.
 */
import { type Dirent, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  isSealedMemoryFile,
  type JsonObject,
  type MemoryRecord,
  type MemoryScopeIdentity,
} from "@omega/core";
import { connectBaseHomeDir, connectHomeDir } from "./connect/store.js";
import { ownField } from "./own-fields.js";

export interface BackupCopiesLeft {
  /** The erased memories a copy still holds, or may hold because it could not be read. */
  readonly kept: ReadonlySet<string>;
  /** One sentence per copy, with its path. */
  readonly lines: readonly string[];
  /** The same for a `--json` answer. */
  readonly files: readonly JsonObject[];
}

/** An erased memory: its id, and its text when it is still known. */
export type ErasedMemory = Pick<MemoryRecord, "id"> & Partial<Pick<MemoryRecord, "content">>;

const NONE: BackupCopiesLeft = { kept: new Set(), lines: [], files: [] };
/** The names of the other files an upgrade copies: settings and credentials. A memory file can have such a name too: its records tell. */
const MAY_BE_SETTINGS = /-(?:connect|config|chat\.config)\.json$/u;

/**
 * The copies that still hold one of `erased`. It never throws, and it changes nothing. With `owner`, a text counts only in a
 * memory of that owner, so that the answer to a caller tells nothing about other people's memories in the copy.
 */
export function backupCopiesLeft(
  erased: readonly ErasedMemory[],
  env: NodeJS.ProcessEnv = process.env,
  owner?: MemoryScopeIdentity,
): BackupCopiesLeft {
  if (erased.length === 0) return NONE;
  const kept = new Set<string>(),
    lines: string[] = [],
    files: JsonObject[] = [];
  for (const { file, code } of memoryBackups(env)) {
    let problem = code,
      held: readonly string[] = [];
    if (problem === undefined) {
      try {
        const raw = readFileSync(file, "utf8");
        if (MAY_BE_SETTINGS.test(file) && !isSealedMemoryFile(raw) && !raw.includes('"records"'))
          continue;
        held = memoriesIn(raw, erased, owner);
      } catch (error) {
        problem = codeOf(error);
        if (problem === "ENOENT") continue;
      }
    }
    if (problem !== undefined) held = erased.map(({ id }) => id);
    if (held.length === 0) continue;
    for (const id of held) kept.add(id);
    lines.push(
      problem === undefined
        ? `The erase is not complete: a copy that Omega made before an upgrade still holds the text; remove ${file} to complete it.`
        : `The erase could not be confirmed: a copy that Omega made before an upgrade cannot be read (${problem}); remove ${file}, or make it readable and run the erase again.`,
    );
    files.push({
      file,
      recordIds: [...held],
      erased: false,
      reason: problem === undefined ? "holds the text" : `cannot be read (${problem})`,
    });
  }
  return files.length === 0 ? NONE : { kept, lines, files };
}

/** The `backupCopies` field of a `--json` answer or of the receipt of `recordId`; nothing when no copy is left. */
export function backupCopiesBody(
  left: BackupCopiesLeft,
  recordId?: string,
): { readonly backupCopies?: JsonObject[] } {
  const files = left.files
    .filter(({ recordIds }) => recordId === undefined || (recordIds as string[]).includes(recordId))
    .map((file) => (recordId === undefined ? file : { ...file, recordIds: [recordId] }));
  return files.length > 0 ? { backupCopies: files } : {};
}

/** Whether there is any copy to look at, so that a caller need not read a memory first when there is none. */
export function hasMemoryBackups(env: NodeJS.ProcessEnv = process.env): boolean {
  return memoryBackups(env).length > 0;
}

/**
 * The copies in the home and in its profiles, each once, also where a folder is a link: the upgrade writes through it. What cannot
 * be looked at is named itself, with the error's code.
 */
function memoryBackups(
  env: NodeJS.ProcessEnv,
): readonly { readonly file: string; readonly code?: string }[] {
  const found: { readonly file: string; readonly code?: string }[] = [],
    seen = new Set<string>();
  const look = <T>(file: string, read: () => T): T | undefined => {
    try {
      return read();
    } catch (error) {
      const code = codeOf(error);
      if (code !== "ENOENT" && code !== "ENOTDIR" && !found.some((entry) => entry.file === file))
        found.push({ file, code });
      return undefined;
    }
  };
  /** The real path of `file` when it is met for the first time in this use: links can make one folder a home and the backups of another. */
  const first = (use: "home" | "backups" | "copies" | "copy", file: string): string | undefined => {
    const real = look(file, () => realpathSync(file));
    if (real === undefined || seen.has(`${use} ${real}`)) return undefined;
    seen.add(`${use} ${real}`);
    return real;
  };
  const list = (folder: string): readonly Dirent[] =>
    look(folder, () => readdirSync(folder, { withFileTypes: true })) ?? [];
  const kindOf = (folder: string, entry: Dirent) =>
    entry.isSymbolicLink()
      ? look(path.join(folder, entry.name), () => statSync(path.join(folder, entry.name)))
      : entry;
  const base = connectBaseHomeDir(env),
    profiles = path.join(base, "profiles");
  const homes = [
    base,
    ...list(profiles)
      .filter((entry) => kindOf(profiles, entry)?.isDirectory())
      .map(({ name }) => path.join(profiles, name)),
    connectHomeDir(env),
  ];
  for (const home of homes) {
    if (first("home", home) === undefined) continue;
    const backups = path.join(home, "backups");
    if (first("backups", backups) === undefined) continue;
    for (const folder of list(backups)) {
      if (!folder.name.startsWith("upgrade-") || !kindOf(backups, folder)?.isDirectory()) continue;
      const copies = path.join(backups, folder.name);
      if (first("copies", copies) === undefined) continue;
      for (const entry of list(copies))
        if (kindOf(copies, entry)?.isFile()) {
          // A copy that is itself a link is named by the file that holds the text: removing the link would not remove it.
          const file = path.join(copies, entry.name),
            real = first("copy", file);
          if (real !== undefined) found.push({ file: entry.isSymbolicLink() ? real : file });
        }
    }
  }
  return found;
}

/** The ids of `erased` that `raw`, the content of a copy, holds: a record with the id and a text, or the text itself. */
function memoriesIn(
  raw: string,
  erased: readonly ErasedMemory[],
  owner: MemoryScopeIdentity | undefined,
): string[] {
  if (isSealedMemoryFile(raw)) return [];
  let texts = raw;
  let ids: ReadonlySet<string> | undefined;
  try {
    const strings: string[] = [],
      withText = new Set<string>(),
      pending: unknown[] = [JSON.parse(raw)];
    while (pending.length > 0) {
      const value = pending.pop();
      if (typeof value === "string" && owner === undefined) strings.push(value);
      if (value === null || typeof value !== "object") continue;
      const entry = new Map(Object.entries(value)),
        id = entry.get("id");
      if (typeof id === "string" && ![undefined, null, ""].includes(entry.get("content") as never))
        withText.add(id);
      if (owner !== undefined && isOf(owner, entry))
        strings.push(JSON.stringify(entry.get("content")), String(entry.get("content")));
      pending.push(...entry.values());
    }
    texts = strings.join("\n\u0000\n");
    ids = withText;
  } catch {
    // Not a whole document any more: it is searched as it stands. Whose text is whose cannot be told then.
    if (owner !== undefined) throw Object.assign(new Error("damaged"), { code: "DAMAGED" });
  }
  return erased
    .filter(({ id, content }) => {
      const text =
        typeof content === "string" || content === undefined ? content : JSON.stringify(content);
      if (ids?.has(id) ?? raw.includes(id)) return true;
      return (
        text !== undefined &&
        text.trim() !== "" &&
        (texts.includes(text) ||
          (ids === undefined && raw.includes(JSON.stringify(text).slice(1, -1))))
      );
    })
    .map(({ id }) => id);
}

/** Whether a memory in a copy is one of `owner`: of the same person when it names one, else of the same place. */
function isOf(owner: MemoryScopeIdentity, memory: ReadonlyMap<string, unknown>): boolean {
  if (memory.get("content") === undefined) return false;
  const same = (field: "orgId" | "ownerId" | "workspaceId" | "agentId" | "sessionId") =>
    (memory.get(field) ?? undefined) === ownField(owner, field);
  if (!same("orgId")) return false;
  return ownField(owner, "ownerId") !== undefined
    ? same("ownerId")
    : same("ownerId") && same("workspaceId") && same("agentId") && same("sessionId");
}

function codeOf(error: unknown): string {
  const code = (error as { readonly code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,31}$/u.test(code) ? code : "unknown error";
}

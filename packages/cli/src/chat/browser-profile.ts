import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { ensurePrivateOmegaDir } from "./omega-dir.js";

export interface ChatBrowserProfileStore {
  readonly name: string;
  readonly path: string;
  /** The saved login, for a browser that opens now. */
  load(): unknown | undefined;
  /** The last clear before the last `load`: take it before you read a browser's state, and give both to `save`. */
  openedAfter(): string | undefined;
  /** Another chat, or this one, cleared the profile after the last `load`. */
  clearedSinceLoad(): boolean;
  /**
   * Write the state of a browser that opened after the clear `openedAfter`. Refused when the profile was cleared
   * since: that browser can still hold the login that was removed.
   */
  save(state: unknown, openedAfter: string | undefined): Promise<boolean>;
  /** Delete the saved login. False when there was none. Rejects when it could not be deleted. */
  clear(): Promise<boolean>;
}

/** Resolve a configured profile to an owner-only file under Omega's data directory. */
export function createChatBrowserProfile(
  name: string | undefined,
  env: NodeJS.ProcessEnv,
  workspaceRoot: string,
): ChatBrowserProfileStore | undefined {
  const trimmed = name?.trim();
  if (trimmed === undefined || trimmed.length === 0) return undefined;
  const key =
    trimmed.toLowerCase() === "workspace"
      ? `workspace-${createHash("sha256").update(path.resolve(workspaceRoot)).digest("hex").slice(0, 16)}`
      : slugifyProfileName(trimmed);
  if (key.length === 0) return undefined;
  const directory = path.join(connectHomeDir(env), "browser-profiles");
  const file = path.join(directory, `${key}.json`);
  // A new id with every clear, so every open chat can tell that its browser is older than the clear.
  const mark = path.join(directory, `${key}.cleared`);
  let openedAfter: string | undefined;
  const locked = async <T>(operation: () => T): Promise<T> => {
    ensurePrivateOmegaDir(directory);
    const { withFileLock } = await import("../connect/core-file-lock.js");
    return withFileLock(`${file}.lock`, async () => operation());
  };
  return {
    name: trimmed,
    path: file,
    load: () => {
      // The mark first: a clear in between then leaves this browser older than the clear, never newer.
      openedAfter = readMark(mark);
      return readPrivateJson(file);
    },
    openedAfter: () => openedAfter,
    clearedSinceLoad: () => openedAfter !== undefined && readMark(mark) !== openedAfter,
    save: async (state, after) => {
      if (after === undefined) return false;
      try {
        return await locked(() => readMark(mark) === after && writePrivateJson(file, state));
      } catch {
        return false;
      }
    },
    clear: () =>
      locked(() => {
        const saved = existsSync(file);
        // The mark first: cut off in between, no open chat can save the old login again.
        if (!writePrivateFile(mark, `${randomUUID()}\n`))
          throw new Error(`Could not write ${mark}.`);
        rmSync(file, { force: true });
        // And once more: a browser that opened just before the delete holds the old login and is older too.
        writePrivateFile(mark, `${randomUUID()}\n`);
        return saved;
      }),
  };
}

/** The id of the last clear; "" when there was none. A mark that cannot be read equals no other. */
function readMark(mark: string): string {
  try {
    return readFileSync(mark, "utf8").trim();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "" : randomUUID();
  }
}

function slugifyProfileName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function readPrivateJson(file: string): unknown | undefined {
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return undefined;
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function writePrivateJson(file: string, state: unknown): boolean {
  if (state === null || typeof state !== "object" || Array.isArray(state)) return false;
  return writePrivateFile(file, `${JSON.stringify(state, null, 2)}\n`);
}

function writePrivateFile(file: string, text: string): boolean {
  const directory = path.dirname(file);
  const temporary = path.join(
    directory,
    `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    ensurePrivateOmegaDir(directory);
    writeFileSync(temporary, text, {
      encoding: "utf8",
      mode: 0o600,
    });
    if (process.platform !== "win32") chmodSync(temporary, 0o600);
    renameSync(temporary, file);
    if (process.platform !== "win32") chmodSync(file, 0o600);
    return true;
  } catch {
    try {
      rmSync(temporary, { force: true });
    } catch {
      /* best effort */
    }
    return false;
  }
}

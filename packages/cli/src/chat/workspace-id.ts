/**
 * The id of a folder, which is the project id of its chats when no flag names another. It is apart from agent-runtime.ts so that a command can ask for it
 * without loading the chat.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const WORKSPACE_ID_FILE = "workspace-id";

/** What `readProjectId([], folder)` of agent-runtime.ts gives. Nothing is written. */
export function readFolderProjectId(folder: string): string {
  const root = path.resolve(folder);
  return resolveWorkspaceId(root, path.basename(root) || "default-project", false);
}

export function resolveWorkspaceId(workspaceRoot: string, fallback: string, save: boolean): string {
  const omegaDir = path.join(workspaceRoot, ".omega");
  const identityFile = path.join(omegaDir, WORKSPACE_ID_FILE);
  const persisted = isLink(omegaDir) ? fallback : readWorkspaceId(identityFile); // behind a link is another folder's id
  if (persisted !== undefined) {
    return persisted;
  }

  // A missing workspace (common in pure helper tests) must stay side-effect free. Runtime
  // workspaces get the marker created before their first session is written.
  try {
    if (!existsSync(workspaceRoot) || !lstatSync(workspaceRoot).isDirectory()) {
      return fallback;
    }
    if (save) mkdirSync(omegaDir, { recursive: true, mode: 0o700 });
    if (!lstatSync(omegaDir).isDirectory()) {
      return fallback;
    }
    const id = readEarlierFolderName(omegaDir) ?? fallback;
    if (!save) return id;
    writeFileSync(identityFile, `${id}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch {
    // A folder without .omega, read-only workspaces and concurrent first launches retain the in-memory fallback.
  }
  return readWorkspaceId(identityFile) ?? fallback;
}

/**
 * The name a folder had when it was renamed before it had an id: the one project of all its saved sessions, when the session
 * store was also set up in a folder of that name, which is gone. Any other name there came from --project, or cannot be told from
 * one that did; and a folder that is still there was copied, not renamed.
 */
function readEarlierFolderName(omegaDir: string): string | undefined {
  const store = path.join(omegaDir, "chat-sessions.v2");
  const read = (file: string): Record<string, unknown> =>
    JSON.parse(readFileSync(path.join(store, file), "utf8")) as Record<string, unknown>;
  try {
    const { source } = read("migration.json"); // <folder>/.omega/chat-sessions.json, written once by every release
    const { entries } = read("index.json");
    if (typeof source !== "string" || !Array.isArray(entries)) return undefined;
    const folder = path.dirname(path.dirname(source));
    const name = path.basename(folder);
    const saved = entries as ReadonlyArray<{ readonly projectId?: unknown } | null>;
    // A name the store masked is no name of a folder.
    return saved.length > 0 &&
      saved.every((row) => row?.projectId === name) &&
      isWorkspaceId(name) &&
      !name.includes("[redacted") &&
      !existsSync(folder)
      ? name
      : undefined;
  } catch {
    return undefined; // no store, or a damaged one: nothing shows an earlier name
  }
}

function readWorkspaceId(identityFile: string): string | undefined {
  try {
    const value = readFileSync(identityFile, "utf8").trim();
    return isWorkspaceId(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isWorkspaceId(value: string): boolean {
  return value.length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value);
}

function isLink(folder: string): boolean {
  try {
    return lstatSync(folder).isSymbolicLink(); // a junction too
  } catch {
    return false;
  }
}

import { chmod, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDurableRunRecord, type DurableRunRecord, type JsonObject } from "@omega/core";
import { knownSecretValues, stringifyRedacted } from "./connect/known-secret-values.js";
import { projectChatConfigPath } from "./chat/config.js";
import { mayClose } from "./chat/omega-dir.js";
import { peekChatSessions, resolveSessionStorePath } from "./chat/session-controls.js";
import { ownChatFiles } from "./chat/session-store-v2.js";
import { regExpTest } from "./own-fields.js";
import { ANY_KEY } from "./secret-key-starts.js";

export const PROJECT_ARCHIVE_PROTOCOL = "omega-project-snapshot/v1" as const;
const WORKSPACE_PLACEHOLDER = "$OMEGA_WORKSPACE";
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_SESSIONS = 10_000;
const CONFIG_KEYS = new Set([
  "backend",
  "model",
  "maxRetries",
  "plain",
  "learning",
  "memoryBlocks",
  "verifyGate",
  "finishGate",
  "verifyMode",
  "mcpDeferLoading",
  "telemetry",
  "thinking",
  "permissionMode",
  "societyAuto",
  "preactionDeny",
  "tokenBudget",
  "costBudgetUsd",
  "terminalPreferences",
  "browser",
  "gateway",
  "instructions",
  "setup",
]);
const DROPPED_KEYS =
  /^(?:mcpServers|connectors?|skills?|memory(?:Store|Path)?|(?:external)?RunHistory)$/iu;
const SECRET_KEY =
  /(?:api[-_]?key|secret|password|passwd|credential|authorization|cookie|private[-_]?key|access[-_]?token|refresh[-_]?token|token$)/iu;
const SECRET_VALUE =
  /(?:api[-_]?key|secret|password|passwd|credential|authorization|cookie|private[-_]?key)\s*(?:[:=]|\bis\b)|(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[0-9A-Za-z-]{16,}|Bearer\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----)/u;
const KNOWN_KEY = new RegExp(ANY_KEY);
interface ProjectArchive {
  readonly protocol: typeof PROJECT_ARCHIVE_PROTOCOL;
  readonly createdAt: string;
  readonly sourceProject: string;
  readonly config?: Record<string, unknown>;
  readonly sessions: readonly DurableRunRecord[];
}

interface ProjectCommandIo {
  readonly cwd?: string;
  readonly print?: (line: string) => void;
}

function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeKey(key: string): boolean {
  return key !== "__proto__" && key !== "prototype" && key !== "constructor";
}

function remapText(
  value: string,
  sourceRoot: string | undefined,
  targetRoot: string | undefined,
): string {
  if (sourceRoot !== undefined && path.isAbsolute(value)) {
    const resolvedSource = path.resolve(sourceRoot);
    const resolvedValue = path.resolve(value);
    const destination = targetRoot ?? WORKSPACE_PLACEHOLDER;
    if (resolvedValue === resolvedSource) return destination;
    if (resolvedValue.startsWith(`${resolvedSource}${path.sep}`)) {
      return path.join(destination, path.relative(resolvedSource, resolvedValue));
    }
  }
  return targetRoot === undefined ? value : value.replaceAll(WORKSPACE_PLACEHOLDER, targetRoot);
}

function sanitizeValue(
  value: unknown,
  sourceRoot?: string,
  targetRoot?: string,
  omitWorktrees = false,
): unknown {
  if (typeof value === "string") {
    const remapped =
      sourceRoot === undefined && targetRoot === undefined
        ? value
        : remapText(value, sourceRoot, targetRoot);
    return regExpTest(SECRET_VALUE, remapped) || regExpTest(KNOWN_KEY, remapped)
      ? "[redacted]"
      : remapped;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeValue(entry, sourceRoot, targetRoot, omitWorktrees));
  }
  if (!isRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (
      !safeKey(key) ||
      (omitWorktrees && (key === "worktree" || key === "recoveryPatch")) ||
      regExpTest(DROPPED_KEYS, key) ||
      regExpTest(SECRET_KEY, key)
    )
      continue;
    result[key] = sanitizeValue(child, sourceRoot, targetRoot, omitWorktrees);
  }
  return result;
}

function safeJson<T>(value: T, sourceRoot?: string, targetRoot?: string, omitWorktrees = false): T {
  const sanitized = sanitizeValue(value, sourceRoot, targetRoot, omitWorktrees);
  return JSON.parse(JSON.stringify(sanitized)) as T;
}

function projectConfig(value: unknown, sourceRoot: string): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const selected: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (CONFIG_KEYS.has(key) && !regExpTest(DROPPED_KEYS, key) && !regExpTest(SECRET_KEY, key)) {
      selected[key] = sanitizeValue(child, sourceRoot, undefined, false);
    }
  }
  return JSON.parse(stringifyRedacted(selected, [])) as Record<string, unknown>;
}

function archiveMetadata(record: DurableRunRecord, sourceRoot: string): JsonObject {
  const source = record.metadata ?? {};
  const metadata: Record<string, unknown> = {};
  for (const key of [
    "chatSessionId",
    "chatSessionProtocol",
    "projectId",
    "userId",
    "sessionTitle",
    "transcript",
    "backgroundTasks",
    "backgroundArtifacts",
  ]) {
    const child = own(source, key);
    if (child === undefined) continue;
    metadata[key] = sanitizeValue(
      child,
      sourceRoot,
      undefined,
      key === "backgroundTasks" || key === "backgroundArtifacts",
    );
  }
  return safeJson(metadata) as JsonObject;
}

function archiveRecord(record: DurableRunRecord, sourceRoot: string): DurableRunRecord {
  const sessionId = own(record.input, "sessionId");
  const userId = own(record.input, "userId");
  const input = {
    input: "",
    ...(typeof sessionId === "string" ? { sessionId } : {}),
    ...(typeof userId === "string" ? { userId } : {}),
    workspaceId: own(record.metadata ?? {}, "projectId") as string | undefined,
  };
  const value = {
    id: record.id,
    agent: safeJson(record.agent, sourceRoot, undefined, true),
    input: safeJson(input, sourceRoot),
    status: record.status,
    sessionId: record.sessionId,
    traceId: record.traceId,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
    ...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
    metadata: archiveMetadata(record, sourceRoot),
    checkpoints: [],
  };
  return JSON.parse(stringifyRedacted(JSON.parse(JSON.stringify(value)), [])) as DurableRunRecord;
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    )
      return false;
    throw error;
  }
}

async function assertRealDirectory(directory: string): Promise<void> {
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error(`omega project: expected a real directory: ${directory}`);
}

async function assertArchiveParent(file: string): Promise<void> {
  await assertRealDirectory(path.dirname(file));
  if (await exists(file))
    throw new Error(`omega project export: refusing to overwrite existing archive ${file}`);
}

async function readJsonFile(file: string): Promise<unknown> {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_ARCHIVE_BYTES)
    throw new Error(`omega project: archive must be a regular file of at most 64 MiB`);
  try {
    return JSON.parse(await readFile(file, "utf8")) as unknown;
  } catch {
    throw new Error(`omega project: archive is not valid JSON: ${file}`);
  }
}

async function readProjectConfig(
  root: string,
  sourceRoot: string,
): Promise<Record<string, unknown> | undefined> {
  const file = projectChatConfigPath(root);
  if (!(await exists(file))) return undefined;
  const parsed = parseJsonOfFile(await readTextFile(file), file);
  return projectConfig(parsed, sourceRoot);
}

async function readSessions(root: string): Promise<DurableRunRecord[]> {
  return peekChatSessions([], root);
}

/** Why saved chats stay out of the archive: a link that came with the project leads to them. */
async function chatsLeftOut(root: string): Promise<string | undefined> {
  return (await ownChatFiles(resolveSessionStorePath([], root)).catch(() => undefined))?.note;
}

export async function exportProjectArchive(
  archiveFile: string,
  cwd = process.cwd(),
): Promise<{ readonly archive: string; readonly sessions: number; readonly leftOut?: string }> {
  const root = path.resolve(cwd);
  await assertRealDirectory(root);
  const output = path.resolve(root, archiveFile);
  await assertArchiveParent(output);
  const sessions = (await readSessions(root))
    .slice(0, MAX_SESSIONS)
    .map((record) => archiveRecord(record, root));
  const config = await readProjectConfig(root, root);
  const values = await knownSecretValues(process.env);
  const archive: ProjectArchive = {
    protocol: PROJECT_ARCHIVE_PROTOCOL,
    createdAt: new Date().toISOString(),
    sourceProject: path.basename(root) || "project",
    ...(config === undefined ? {} : { config }),
    sessions,
  };
  const text = stringifyRedacted(archive, values, 2);
  await writeFile(output, `${text}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await chmod(output, 0o600).catch(() => undefined);
  const leftOut = await chatsLeftOut(root);
  return {
    archive: output,
    sessions: sessions.length,
    ...(leftOut !== undefined ? { leftOut } : {}),
  };
}

function validateArchive(value: unknown): ProjectArchive {
  if (
    !isRecord(value) ||
    own(value, "protocol") !== PROJECT_ARCHIVE_PROTOCOL ||
    !Array.isArray(own(value, "sessions"))
  ) {
    throw new Error("omega project import: unsupported project archive");
  }
  const sessions = own(value, "sessions") as unknown[];
  if (sessions.length > MAX_SESSIONS || sessions.some((entry) => !isDurableRunRecord(entry))) {
    throw new Error("omega project import: archive contains invalid session records");
  }
  const createdAt = own(value, "createdAt");
  const sourceProject = own(value, "sourceProject");
  if (typeof createdAt !== "string" || typeof sourceProject !== "string")
    throw new Error("omega project import: archive metadata is invalid");
  const config = own(value, "config");
  if (config !== undefined && !isRecord(config))
    throw new Error("omega project import: archive config is invalid");
  return {
    protocol: PROJECT_ARCHIVE_PROTOCOL,
    createdAt,
    sourceProject,
    ...(config === undefined ? {} : { config }),
    sessions: sessions as DurableRunRecord[],
  };
}

function importedMetadata(
  record: DurableRunRecord,
  targetProject: string,
  targetRoot: string,
): JsonObject {
  const source = record.metadata ?? {};
  const metadata: Record<string, unknown> = {};
  for (const key of [
    "chatSessionId",
    "chatSessionProtocol",
    "userId",
    "sessionTitle",
    "transcript",
    "backgroundTasks",
    "backgroundArtifacts",
  ]) {
    const child = own(source, key);
    if (child === undefined) continue;
    let next = sanitizeValue(
      child,
      undefined,
      targetRoot,
      key === "backgroundTasks" || key === "backgroundArtifacts",
    );
    if (key === "backgroundTasks" && Array.isArray(next)) {
      next = next.map((task) =>
        isRecord(task) && own(task, "status") === "running" ? { ...task, status: "stale" } : task,
      );
    }
    metadata[key] = next;
  }
  metadata.projectId = targetProject;
  return safeJson(metadata) as JsonObject;
}

function importRecord(
  record: DurableRunRecord,
  targetProject: string,
  targetRoot: string,
): DurableRunRecord {
  const status = record.status === "running" ? "failed" : record.status;
  const userId = own(record.input, "userId");
  return {
    id: record.id,
    agent: safeJson(record.agent, undefined, targetRoot, true),
    input: {
      input: "",
      ...(typeof userId === "string" ? { userId } : {}),
      sessionId: record.sessionId,
      workspaceId: targetProject,
    },
    status,
    sessionId: record.sessionId,
    traceId: record.traceId,
    createdAt: record.createdAt,
    updatedAt: new Date().toISOString(),
    ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
    ...(status === "failed" && record.status === "running"
      ? { error: "Imported snapshot; the previous process was not restored." }
      : {}),
    checkpoints: [],
    metadata: importedMetadata(record, targetProject, targetRoot),
  };
}

async function assertImportTarget(root: string): Promise<void> {
  await assertRealDirectory(root);
  const omega = path.join(root, ".omega");
  if (await exists(omega)) await assertRealDirectory(omega);
  const managed = ["chat-sessions.json", "chat-sessions.v2", "chat.config.json"];
  for (const item of managed) {
    if (await exists(path.join(omega, item)))
      throw new Error(`omega project import: refusing to overwrite existing .omega/${item}`);
  }
}

export async function importProjectArchive(
  archiveFile: string,
  cwd = process.cwd(),
): Promise<{
  readonly archive: string;
  readonly sessions: number;
  readonly staleTasks: number;
  /** Only for an archive with everything of a project. */
  readonly whole?: WholeProjectImport;
}> {
  const root = path.resolve(cwd);
  await assertImportTarget(root);
  const read = await readJsonFile(path.resolve(root, archiveFile));
  const whole = isWholeArchive(read) ? validateWholeArchive(read) : undefined;
  const archive = validateArchive(whole === undefined ? read : { ...whole, protocol: PROJECT_ARCHIVE_PROTOCOL });
  if (whole !== undefined) await assertNoneIsThere(root, whole);
  const targetProject = path.basename(root) || "project";
  const patches = whole === undefined ? undefined : patchPlaces(root, whole);
  const sessions = archive.sessions
    .map((record) => importRecord(record, targetProject, root))
    .map((record) => (patches === undefined ? record : withPatches(record, patches)));
  const staleTasks = sessions.reduce((count, record) => {
    const tasks = record.metadata?.["backgroundTasks"];
    return (
      count +
      (Array.isArray(tasks)
        ? tasks.filter((task) => isRecord(task) && own(task, "status") === "stale").length
        : 0)
    );
  }, 0);
  const omega = path.join(root, ".omega");
  const made = await mkdir(omega, { recursive: true, mode: 0o700 });
  if (mayClose(omega, made)) await chmod(omega, 0o700).catch(() => undefined);
  if (sessions.length > 0) {
    await writeFile(
      path.join(omega, "chat-sessions.json"),
      `${JSON.stringify(sessions, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
  }
  if (archive.config !== undefined) {
    const config = safeJson(archive.config, undefined, root, false);
    await writeFile(projectChatConfigPath(root), `${JSON.stringify(config, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
  }
  const restored = whole === undefined ? undefined : await restoreWholeProject(root, whole, patches!);
  return {
    archive: path.resolve(root, archiveFile),
    sessions: sessions.length,
    staleTasks,
    ...(restored !== undefined ? { whole: restored } : {}),
  };
}

export function projectArchiveHelp(): string {
  return [
    "omega project export <archive> [--full] [--json]",
    "omega project import <archive> [--json]",
    "",
    "Export or import a portable local project snapshot.",
    "Snapshots carry chat sessions, transcripts, resumable background task/artifact records, and .omega/chat.config.json.",
    "Credentials, connectors, memory, external run history, and live worktrees are never carried.",
    "--full adds the project's settings, skills, agents, workflows and rules under .omega, the changes that background tasks",
    "made in their worktrees (as patches), and a list of the extra folders to link again. What it leaves out, it names.",
    "Import targets the current directory and refuses to overwrite existing managed .omega state.",
    "",
  ].join("\n");
}

function parseProjectArgs(args: readonly string[]): {
  readonly action: "export" | "import";
  readonly archive: string;
  readonly json: boolean;
  readonly full: boolean;
} {
  const action = args[0];
  if (action !== "export" && action !== "import") throw new Error(projectArchiveHelp());
  const positional: string[] = [];
  let json = false;
  let full = false;
  for (const arg of args.slice(1)) {
    if (arg === "--json") json = true;
    else if (arg === "--full" && action === "export") full = true;
    else if (arg.startsWith("-")) throw new Error(projectArchiveHelp());
    else positional.push(arg);
  }
  if (positional.length !== 1) throw new Error(projectArchiveHelp());
  return { action, archive: positional[0]!, json, full };
}

export async function projectArchiveCommand(
  args: readonly string[],
  io: ProjectCommandIo = {},
): Promise<number> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    (io.print ?? ((line) => process.stdout.write(`${line}\n`)))(projectArchiveHelp());
    return 0;
  }
  const parsed = parseProjectArgs(args);
  const print = io.print ?? ((line) => process.stdout.write(`${line}\n`));
  if (parsed.action === "export" && parsed.full) {
    const result = await exportWholeProject(parsed.archive, io.cwd);
    print(parsed.json ? JSON.stringify({ action: parsed.action, ...result }) : wholeExportInWords(result));
  } else if (parsed.action === "export") {
    const result = await exportProjectArchive(parsed.archive, io.cwd);
    print(
      parsed.json
        ? JSON.stringify({
            action: parsed.action,
            archive: result.archive,
            sessions: result.sessions,
          })
        : `Exported project snapshot ${result.archive} (${result.sessions} session${result.sessions === 1 ? "" : "s"}).`,
    );
    if (result.leftOut !== undefined)
      process.stderr.write(`Some saved chats are not in the archive: ${result.leftOut}\n`);
  } else {
    const result = await importProjectArchive(parsed.archive, io.cwd);
    print(
      parsed.json
        ? JSON.stringify({
            action: parsed.action,
            archive: result.archive,
            sessions: result.sessions,
            staleTasks: result.staleTasks,
            ...result.whole,
          })
        : `Imported project snapshot ${result.archive} (${result.sessions} session${result.sessions === 1 ? "" : "s"}).${result.whole === undefined ? "" : `\n${wholeImportInWords(result.staleTasks, result.whole)}`}`,
    );
  }
  return 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { parseJsonOfFile, readTextFile } from "./json-file.js";

// Everything of a project -----------------------------------------------------------------------------------------------
// `omega project export --full` and `/export --archive`. The older archive stays as it was, and is still read.

export const WHOLE_PROJECT_ARCHIVE_PROTOCOL = "omega-project-archive/v2" as const;

/** What of `.omega` belongs to the project and may travel: files that a person writes. Everything else is named as left out. */
const CARRIED_FILES = new Set(["AGENTS.md", "hooks.json", "models.json", "permission-profiles.json", "team-policy.md"]);
const CARRIED_FOLDERS = new Set(["agents", "rules", "skills", "slash-commands", "workflows"]);
/** Carried in another part of the archive, or made again by itself: no reason to say anything about it. */
const SILENT = /^(?:chat\.config\.json|chat-sessions\..*|background-recovery|worktrees|cache|build-caches|compile-cache|\.gitignore|workspace-index\.json|.*\.lock|.*\.tmp.*)$/u;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 2_000;
const MAX_FOLDER_DEPTH = 8;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

interface CarriedFile {
  /** From `.omega`, with `/` between the folders. */
  readonly path: string;
  readonly text: string;
  readonly executable?: true;
}
interface CarriedWorktree {
  readonly sessionId: string;
  readonly taskId: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly files: number;
  readonly patch: string;
}
interface CarriedFolder {
  readonly path: string;
  readonly access: "read" | "write";
}
export interface LeftOutOfArchive {
  readonly what: string;
  readonly why: string;
}
interface WholeProjectArchive extends Omit<ProjectArchive, "protocol"> {
  readonly protocol: typeof WHOLE_PROJECT_ARCHIVE_PROTOCOL;
  readonly files: readonly CarriedFile[];
  readonly worktrees: readonly CarriedWorktree[];
  readonly folders: readonly CarriedFolder[];
  readonly leftOut: readonly LeftOutOfArchive[];
}

export interface WholeProjectExport {
  readonly archive: string;
  readonly sessions: number;
  readonly files: number;
  readonly worktrees: number;
  readonly folders: number;
  readonly leftOut: readonly LeftOutOfArchive[];
}
export interface WholeProjectImport {
  readonly files: number;
  readonly worktrees: number;
  /** The folders outside the project that the chats could use: each is to be added again by the person. */
  readonly relink: readonly (CarriedFolder & { readonly isHere: boolean })[];
  readonly leftOut: readonly LeftOutOfArchive[];
}

export interface WholeProjectOptions {
  /** The folders that the running chat was given besides its project. */
  readonly extraReadDirs?: readonly string[];
  readonly extraWritableDirs?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

/** One archive with the chats, the background tasks and their changes, the links and the settings of the project at `cwd`. */
export async function exportWholeProject(
  archiveFile: string,
  cwd = process.cwd(),
  options: WholeProjectOptions = {},
): Promise<WholeProjectExport> {
  const root = path.resolve(cwd);
  await assertRealDirectory(root);
  const output = path.resolve(root, archiveFile);
  await assertArchiveParent(output);
  const values = await knownSecretValues(options.env ?? process.env);
  const leftOut: LeftOutOfArchive[] = [
    { what: "sign-ins, keys and connected apps", why: "they belong to a person and a computer; connect them again" },
    { what: "memory and run history", why: "they are not part of a project's archive" },
  ];
  const records = await readSessions(root);
  if (records.length > MAX_SESSIONS) leftOut.push({ what: `${records.length - MAX_SESSIONS} older chats`, why: `an archive holds ${MAX_SESSIONS}` });
  const chats = await chatsLeftOut(root);
  if (chats !== undefined) leftOut.push({ what: "some saved chats", why: chats });
  const kept = records.filter((_, at) => at < MAX_SESSIONS);
  const config = await readProjectConfig(root, root);
  const files = await projectFiles(root, values, leftOut);
  const worktrees = await worktreeChanges(root, kept, values, leftOut);
  const folders = extraFolders(root, options);
  const archive: WholeProjectArchive = {
    protocol: WHOLE_PROJECT_ARCHIVE_PROTOCOL,
    createdAt: new Date().toISOString(),
    sourceProject: path.basename(root) || "project",
    ...(config === undefined ? {} : { config }),
    sessions: kept.map((record) => archiveRecord(record, root)),
    files,
    worktrees,
    folders,
    leftOut,
  };
  const text = `${stringifyRedacted(archive, values, 2)}\n`;
  // The files and patches hold no secret (they were left out otherwise). An archive that restores something else is none.
  const written = JSON.parse(text) as WholeProjectArchive;
  const isWhole = files.every((file, at) => written.files[at]?.text === file.text && written.files[at]?.path === file.path)
    && worktrees.every((one, at) => written.worktrees[at]?.patch === one.patch);
  if (!isWhole) throw new Error("omega project export: a file of the project would not come back as it is, so nothing was saved.");
  if (Buffer.byteLength(text) > MAX_ARCHIVE_BYTES)
    throw new Error("omega project export: this project is too large for one archive of 64 MiB. Without --full only its chats and settings are saved.");
  await writeFile(output, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await chmod(output, 0o600).catch(() => undefined);
  return { archive: output, sessions: kept.length, files: files.length, worktrees: worktrees.length, folders: folders.length, leftOut };
}

/**
 * Whether a text holds a key or a password: a file or a patch is not cut then, it stays out as a whole. What the masking of the
 * whole archive would change counts too, whatever it takes it for: a patch with one word replaced restores nothing.
 */
function holdsSecret(text: string, values: readonly string[]): boolean {
  if ((JSON.parse(stringifyRedacted({ text, patch: text }, values)) as { text: unknown; patch: unknown }).text !== text) return true;
  return values.some((value) => value.length >= 6 && text.includes(value)) || regExpTest(SECRET_TOKEN, text) || regExpTest(KNOWN_KEY, text);
}
/** The shapes of keys in {@link SECRET_VALUE}, without its words: a skill may well say "password:". */
const SECRET_TOKEN =
  /sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[0-9A-Za-z-]{16,}|Bearer\s+[A-Za-z0-9._~+/-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/u;

async function projectFiles(root: string, values: readonly string[], leftOut: LeftOutOfArchive[]): Promise<CarriedFile[]> {
  const omega = path.join(root, ".omega");
  const files: CarriedFile[] = [];
  const stat = await lstat(omega).catch(() => undefined);
  if (stat === undefined) return files;
  if (!stat.isDirectory()) {
    leftOut.push({ what: ".omega", why: "it is a link, which may lead out of the project" });
    return files;
  }
  const take = async (relative: string, depth: number): Promise<void> => {
    const place = path.join(omega, ...relative.split("/"));
    const skip = (why: string): void => void leftOut.push({ what: `.omega/${relative}`, why });
    const info = await lstat(place);
    if (info.isSymbolicLink()) return skip("it is a link");
    if (info.isDirectory()) {
      if (depth >= MAX_FOLDER_DEPTH) return skip("it lies too deep");
      for (const name of (await readdir(place)).sort()) if (name !== ".DS_Store") await take(`${relative}/${name}`, depth + 1);
      return;
    }
    if (!info.isFile()) return skip("it is no file");
    if (info.size > MAX_FILE_BYTES) return skip("it is larger than 1 MiB");
    if (files.length >= MAX_FILES) return skip(`an archive holds ${MAX_FILES} files`);
    const bytes = await readFile(place);
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes) || text.includes("\u0000")) return skip("it is no text");
    if (holdsSecret(text, values)) return skip("it holds a key or a password");
    files.push({ path: relative, text, ...((info.mode & 0o100) !== 0 ? { executable: true as const } : {}) });
  };
  for (const name of (await readdir(omega)).sort()) {
    if (CARRIED_FILES.has(name) || CARRIED_FOLDERS.has(name)) await take(name, 0);
    else if (!regExpTest(SILENT, name)) leftOut.push({ what: `.omega/${name}`, why: "it is not carried: it holds approvals, history or other things of this computer" });
  }
  return files;
}

/** The background tasks and results of a chat, as they were saved. */
function lanesOf(record: DurableRunRecord): readonly { readonly taskId: string; readonly lane: Record<string, unknown> }[] {
  const metadata = record.metadata ?? {};
  const list = (key: string): Record<string, unknown>[] => {
    const value = own(metadata, key);
    return Array.isArray(value) ? value.filter(isRecord) : [];
  };
  return [
    ...list("backgroundTasks").map((lane) => ({ taskId: own(lane, "id"), lane })),
    ...list("backgroundArtifacts").map((lane) => ({ taskId: own(lane, "taskId"), lane })),
  ].filter((one): one is { taskId: string; lane: Record<string, unknown> } => typeof one.taskId === "string" && regExpTest(TASK_ID, one.taskId));
}

/**
 * What the tasks changed in their own checkouts, as patches. A checkout is not carried itself: it is a copy of the repository on
 * this computer, and its files stand nowhere else until somebody takes them.
 */
async function worktreeChanges(
  root: string,
  records: readonly DurableRunRecord[],
  values: readonly string[],
  leftOut: LeftOutOfArchive[],
): Promise<CarriedWorktree[]> {
  const found: CarriedWorktree[] = [];
  const seen = new Set<string>();
  for (const record of records)
    for (const { taskId, lane } of lanesOf(record)) {
      const key = patchKey(record.sessionId ?? "", taskId);
      const worktree = own(lane, "worktree");
      const saved = own(lane, "recoveryPatch");
      if (seen.has(key) || (!isRecord(worktree) && !isRecord(saved))) continue;
      seen.add(key);
      const skip = (why: string): void => void leftOut.push({ what: `the changes of the background task ${taskId}`, why });
      const text = (value: unknown): string => (typeof value === "string" ? value : "");
      const patch = await patchOf(root, taskId, worktree, saved);
      if (patch === undefined) skip("its checkout is gone, or its changes do not fit into a patch");
      else if (patch.files === 0) continue; // it changed nothing
      else if (holdsSecret(patch.text, values)) skip("they hold a key or a password");
      else
        found.push({
          sessionId: record.sessionId ?? "",
          taskId,
          branch: isRecord(worktree) ? text(own(worktree, "branch")) : "",
          baseRef: isRecord(worktree) ? text(own(worktree, "baseRef")) : "",
          files: patch.files,
          patch: patch.text,
        });
    }
  return found;
}

async function patchOf(root: string, taskId: string, worktree: unknown, saved: unknown): Promise<{ readonly text: string; readonly files: number } | undefined> {
  const checkout = isRecord(worktree) ? own(worktree, "path") : undefined;
  const previous = isRecord(saved) ? await savedPatch(root, saved) : undefined;
  const { exportBackgroundWorktreePatch } = await import("./chat/background-worktrees.js");
  const made =
    typeof checkout === "string"
      ? await exportBackgroundWorktreePatch({ workspaceRoot: root, taskId, worktree: { path: checkout }, ...(previous !== undefined ? { previous } : {}) })
      : undefined;
  const patch = made ?? previous;
  if (patch === undefined) return undefined;
  if (patch.files === 0) return { text: "", files: 0 };
  const bytes = await readFile(patch.path).catch(() => undefined);
  if (made !== undefined && made.path !== previous?.path) await rm(made.path, { force: true }); // written for this archive only: an export leaves the project as it was
  const text = bytes?.toString("utf8");
  // A file in another encoding would come out changed.
  return text === undefined || !Buffer.from(text, "utf8").equals(bytes!) ? undefined : { text, files: patch.files };
}

/** A patch that a record names counts only where Omega saves them: a record can name any file. */
async function savedPatch(root: string, saved: Record<string, unknown>) {
  const [file, files, bytes, createdAt] = ["path", "files", "bytes", "createdAt"].map((key) => own(saved, key));
  if (typeof file !== "string" || typeof files !== "number" || typeof bytes !== "number" || typeof createdAt !== "string") return undefined;
  if (path.dirname(path.resolve(file)) !== path.join(root, ".omega", "background-recovery")) return undefined;
  // Not through a link, of the file or of a folder above it: that could lead to any file of this computer.
  const place = await realpath(file).catch(() => undefined);
  if (place !== path.join(await realpath(root), ".omega", "background-recovery", path.basename(file)) || !(await stat(place)).isFile()) return undefined;
  return { path: path.resolve(file), files, bytes, createdAt };
}

function extraFolders(root: string, { extraReadDirs = [], extraWritableDirs = [] }: WholeProjectOptions): CarriedFolder[] {
  const folders = new Map<string, CarriedFolder>();
  for (const [access, dirs] of [["read", extraReadDirs], ["write", extraWritableDirs]] as const)
    for (const dir of dirs) {
      const place = remapText(path.resolve(root, dir), root, undefined);
      folders.set(place, { path: place, access });
    }
  return [...folders.values()];
}

const isWholeArchive = (value: unknown): value is Record<string, unknown> => isRecord(value) && own(value, "protocol") === WHOLE_PROJECT_ARCHIVE_PROTOCOL;

/** An archive may come from anybody. Only names that an export makes are taken, so none of them leads out of `.omega`. */
function validateWholeArchive(value: Record<string, unknown>): WholeProjectArchive {
  const list = <T>(key: string, isOne: (entry: Record<string, unknown>) => boolean, most: number): T[] => {
    const entries = own(value, key);
    if (!Array.isArray(entries) || entries.length > most || !entries.every((entry) => isRecord(entry) && isOne(entry)))
      throw new Error(`omega project import: archive contains invalid ${key}`);
    return entries as T[];
  };
  const isText = (entry: Record<string, unknown>, ...keys: readonly string[]): boolean => keys.every((key) => typeof own(entry, key) === "string");
  const files = list<CarriedFile>("files", (entry) => isText(entry, "path", "text") && isCarriedPath(own(entry, "path") as string), MAX_FILES);
  if (new Set(files.map((file) => file.path.toLowerCase())).size !== files.length) throw new Error("omega project import: archive contains a file twice");
  return {
    ...(value as unknown as WholeProjectArchive),
    files,
    worktrees: list<CarriedWorktree>(
      "worktrees",
      (entry) => isText(entry, "sessionId", "taskId", "branch", "baseRef", "patch") && regExpTest(TASK_ID, own(entry, "taskId") as string) && Number.isSafeInteger(own(entry, "files")),
      MAX_SESSIONS,
    ),
    folders: list<CarriedFolder>("folders", (entry) => isText(entry, "path") && ["read", "write"].includes(own(entry, "access") as string), MAX_FILES),
    leftOut: list<LeftOutOfArchive>("leftOut", (entry) => isText(entry, "what", "why"), MAX_SESSIONS),
  };
}

function isCarriedPath(relative: string): boolean {
  const parts = relative.split("/");
  const isPlain = parts.every((part) => part !== "" && part !== "." && part !== ".." && !/[\\:\p{Cc}]/u.test(part) && !/[ .]$/u.test(part));
  if (!isPlain || parts.length > MAX_FOLDER_DEPTH + 1) return false;
  return parts.length === 1 ? CARRIED_FILES.has(parts[0]!) : CARRIED_FOLDERS.has(parts[0]!);
}

/** Nothing is written when one of the files is there already: half an import would be worse than none. */
async function assertNoneIsThere(root: string, { files }: WholeProjectArchive): Promise<void> {
  for (const { path: relative } of files)
    if (await exists(path.join(root, ".omega", ...relative.split("/")))) throw new Error(`omega project import: refusing to overwrite existing .omega/${relative}`);
}

type PatchPlaces = ReadonlyMap<string, { readonly path: string; readonly createdAt: string; readonly files: number; readonly bytes: number }>;
/** The id of a task has no blank in it ({@link TASK_ID}), so two pairs never give the same text. */
const patchKey = (sessionId: string, taskId: string): string => `${taskId} ${sessionId}`;

function patchPlaces(root: string, { worktrees, createdAt }: WholeProjectArchive): PatchPlaces {
  return new Map(
    worktrees.map(({ sessionId, taskId, files, patch }, at) => [
      patchKey(sessionId, taskId),
      { path: path.join(root, ".omega", "background-recovery", `${taskId}-imported-${at + 1}.patch`), createdAt, files, bytes: Buffer.byteLength(patch) },
    ]),
  );
}

/** Each task names the patch with its changes, as one whose checkout Omega has cleared away: `/task` shows it, and `/resume-task` starts anew. */
function withPatches(record: DurableRunRecord, patches: PatchPlaces): DurableRunRecord {
  const metadata: Record<string, unknown> = { ...record.metadata };
  for (const [key, id] of [["backgroundTasks", "id"], ["backgroundArtifacts", "taskId"]] as const) {
    const lanes = own(metadata, key);
    if (!Array.isArray(lanes)) continue;
    metadata[key] = lanes.map((lane) => {
      const patch = isRecord(lane) ? patches.get(patchKey(record.sessionId ?? "", String(own(lane, id)))) : undefined;
      return patch === undefined ? lane : { ...(lane as object), recoveryPatch: patch };
    });
  }
  return { ...record, metadata: metadata as JsonObject };
}

async function restoreWholeProject(root: string, archive: WholeProjectArchive, patches: PatchPlaces): Promise<WholeProjectImport> {
  const write = async (parts: readonly string[], name: string, text: string, mode: number): Promise<void> => {
    const folder = containedWorkspaceDir(root, [".omega", ...parts]);
    if (folder === undefined) throw new Error(`omega project import: .omega/${parts.join("/")} is a link or no folder`);
    await writeFile(path.join(folder, name), text, { encoding: "utf8", mode, flag: "wx" });
  };
  for (const { path: relative, text, executable } of archive.files) {
    const parts = relative.split("/");
    await write(parts.filter((_, at) => at < parts.length - 1), parts.at(-1)!, text, executable === true ? 0o700 : 0o600);
  }
  for (const { sessionId, taskId, patch } of archive.worktrees)
    await write(["background-recovery"], path.basename(patches.get(patchKey(sessionId, taskId))!.path), patch, 0o600);
  const relink = await Promise.all(
    archive.folders.map(async ({ path: named, access }) => {
      const place = remapText(named, undefined, root);
      return { path: place, access, isHere: (await stat(place).catch(() => undefined))?.isDirectory() === true };
    }),
  );
  return { files: archive.files.length, worktrees: archive.worktrees.length, relink, leftOut: archive.leftOut };
}

const counted = (count: number, one: string, more = `${one}s`): string => `${count} ${count === 1 ? one : more}`;
const leftOutLines = (leftOut: readonly LeftOutOfArchive[]): string[] =>
  leftOut.length === 0 ? [] : ["Not in it:", ...leftOut.map(({ what, why }) => `  ${printableName(what)}: ${printableName(why)}`)];

/** For a person, in the terminal and in the chat. */
export function wholeExportInWords(result: WholeProjectExport): string {
  return [
    `Saved this project in ${printableName(result.archive)}: ${counted(result.sessions, "chat")}, ${counted(result.files, "file")} of .omega, the changes of ${counted(result.worktrees, "background task")}, ${counted(result.folders, "extra folder")}.`,
    ...leftOutLines(result.leftOut),
    "To restore it, in the new folder: omega project import <archive>",
  ].join("\n");
}

function wholeImportInWords(staleTasks: number, { files, worktrees, relink, leftOut }: WholeProjectImport): string {
  return [
    `Restored ${counted(files, "file")} of .omega and the changes of ${counted(worktrees, "background task")}.`,
    ...(staleTasks === 0 ? [] : [`${counted(staleTasks, "task")} had not ended. In the chat, /tasks lists them and /resume-task <id> goes on with one.`]),
    ...(relink.length === 0 ? [] : [
      "Folders that the chats could use besides the project. Add the ones you want again, in the chat:",
      ...relink.map(({ path: folder, access, isHere }) => `  /add-dir ${access === "write" ? "--write " : ""}${printableName(folder)}${isHere ? "" : " (not on this computer)"}`),
    ]),
    ...leftOutLines(leftOut),
  ].join("\n");
}

import { readdir, realpath, rm, stat } from "node:fs/promises";
import { containedWorkspaceDir } from "./chat/contained-workspace-dir.js";
import { printableName } from "./consent-text.js";

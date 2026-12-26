/**
 * item 2: the live view of running local chat sessions (`omega sessions --live`, `/sessions live`).
 *
 * Each running `omega chat` (line mode or full screen) keeps one small JSON file under the Omega home,
 * `live-sessions/<pid>.json`, with its folder, session, state, cost so far and pending approvals. The file
 * is rewritten when one of those changes and removed when the chat exits. A reader lists the files and drops
 * any whose process is gone (a crash leaves its file behind; the next listing deletes it).
 *
 * Local machine only: nothing here is sent anywhere. Only a chat that opted in to messaging
 * (`--session-messaging`) also keeps a bounded, secret-redacted copy of its latest prompt and reply, and only
 * `omega sessions inspect` from the same workspace shows it; the listings leave it out.
 */
import { execFileSync } from "../own-programs.js"; import { hasGit } from "./repository-on-disk.js";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { redactSecretsInText } from "@omega/core";
import { environmentSecretValues } from "../connect/known-secret-values.js";
import { connectHomeDir } from "../connect/store.js";
import { ownField } from "../own-fields.js";

export const LIVE_SESSION_PROTOCOL = "omega-live-session/v1";
/** Keep the live registry useful for handoff without turning it into a transcript store. */
export const LIVE_SESSION_TEXT_LIMIT = 8_000;
export const LIVE_SESSION_MESSAGE_PROTOCOL = "omega-live-session-message/v1";

export type LiveSessionState = "starting" | "idle" | "working" | "waiting-approval";

export interface LiveSessionMessage {
  readonly protocol: typeof LIVE_SESSION_MESSAGE_PROTOCOL;
  readonly id: string;
  readonly fromPid: number;
  readonly fromSessionId: string;
  readonly toSessionId: string;
  readonly workspace: string;
  readonly text: string;
  readonly createdAt: string;
}

export interface LiveSessionEntry {
  readonly protocol: typeof LIVE_SESSION_PROTOCOL;
  readonly pid: number;
  readonly sessionId: string;
  readonly workspace: string;
  readonly surface: "line" | "fullscreen";
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly state: LiveSessionState;
  readonly costUsd: number;
  readonly costPriced: boolean;
  readonly pendingApprovals: number;
  /** A 0600 local socket for automation to submit prompts without typing into the composer. */
  readonly controlSocket?: string;
  readonly model?: string;
  /** Set when the chat runs in a worktree it was started with (`omega chat --worktree <name>`). */
  readonly worktree?: string;
  /** False when this surface asks its approvals inline and does not count them (line mode). */
  readonly approvalsTracked?: false;
  /** True only when this chat explicitly opted in to local cross-session messaging. */
  readonly messaging?: true; /** Its saves add to what others saved in the session. An older version writes over it. */ readonly mergesSaves?: true; readonly messagingRefused?: string; // why it takes no message all the same
  /** The latest user input, bounded before it is written to disk. */
  readonly lastPrompt?: string;
  /** The latest settled assistant output, bounded before it is written to disk. */
  readonly lastReply?: string;
}

export interface LiveSessionUpdate {
  readonly sessionId?: string;
  readonly state?: LiveSessionState;
  readonly costUsd?: number;
  readonly costPriced?: boolean;
  readonly pendingApprovals?: number;
  readonly model?: string;
  readonly lastPrompt?: string;
  readonly lastReply?: string;
}

export interface LiveSessionHandle {
  readonly file: string;
  update(change: LiveSessionUpdate): void;
  /** Count one more (+1) or one fewer (-1) pending approval. */
  approval(delta: 1 | -1): void;
  /** Subscribe to messages sent by another opted-in chat in this workspace. */
  onMessage(handler: (message: LiveSessionMessage) => void): () => void;
  close(): void;
}

export interface SendLiveSessionMessageInput {
  readonly target: LiveSessionEntry;
  readonly text: string;
  readonly workspace: string;
  readonly fromSessionId?: string;
  readonly fromPid?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
}

export function liveSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "live-sessions");
}

export function liveSessionMessagesDir(pid: number, env: NodeJS.ProcessEnv): string {
  return path.join(connectHomeDir(env), "live-session-messages", String(pid));
}

export function liveSessionMessagingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMEGA_SESSION_MESSAGING === "1";
}

/** Send a message to an explicitly opted-in chat. The receiver's normal turn and approval gates still apply. */
export function sendLiveSessionMessage(input: SendLiveSessionMessageInput): LiveSessionMessage {
  if (input.target.messaging !== true) {
    throw new Error(`Session ${input.target.sessionId} has not opted in to messaging.`);
  }
  if (path.resolve(input.workspace) !== path.resolve(input.target.workspace)) {
    throw new Error("Cross-session messages are limited to chats in the same workspace.");
  }
  if (input.target.messagingRefused !== undefined) {
    throw new Error(`Session ${input.target.sessionId} takes no messages: ${input.target.messagingRefused}.`);
  }
  const env = input.env ?? process.env;
  const message: LiveSessionMessage = {
    protocol: LIVE_SESSION_MESSAGE_PROTOCOL,
    id: randomUUID(),
    fromPid: input.fromPid ?? process.pid,
    fromSessionId: input.fromSessionId ?? "omega-cli",
    toSessionId: input.target.sessionId,
    workspace: path.resolve(input.workspace),
    text: boundedLiveText(input.text),
    createdAt: (input.now ?? (() => new Date()))().toISOString()
  };
  const dir = liveSessionMessagesDir(input.target.pid, env);
  const file = path.join(dir, `${message.createdAt.replace(/[^0-9]/g, "")}-${message.id}.json`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(message)}\n`, { mode: 0o600 });
  renameSync(temp, file);
  return message;
}

export interface RegisterLiveSessionInput {
  readonly sessionId: string;
  readonly workspace: string;
  readonly surface: LiveSessionEntry["surface"];
  readonly env?: NodeJS.ProcessEnv;
  readonly pid?: number;
  readonly now?: () => Date;
  readonly model?: string;
  readonly controlSocket?: string;
  readonly worktree?: string;
  readonly approvalsTracked?: boolean;
  readonly messaging?: boolean;
  /** Why this chat takes no message, asked before the first one; null until that is known. The sender is told. */
  readonly messageRefusal?: () => string | null | undefined;
}

/**
 * The folders a chat was started in, one small file for each under the Omega home, newest first by its date. The trust log
 * knows only folders that somebody answered for; the list of chats in other folders also wants the others. It allows nothing.
 */
const CHAT_FOLDERS_AT_MOST = 300;
const chatFoldersDir = (env: NodeJS.ProcessEnv): string => path.join(connectHomeDir(env), "chat-folders");

function noteChatFolder(workspace: string, env: NodeJS.ProcessEnv): void {
  const folder = path.resolve(workspace);
  const file = path.join(chatFoldersDir(env), `${createHash("sha256").update(folder).digest("hex").slice(0, 16)}.json`);
  try {
    mkdirSync(chatFoldersDir(env), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify({ folder })}\n`, { mode: 0o600 });
  } catch {
    // The chat works without it; its folder is only missing in the list of another one.
  }
}

export function notedChatFolders(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const dir = chatFoldersDir(env);
  try {
    return readdirSync(dir)
      .filter((name) => /^[0-9a-f]{16}\.json$/u.test(name))
      .map((name) => ({ file: path.join(dir, name), at: lstatSync(path.join(dir, name)).mtimeMs }))
      .sort((left, right) => right.at - left.at)
      .filter(({ file }, index) => {
        if (index < CHAT_FOLDERS_AT_MOST) return true;
        rmSync(file, { force: true }); // the notes of long ago go, so that they never add up
        return false;
      })
      .flatMap(({ file }) => {
        try {
          const read: unknown = JSON.parse(readFileSync(file, "utf8"));
          const folder = read !== null && typeof read === "object" ? ownField(read as { readonly folder?: unknown }, "folder") : undefined;
          return typeof folder === "string" ? [folder] : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/**
 * Write this chat's entry and return the handle that keeps it current. Never throws: a chat whose Omega home
 * cannot be written runs exactly as before and is simply missing from the live view.
 */
export function registerLiveSession(input: RegisterLiveSessionInput): LiveSessionHandle {
  noteChatFolder(input.workspace, input.env ?? process.env);
  const env = input.env ?? process.env;
  const pid = input.pid ?? process.pid;
  const now = input.now ?? (() => new Date());
  const dir = liveSessionsDir(env);
  const file = path.join(dir, `${pid}.json`);
  const startedAt = now().toISOString();
  const worktree = input.worktree ?? /[\\/]\.omega[\\/]worktrees[\\/]([^\\/]+)$/.exec(path.resolve(input.workspace))?.[1];
  let entry: LiveSessionEntry = {
    protocol: LIVE_SESSION_PROTOCOL,
    pid,
    sessionId: input.sessionId,
    workspace: path.resolve(input.workspace),
    surface: input.surface,
    startedAt,
    updatedAt: startedAt,
    state: "starting",
    costUsd: 0,
    costPriced: false,
    pendingApprovals: 0,
    ...(input.controlSocket !== undefined ? { controlSocket: input.controlSocket } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(worktree !== undefined ? { worktree } : {}),
    ...(input.approvalsTracked === false ? { approvalsTracked: false as const } : {}),
    ...(input.messaging === true ? { messaging: true as const } : {}), mergesSaves: true
  };
  let closed = false;
  let open = false;
  const messageHandlers = new Set<(message: LiveSessionMessage) => void>();
  const pollMessages = (): void => {
    if (closed || input.messaging !== true) return;
    if (!open && entry.messagingRefused === undefined) {
      const refusal = input.messageRefusal?.();
      if (refusal === null) return; // the messages wait
      open = refusal === undefined;
      if (refusal !== undefined) {
        entry = { ...entry, messagingRefused: refusal };
        write();
      }
    }
    if (!open) return; // a command could have put a link here, so nothing is read and nothing is deleted
    const messageDir = liveSessionMessagesDir(pid, env);
    let names: string[];
    try { if (!lstatSync(messageDir).isDirectory()) return; names = readdirSync(messageDir); } catch { return; }
    for (const name of names.sort()) {
      if (!name.endsWith(".json")) continue;
      const filePath = path.join(messageDir, name);
      let message: LiveSessionMessage;
      try {
        const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid message");
        const value = parsed as Partial<LiveSessionMessage>;
        if (value.protocol !== LIVE_SESSION_MESSAGE_PROTOCOL || typeof value.text !== "string" ||
            typeof value.fromSessionId !== "string" || typeof value.toSessionId !== "string" ||
            value.toSessionId !== entry.sessionId || value.workspace !== entry.workspace) throw new Error("invalid message");
        message = { ...value, text: boundedLiveText(value.text) } as LiveSessionMessage;
      } catch {
        try { rmSync(filePath, { force: true }); } catch { /* another reader removed it */ }
        continue;
      }
      try {
        for (const handler of [...messageHandlers]) handler(message);
        rmSync(filePath, { force: true });
      } catch {
        // Keep a message when a consumer failed; the next poll can deliver it again.
      }
    }
  };
  const messageTimer = input.messaging === true ? setInterval(pollMessages, 250) : undefined;
  messageTimer?.unref?.();
  const write = (): void => {
    if (closed) return;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      renameSync(temp, file);
    } catch {
      // The live view is a convenience: a failed write never affects the chat.
    }
  };
  // Prompt and reply text is kept only for a chat that opted in to messaging, with secrets masked.
  const liveText = (text: string | undefined): string | undefined =>
    text === undefined || entry.messaging !== true ? undefined : boundedLiveText(redactSecretsInText(text, { values: environmentSecretValues(env) }));
  const apply = (change: LiveSessionUpdate): void => {
    const changedSessionId = ownField(change, "sessionId");
    const lastPrompt = liveText(change.lastPrompt);
    const lastReply = liveText(change.lastReply);
    const next: LiveSessionEntry = {
      ...entry,
      ...(changedSessionId !== undefined ? { sessionId: changedSessionId } : {}),
      ...(change.state !== undefined ? { state: change.state } : {}),
      ...(change.costUsd !== undefined && Number.isFinite(change.costUsd) ? { costUsd: change.costUsd } : {}),
      ...(change.costPriced !== undefined ? { costPriced: change.costPriced } : {}),
      ...(change.pendingApprovals !== undefined ? { pendingApprovals: Math.max(0, change.pendingApprovals) } : {}),
      ...(change.model !== undefined ? { model: change.model } : {}),
      ...(lastPrompt !== undefined ? { lastPrompt } : {}),
      ...(lastReply !== undefined ? { lastReply } : {})
    };
    const effectiveState: LiveSessionState = next.pendingApprovals > 0 ? "waiting-approval" : next.state === "waiting-approval" ? "working" : next.state;
    const candidate = { ...next, state: effectiveState };
    if (sameEntry(candidate, entry)) return;
    entry = { ...candidate, updatedAt: now().toISOString() };
    write();
  };
  write();
  return {
    file,
    update: apply,
    approval(delta) {
      apply({ pendingApprovals: entry.pendingApprovals + delta });
    },
    onMessage(handler) {
      if (input.messaging !== true) return () => undefined;
      messageHandlers.add(handler);
      pollMessages();
      return () => { messageHandlers.delete(handler); };
    },
    close() {
      if (closed) return;
      closed = true;
      if (messageTimer !== undefined) clearInterval(messageTimer);
      messageHandlers.clear();
      try { rmSync(file, { force: true }); } catch { /* already gone */ }
      if (open) try { rmSync(liveSessionMessagesDir(pid, env), { recursive: true, force: true }); } catch { /* already gone */ }
    }
  };
}

function sameEntry(left: LiveSessionEntry, right: LiveSessionEntry): boolean {
  return left.sessionId === right.sessionId && left.state === right.state && left.costUsd === right.costUsd &&
    left.costPriced === right.costPriced && left.pendingApprovals === right.pendingApprovals && left.model === right.model &&
    left.lastPrompt === right.lastPrompt && left.lastReply === right.lastReply;
}

function boundedLiveText(text: string): string {
  if (text.length <= LIVE_SESSION_TEXT_LIMIT) return text;
  const marker = "[truncated]\n";
  return `${marker}${text.slice(-(LIVE_SESSION_TEXT_LIMIT - marker.length))}`;
}

/** True when a process with this pid is running (a permission error still means it exists). */
export function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

/**
 * The running chat sessions on this machine, newest first. Entries whose process is gone are removed
 * (unless `prune` is false) and never listed.
 */
export function listLiveSessions(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly isAlive?: (pid: number) => boolean;
  readonly prune?: boolean;
} = {}): LiveSessionEntry[] {
  const dir = liveSessionsDir(options.env ?? process.env);
  const isAlive = options.isAlive ?? processIsAlive;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: LiveSessionEntry[] = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    const file = path.join(dir, name);
    const entry = readEntry(file);
    if (entry === undefined || !isAlive(entry.pid)) {
      if (options.prune !== false) {
        try { rmSync(file, { force: true }); } catch { /* another reader removed it */ }
      }
      continue;
    }
    out.push(entry);
  }
  return out.sort((left, right) => right.startedAt.localeCompare(left.startedAt));
}

/**
 * What a chat that starts in `workspace` says when another running chat can change the same files, or undefined when
 * none can. That is a chat in this folder, in one inside it or in one that holds it, within one git checkout: a git
 * worktree is a checkout of its own. Call it after this chat has registered itself, so of two chats that start at the
 * same moment at least one sees the other.
 *
 * Only this Omega home's chats are known. No git process is started: with many chats open, or many worktrees, a start
 * costs one small file read per running chat.
 */
export function anotherChatNotice(
  workspace: string,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly pid?: number;
    readonly isAlive?: (pid: number) => boolean;
    readonly processStartedAt?: (pid: number) => number | undefined;
    /** The session this chat opened: a window that has it open too is named by `sessionOpenElsewhereNote`. */ readonly ownSession?: string | undefined;
  } = {}
): string | undefined {
  const { pid = process.pid, processStartedAt = processStartTime, ownSession, ...listOptions } = options;
  const folder = realFolder(workspace);
  const checkout = checkoutRoot(folder);
  let above = false;
  const other = listLiveSessions(listOptions).find((entry) => {
    if (entry.pid === pid || entry.sessionId === ownSession) return false;
    const theirs = realFolder(entry.workspace);
    above = !isWithin(folder, theirs);
    return (!above || isWithin(theirs, folder)) && checkoutRoot(theirs) === checkout && !pidWasReused(entry, processStartedAt);
  });
  if (other === undefined) return undefined;
  return `Another chat is open in ${above ? "a folder above this one" : "this folder"}. Both can change the same files.` +
    (checkout === undefined ? "" : " To give a chat its own copy, start it with omega chat --worktree <name>.");
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function realFolder(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return path.resolve(folder);
  }
}

/** The git checkout that holds `folder`: the nearest folder with a `.git`, a file in a worktree or a submodule. */
function checkoutRoot(folder: string): string | undefined {
  for (let at = folder; ; at = path.dirname(at)) {
    if (hasGit(at)) return at;
    if (path.dirname(at) === at) return undefined;
  }
}

/** True when the process that registered itself under this pid at `startedAt` has ended. */
export function processIsGone(entry: Pick<LiveSessionEntry, "pid" | "startedAt">): boolean {
  return !processIsAlive(entry.pid) || pidWasReused(entry, processStartTime);
}

/** A chat registers itself after its process starts, so a process that started later only has the pid of a chat that is gone. */
function pidWasReused(entry: Pick<LiveSessionEntry, "pid" | "startedAt">, processStartedAt: (pid: number) => number | undefined): boolean {
  const registeredAt = Date.parse(entry.startedAt);
  const startedAt = processStartedAt(entry.pid);
  return startedAt !== undefined && startedAt > registeredAt + PROCESS_START_SLACK_MS;
}

/** Both sources give whole seconds, and Linux adds one to the other. */
const PROCESS_START_SLACK_MS = 2_000;

/** When the process with this pid started, in epoch milliseconds; Infinity once it has exited, undefined when unknown. */
function processStartTime(pid: number): number | undefined {
  try {
    if (process.platform === "linux") {
      // Fields 3 (state) and 22 (start, in 1/100 s since boot). Field 2, the name, may hold spaces and parentheses.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] === "Z" || fields[0] === "X") return Infinity;
      const boot = /^btime (\d+)$/mu.exec(readFileSync("/proc/stat", "utf8"))?.[1];
      const started = (Number(boot) + Number(fields[19]) / 100) * 1000;
      return Number.isFinite(started) ? started : undefined;
    }
    if (process.platform === "darwin") {
      const started = Date.parse(`${execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1_000, env: { LC_ALL: "C", TZ: "UTC" }
      }).trim()} UTC`);
      return Number.isFinite(started) ? started : undefined;
    }
  } catch { /* the process has just gone, or its details cannot be read */ }
  return undefined;
}

function readEntry(file: string, text?: string): LiveSessionEntry | undefined {
  try {
    const raw: unknown = JSON.parse(text ?? readFileSync(file, "utf8"));
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    // Own fields only: a file under the Omega home is data, never a prototype to inherit from.
    const parsed = Object.assign(Object.create(null), raw) as Partial<LiveSessionEntry>;
    const sessionId = ownField(parsed, "sessionId");
    if (parsed.protocol !== LIVE_SESSION_PROTOCOL) return undefined;
    if (typeof parsed.pid !== "number" || typeof sessionId !== "string" || typeof parsed.workspace !== "string") return undefined;
    return {
      protocol: LIVE_SESSION_PROTOCOL,
      pid: parsed.pid,
      sessionId,
      workspace: parsed.workspace,
      surface: ownField(parsed, "surface") === "fullscreen" ? "fullscreen" : "line",
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      state: isState(parsed.state) ? parsed.state : "idle",
      costUsd: typeof parsed.costUsd === "number" && Number.isFinite(parsed.costUsd) ? parsed.costUsd : 0,
      costPriced: parsed.costPriced === true,
      pendingApprovals: typeof parsed.pendingApprovals === "number" && parsed.pendingApprovals > 0 ? Math.floor(parsed.pendingApprovals) : 0,
      ...(typeof parsed.controlSocket === "string" ? { controlSocket: parsed.controlSocket } : {}),
      ...(typeof parsed.model === "string" ? { model: parsed.model } : {}),
      ...(typeof parsed.worktree === "string" ? { worktree: parsed.worktree } : {}),
      ...(parsed.approvalsTracked === false ? { approvalsTracked: false as const } : {}),
      ...(parsed.messaging === true ? { messaging: true as const } : {}), ...(parsed.mergesSaves === true ? { mergesSaves: true as const } : {}),
      ...(typeof parsed.messagingRefused === "string" ? { messagingRefused: parsed.messagingRefused.replace(/\p{Cc}/gu, " ").slice(0, 500) } : {}),
      ...(typeof parsed.lastPrompt === "string" ? { lastPrompt: boundedLiveText(parsed.lastPrompt) } : {}),
      ...(typeof parsed.lastReply === "string" ? { lastReply: boundedLiveText(parsed.lastReply) } : {})
    };
  } catch {
    return undefined;
  }
}

function isState(value: unknown): value is LiveSessionState {
  return value === "starting" || value === "idle" || value === "working" || value === "waiting-approval";
}

/** An entry as the listings show it: without the latest prompt and reply, which only `inspect` returns. */
export function liveSessionListing(entry: LiveSessionEntry): LiveSessionEntry {
  const { lastPrompt: _lastPrompt, lastReply: _lastReply, ...listed } = entry;
  return listed;
}

/** The table `omega sessions --live` and `/sessions live` print. */
export function formatLiveSessions(entries: readonly LiveSessionEntry[], options: { readonly currentPid?: number; readonly now?: Date } = {}): string {
  if (entries.length === 0) {
    return "No Omega chat sessions are running on this machine.\n";
  }
  const now = options.now ?? new Date();
  const rows = entries.map((entry) => {
    const cost = entry.costPriced ? `$${entry.costUsd.toFixed(entry.costUsd < 1 ? 4 : 2)}` : entry.costUsd > 0 ? `$${entry.costUsd.toFixed(4)}` : "—";
    const approvals = entry.approvalsTracked === false ? "inline" : entry.pendingApprovals > 0 ? `${entry.pendingApprovals} waiting` : "none";
    const mark = entry.pid === options.currentPid ? "*" : " ";
    return `${mark} ${String(entry.pid).padEnd(7)} ${entry.state.padEnd(16)} ${cost.padEnd(9)} ${approvals.padEnd(10)} ${since(entry.startedAt, now).padEnd(8)} ${entry.sessionId}  ${entry.workspace}${entry.worktree !== undefined ? ` (worktree ${entry.worktree})` : ""}`;
  });
  return [
    `Running chat sessions on this machine (${entries.length}):`,
    `  ${"PID".padEnd(7)} ${"STATE".padEnd(16)} ${"COST".padEnd(9)} ${"APPROVALS".padEnd(10)} ${"UP".padEnd(8)} SESSION  FOLDER`,
    ...rows,
    ...(options.currentPid !== undefined && entries.some((entry) => entry.pid === options.currentPid) ? ["  * this chat"] : []),
    ...(entries.some((entry) => entry.approvalsTracked === false) ? ["  inline: a line-mode chat asks for approval in its own terminal"] : []),
    ""
  ].join("\n");
}

function since(iso: string, now: Date): string {
  const started = Date.parse(iso);
  if (!Number.isFinite(started)) return "?";
  const seconds = Math.max(0, Math.round((now.getTime() - started) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** Whether another running chat of this Omega home has a conversation open that `wanted` names. Never holds the chat for the disk. */
export async function isOpenInAnotherChat(wanted: (sessionId: string) => boolean, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const dir = liveSessionsDir(env);
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; });
  const entries = await Promise.all(names.filter((name) => /^\d+\.json$/u.test(name) && name !== `${process.pid}.json`).map(async (name) => {
    const file = path.join(dir, name);
    const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return ""; throw error; });
    return readEntry(file, text);
  }));
  return entries.some((entry) => entry !== undefined && wanted(entry.sessionId) && !processIsGone(entry));
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import { readdir, readFile } from "node:fs/promises";

const otherWindowsOf = (sessionId: string, env: NodeJS.ProcessEnv): readonly LiveSessionEntry[] =>
  listLiveSessions({ env, prune: false }).filter((entry) => entry.sessionId === sessionId && entry.pid !== process.pid && !processIsGone(entry));

/** Whether another running chat of this Omega home has the session open now. */
export const isOpenElsewhere = (sessionId: string, env: NodeJS.ProcessEnv = process.env): boolean => otherWindowsOf(sessionId, env).length > 0;

/** Said when a chat opens a session that another running chat has open; undefined when none has. */
export function sessionOpenElsewhereNote(sessionId: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const others = otherWindowsOf(sessionId, env);
  const older = others.find((entry) => entry.mergesSaves !== true);
  if (older !== undefined)
    return `An older version of Omega has this session open too (process ${older.pid}). When it saves last, messages of this window disappear. Type /restart in that window now, while this one is open. A /rewind or /compact there does not hold while this window is open.`;
  return others[0] === undefined
    ? undefined
    : `This chat is also open in another window. What you write in one does not show in the other. /resume ${sessionId} brings it in, /fork <name> goes on here alone.`;
}

/** The line under "session saved" while a window that can still write over the session is open. */
export function olderWindowExitNote(sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  const older = otherWindowsOf(sessionId, env).find((entry) => entry.mergesSaves !== true);
  return older === undefined
    ? ""
    : `An older version of Omega still has this session open (process ${older.pid}). Close it without sending a message there and without /restart: both remove messages of this window.\n`;
}

import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { realpath, rmdir } from "node:fs/promises";
import path from "node:path";
import { acquireProcessClaim, ProcessClaimBusyError, withFileLock, type ProcessClaim } from "@omega/core";
import { chainExists, readPure } from "./session-read.js";
import { parseStoredSession, SessionSchemaError, type SessionMessage, type StoredSession } from "./session-schema.js";
import { preparePrivateDirectories, sessionPaths, workspaceIdentity, writeStateFile, type SessionPaths } from "./session-store.js"; import { unfencedSummaryForm } from "./context.js";

/** The `protocol` value of a session's stored checkpoint list. */
export const OMEGA_AGENT_SESSION_CHECKPOINTS_PROTOCOL = "omega-agents-session-checkpoints/v1" as const;

/** Why a checkpoint listing or fork refused. The text names the session and the reason, not conversation content. */
export type OmegaAgentCheckpointErrorCode =
  | "invalid_id" | "invalid_argument" | "session_not_found" | "workspace_mismatch" | "unreadable" | "corrupt"
  | "checkpoint_not_found" | "checkpoint_unreachable" | "session_exists" | "storage";

/** Thrown when a checkpoint listing or fork refuses; `code` says why. */
export class OmegaAgentCheckpointError extends Error {
  constructor(readonly code: OmegaAgentCheckpointErrorCode, readonly sessionId: string, problem: string) {
    super(`Omega Agents session ${JSON.stringify(sessionId)}: ${problem}`);
    this.name = "OmegaAgentCheckpointError";
  }
}

/** One committed turn boundary, as a caller sees it: ids and counts only. */
export interface OmegaAgentSessionCheckpoint {
  readonly id: string;
  /** Number of user turns in the committed history at this checkpoint. */
  readonly turn: number;
  /** Messages in the committed history at this checkpoint. */
  readonly messages: number;
  readonly committedAt: string;
  /** `completed` once the run that wrote it finished cleanly; `committed` for a boundary inside a run. */
  readonly status: "committed" | "completed";
  /** Tool executions the session had run when the checkpoint was written. */
  readonly steps: number;
}

interface StoredCheckpoint extends OmegaAgentSessionCheckpoint { readonly prefix: string; readonly modelCalls: number }
interface CheckpointFile { readonly protocol: typeof OMEGA_AGENT_SESSION_CHECKPOINTS_PROTOCOL; readonly sessionId: string; readonly checkpoints: readonly StoredCheckpoint[] }

const MAX_BYTES = 64_000_000;
const MAX_MESSAGES = 10_000;
/** The newest checkpoints kept per session; older entries are dropped when a new one is recorded. */
export const MAX_SESSION_CHECKPOINTS = 500;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 1000;
const LOCK_MS = 2_000;

const checkpointsFile = (paths: SessionPaths): string => path.join(paths.dir, "checkpoints.json");
/** Stable text of a parsed JSON value: keys sorted, own properties only, strings and numbers stringified as primitives. */
function canonical(value: unknown): string {
  if (value === null) return "z";
  if (typeof value === "string") return `s${value.length}:${value}`;
  if (typeof value === "number") return `n${String(value)};`;
  if (typeof value === "boolean") return value ? "t" : "f";
  if (typeof value !== "object") return "u";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, item]) => `${key.length}:${key}=${canonical(item)}`).join(",")}}`;
}
const digest = (history: readonly SessionMessage[]): string => createHash("sha256").update(canonical(history)).digest("hex");
const turnsOf = (history: readonly SessionMessage[]): number => history.filter((m) => m.role === "user" && m.pinned !== true).length;
const isIso = (value: unknown): value is string => typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value));
const isHexDigest = (value: unknown): value is string => typeof value === "string" && value.length === 64 && [...value].every((ch) => (ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "f"));
/** The same shape as SESSION_ID_PATTERN (1-64 of A-Z, a-z, 0-9, '_' or '-', starting with a letter or digit), decided without a RegExp. */
function isSessionId(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return false;
  return [...value].every((ch, i) => (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || (i > 0 && (ch === "_" || ch === "-")));
}

function parseCheckpointFile(value: unknown, sessionId: string): CheckpointFile {
  const bad = (why: string): never => { throw new OmegaAgentCheckpointError("corrupt", sessionId, `its checkpoint list is invalid (${why})`); };
  const v = value !== null && typeof value === "object" ? new Map(Object.entries(value)) : undefined;
  const checkpoints = v?.get("checkpoints");
  if (v === undefined || v.get("protocol") !== OMEGA_AGENT_SESSION_CHECKPOINTS_PROTOCOL || v.get("sessionId") !== sessionId || !Array.isArray(checkpoints) || checkpoints.length > MAX_SESSION_CHECKPOINTS) bad("shape");
  const list = (checkpoints as unknown[]).map((raw, i) => {
    if (raw === null || typeof raw !== "object") return bad(`entry ${i}`);
    const c = Object.assign(Object.create(null), raw) as Record<string, unknown>;
    const count = (key: string): number => Number.isSafeInteger(c[key]) && (c[key] as number) >= 0 ? c[key] as number : bad(`entry ${i} ${key}`);
    if (typeof c.id !== "string" || c.id.length === 0 || c.id.length > 64 || !isHexDigest(c.prefix)
      || !isIso(c.committedAt) || (c.status !== "committed" && c.status !== "completed")) bad(`entry ${i}`);
    return { id: c.id as string, turn: count("turn"), messages: count("messages"), committedAt: c.committedAt as string, status: c.status as "committed" | "completed",
      steps: count("steps"), modelCalls: count("modelCalls"), prefix: c.prefix as string };
  });
  if (new Set(list.map((c) => c.id)).size !== list.length) bad("repeated id");
  return { protocol: OMEGA_AGENT_SESSION_CHECKPOINTS_PROTOCOL, sessionId, checkpoints: list };
}

function readCheckpointFile(paths: SessionPaths, sessionId: string): CheckpointFile {
  try { return readCheckpointFileSync(paths, sessionId); }
  catch (error) {
    if (error instanceof OmegaAgentCheckpointError) throw error;
    throw new OmegaAgentCheckpointError("corrupt", sessionId, `its checkpoint list cannot be read (${error instanceof SyntaxError ? "not valid JSON" : "refused"})`);
  }
}

/**
 * Append one checkpoint for the state just written (or mark the last one completed when the history did not
 * change). Runs inside the session's mutation lock; a list that cannot be read or written does not fail the
 * commit it describes: the list is advisory, the committed state is the truth.
 */
export function recordSessionCheckpoint(paths: SessionPaths, state: StoredSession, status: "committed" | "completed", now: string): void {
  try {
    let file: CheckpointFile;
    try { file = readCheckpointFileSync(paths, state.sessionId); } catch { file = { protocol: OMEGA_AGENT_SESSION_CHECKPOINTS_PROTOCOL, sessionId: state.sessionId, checkpoints: [] }; }
    const prefix = digest(state.history), last = file.checkpoints.at(-1);
    const entry: StoredCheckpoint = { id: `cp-${state.revision}`, turn: turnsOf(state.history), messages: state.history.length, committedAt: now, status,
      steps: state.toolCalls ?? 0, modelCalls: state.modelCalls ?? 0, prefix };
    const next = last !== undefined && last.prefix === prefix && last.messages === state.history.length
      ? [...file.checkpoints.slice(0, -1), { ...last, status: status === "completed" ? "completed" as const : last.status, steps: entry.steps, modelCalls: entry.modelCalls }]
      : state.history.length === 0 ? file.checkpoints : [...file.checkpoints, entry].slice(-MAX_SESSION_CHECKPOINTS);
    if (next === file.checkpoints) return;
    writeStateFile(checkpointsFile(paths), JSON.stringify({ protocol: OMEGA_AGENT_SESSION_CHECKPOINTS_PROTOCOL, sessionId: state.sessionId, checkpoints: next }));
  } catch { /* advisory */ }
}

function readCheckpointFileSync(paths: SessionPaths, sessionId: string): CheckpointFile {
  let fd: number;
  try { fd = openSync(checkpointsFile(paths), constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { protocol: OMEGA_AGENT_SESSION_CHECKPOINTS_PROTOCOL, sessionId, checkpoints: [] };
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_BYTES) throw new Error("unsafe checkpoint list");
    const buffer = Buffer.alloc(info.size);
    readSync(fd, buffer, 0, info.size, 0);
    return parseCheckpointFile(JSON.parse(buffer.toString("utf8")), sessionId);
  } finally { closeSync(fd); }
}

interface Source { readonly root: string; readonly paths: SessionPaths; readonly stored: StoredSession }

/** Read the source session the same pure way `readOmegaAgentSession` does; any refusal is value-free. */
async function loadSource(workspaceRoot: string, sessionId: string): Promise<Source> {
  if (!isSessionId(sessionId)) throw new OmegaAgentCheckpointError("invalid_id", String(sessionId).slice(0, 80), "session ids are 1-64 characters of A-Z, a-z, 0-9, '_' or '-'");
  const root = await realpath(workspaceRoot).catch(() => { throw new OmegaAgentCheckpointError("session_not_found", sessionId, "the workspace does not exist"); });
  const paths = sessionPaths(root, sessionId);
  let raw: unknown;
  try {
    if (!(await chainExists(paths))) throw new OmegaAgentCheckpointError("session_not_found", sessionId, "it does not exist in this workspace");
    raw = await readPure(paths.state, MAX_BYTES);
  } catch (error) {
    if (error instanceof OmegaAgentCheckpointError) throw error;
    throw new OmegaAgentCheckpointError("unreadable", sessionId, "its state cannot be read by this user");
  }
  if (raw === undefined) throw new OmegaAgentCheckpointError("session_not_found", sessionId, "it does not exist in this workspace");
  const maxTodoItems = Number((raw as { config?: { maxTodoItems?: unknown } } | null)?.config?.maxTodoItems);
  let stored: StoredSession;
  try { stored = parseStoredSession(raw, { maxMessages: MAX_MESSAGES, maxTodoItems: Number.isSafeInteger(maxTodoItems) && maxTodoItems > 0 ? maxTodoItems : 100 }); }
  catch (error) {
    if (error instanceof SessionSchemaError) throw new OmegaAgentCheckpointError("corrupt", sessionId, "its stored state is invalid");
    throw error;
  }
  const identity = await workspaceIdentity(root);
  if (stored.sessionId !== sessionId || stored.workspace.root !== identity.root || stored.workspace.device !== identity.device || stored.workspace.inode !== identity.inode) {
    throw new OmegaAgentCheckpointError("workspace_mismatch", sessionId, "its state belongs to another session or workspace");
  }
  return { root, paths, stored };
}

/**
 * The committed checkpoints of a named session, newest first. Entries hold ids and counts only: no message text,
 * tool arguments or tool output. `before` names a checkpoint id and returns the entries older than it; `next` is
 * the id to pass as `before` for the following page, absent on the last page. Pure: no claim, no lock, no write.
 */
export async function listSessionCheckpoints(workspaceRoot: string, sessionId: string, options: { readonly limit?: number; readonly before?: string } = {}): Promise<{
  readonly sessionId: string; readonly checkpoints: readonly OmegaAgentSessionCheckpoint[]; readonly next?: string;
}> {
  const limit = options.limit ?? DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new OmegaAgentCheckpointError("invalid_argument", sessionId, `limit must be an integer from 1 to ${MAX_LIMIT}`);
  const { paths } = await loadSource(workspaceRoot, sessionId);
  const newest = [...readCheckpointFile(paths, sessionId).checkpoints].reverse();
  let start = 0;
  if (options.before !== undefined) {
    const at = newest.findIndex((c) => c.id === options.before);
    if (at < 0) throw new OmegaAgentCheckpointError("checkpoint_not_found", sessionId, "the `before` checkpoint is not in its list");
    start = at + 1;
  }
  const page = newest.slice(start, start + limit);
  const entries = page.map(({ id, turn, messages, committedAt, status, steps }) => ({ id, turn, messages, committedAt, status, steps }));
  return { sessionId, checkpoints: entries, ...(start + limit < newest.length && page.length > 0 ? { next: page.at(-1)!.id } : {}) };
}

/**
 * Create a NEW session holding the source's history up to and including a checkpoint. The source is only read.
 * The fork starts idle with an empty todo list, the checkpoint's model and tool counters, the source's spend
 * (at least the spend at the checkpoint) and no journal or pending decision, so a tool effect already recorded in
 * the copied history is not run again: the model sees its result and continues from there. A checkpoint whose
 * history was later rewritten (for example by compaction) is refused.
 */
export async function forkSession(workspaceRoot: string, sessionId: string, checkpointId: string, options: { readonly newSessionId?: string } = {}): Promise<{
  readonly sessionId: string; readonly fromSessionId: string; readonly checkpointId: string; readonly messages: number;
}> {
  const newSessionId = options.newSessionId ?? `${sessionId.slice(0, 40)}-fork-${randomBytes(4).toString("hex")}`;
  if (!isSessionId(newSessionId)) throw new OmegaAgentCheckpointError("invalid_id", String(newSessionId).slice(0, 80), "session ids are 1-64 characters of A-Z, a-z, 0-9, '_' or '-'");
  const { root, paths: sourcePaths, stored } = await loadSource(workspaceRoot, sessionId);
  const file = readCheckpointFile(sourcePaths, sessionId);
  const at = file.checkpoints.findIndex((c) => c.id === checkpointId);
  if (at < 0) throw new OmegaAgentCheckpointError("checkpoint_not_found", sessionId, "that checkpoint is not in its list");
  const entry = file.checkpoints[at]!;
  const history = stored.history.slice(0, entry.messages);
  if (history.length !== entry.messages || (digest(history) !== entry.prefix && digest(beforeFence(history)) !== entry.prefix)) {
    throw new OmegaAgentCheckpointError("checkpoint_unreachable", sessionId, "its history no longer contains that checkpoint (it was rewritten after the checkpoint)");
  }
  const target = sessionPaths(root, newSessionId);
  const refuse = (code: string): never => { throw new OmegaAgentCheckpointError("storage", newSessionId, `its private directories cannot be prepared (${code})`); };
  try { await preparePrivateDirectories(target, (code) => refuse(code)); }
  catch (error) { if (error instanceof OmegaAgentCheckpointError) throw error; throw new OmegaAgentCheckpointError("storage", newSessionId, "its private directories cannot be prepared"); }
  let claim: ProcessClaim | undefined;
  try { claim = acquireProcessClaim(target.claim); }
  catch (error) {
    if (error instanceof ProcessClaimBusyError) throw new OmegaAgentCheckpointError("session_exists", newSessionId, "another run holds that session id");
    throw new OmegaAgentCheckpointError("storage", newSessionId, "its claim cannot be created");
  }
  let created = false;
  try {
    await withFileLock(target.lock, async () => {
      if (await readPure(target.state, MAX_BYTES).catch(() => "unreadable") !== undefined) throw new OmegaAgentCheckpointError("session_exists", newSessionId, "that session id is already in use");
      const now = new Date().toISOString();
      const { browserHolds: _holds, browserHoldsOverflow: _overflow, invocationModel: _model, toolCalls: _tools, ...kept } = stored;
      const forked: StoredSession = { ...kept, sessionId: newSessionId, revision: 1, createdAt: now, updatedAt: now, claim: { generation: 0, token: null },
        execution: { state: "idle" }, lastRun: null, history,
        todos: { ordinal: 0, goals: { protocol: "omega-goal-stack-snapshot/v1", counter: 0, open: [], closed: [] } },
        modelCalls: entry.modelCalls, ...(entry.steps > 0 ? { toolCalls: entry.steps } : {}) };
      writeStateFile(target.state, JSON.stringify(forked));
      created = true;
      writeStateFile(checkpointsFile(target), JSON.stringify({ protocol: OMEGA_AGENT_SESSION_CHECKPOINTS_PROTOCOL, sessionId: newSessionId, checkpoints: file.checkpoints.slice(0, at + 1) }));
    }, { timeoutMs: LOCK_MS });
  } catch (error) {
    if (error instanceof OmegaAgentCheckpointError) throw error;
    throw new OmegaAgentCheckpointError("storage", newSessionId, "the fork could not be written");
  } finally {
    try { claim.release(); } catch { /* the claim names this process */ }
    if (!created) await rmdir(target.dir).catch(() => undefined);
  }
  return { sessionId: newSessionId, fromSessionId: sessionId, checkpointId, messages: history.length };
}

// At the end so that no cited line above moves. The history with its pinned summary in the form an older release stored
// before the fence, so a checkpoint recorded over that form still forks after the session stores the fenced form.
function beforeFence(history: readonly SessionMessage[]): SessionMessage[] {
  return history.map((message) => {
    if (message.role !== "user" || message.pinned !== true || typeof message.content !== "string") return message;
    const content = unfencedSummaryForm(message.content);
    return content === undefined ? message : { ...message, content };
  });
}

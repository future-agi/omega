import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { parseDecision, pendingApprovalOf } from "./decision-record.js";
import { normalizeOmegaDurableTaskJournalRecord, type OmegaDurableTaskJournalRecordInput } from "@omega/core";
import { uncertainLabel } from "./journal.js";
import { parseStoredSession, type SessionMessage } from "./session-schema.js";
import { sessionPaths, type SessionPaths } from "./session-store.js";
import { todoStateFromSnapshot } from "./tools.js";
import type { OmegaAgentPendingApproval } from "./decision-types.js";
import type { OmegaAgentTodoState } from "./types.js";

export const OMEGA_AGENT_SESSION_SNAPSHOT_PROTOCOL = "omega-agents-session-snapshot/v1" as const;

/** A read-only view of one named session, for a UI. Reading takes no claim and writes nothing. */
export interface OmegaAgentSessionSnapshot {
  readonly protocol: typeof OMEGA_AGENT_SESSION_SNAPSHOT_PROTOCOL;
  readonly sessionId: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  /**
   * `running` is what the state file says: the run may be live, or gone without a clean finish (the next open
   * or `reconcile` decides, holding the session's claim).
   */
  readonly execution: "idle" | "running" | "suspended" | "interrupted";
  /**
   * Who holds the session's claim right now, if anyone: `alive: false` means its process is gone (this host
   * only), so a `running` state is a run that did not finish; `"unknown"` for another host or an unreadable claim.
   * Display only (a reused pid reads as alive); the claim itself decides when a run opens the session.
   */
  readonly claim?: { readonly pid: number; readonly alive: boolean | "unknown" };
  readonly invocationId?: string;
  /** When suspended: what waits for a decision (from the validated decision record). */
  readonly pendingApproval?: OmegaAgentPendingApproval;
  /**
   * Effects whose outcome is unknown, labelled exactly as `reconcile` expects: an interrupted session's
   * `uncommittedTools`, or a `running` session's unsettled journal steps.
   */
  readonly uncertainEffects: readonly string[];
  readonly lastRun: { readonly invocationId: string; readonly status: string; readonly finishedAt: string } | null;
  readonly config: { readonly modelId: string; readonly profileId: string; readonly tools: readonly string[]; readonly features?: Readonly<Record<string, unknown>> };
  /** The committed conversation in stored form (user/assistant/tool messages; no instructions). */
  readonly transcript: readonly SessionMessage[];
  readonly todos: OmegaAgentTodoState;
}

const MAX_BYTES = 64_000_000;
const MAX_MESSAGES = 10_000;
const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
const problem = (file: string, why: string): never => { throw new Error(`Omega Agents session read refused: ${file} ${why}`); };

/** Read one file without following links, changing modes or taking locks. `undefined` when absent. */
export async function readPure(file: string, maxBytes: number): Promise<unknown> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) =>
    error.code === "ENOENT" ? undefined : error.code === "ELOOP" ? problem(file, "is a symlink") : Promise.reject(error));
  if (handle === undefined) return undefined;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink > 1) problem(file, "is not a single-link regular file");
    if (uid !== undefined && info.uid !== uid) problem(file, "is owned by another user");
    if (info.size > maxBytes) problem(file, `is larger than ${maxBytes} bytes`);
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(buffer, 0, info.size, 0);
    return JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
  } finally { await handle.close(); }
}

/** The claim file's holder, read without following links; liveness is probed with signal 0 on this host only. */
async function claimHolder(file: string): Promise<{ pid: number; alive: boolean | "unknown" } | undefined> {
  const value = await readPure(file, 4096).catch(() => ({})) as { pid?: unknown; hostname?: unknown } | undefined;
  if (value === undefined) return undefined;
  const pid = value.pid;
  if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return { pid: 0, alive: "unknown" };
  if (typeof value.hostname === "string" && value.hostname !== hostname()) return { pid: pid as number, alive: "unknown" };
  try { process.kill(pid as number, 0); return { pid: pid as number, alive: true }; }
  catch (error) { return { pid: pid as number, alive: (error as NodeJS.ErrnoException).code === "EPERM" ? true : false }; }
}

/** Every component of the private chain must already be a real directory; nothing is created. */
export async function chainExists(paths: SessionPaths): Promise<boolean> {
  for (const dir of paths.chain) {
    const info = await lstat(dir).catch(() => undefined);
    if (info === undefined) return false;
    if (info.isSymbolicLink() || !info.isDirectory()) problem(dir, "is not a real directory");
  }
  return true;
}

/**
 * Read a named session's committed state, pending approval and unknown effects, for display. Pure: no claim,
 * no lock, no write, no chmod, and a dead run is not marked. Throws on invalid or linked state; `undefined`
 * when the session does not exist.
 */
export async function readOmegaAgentSession(workspaceRoot: string, sessionId: string, options: { readonly maxBytes?: number } = {}): Promise<OmegaAgentSessionSnapshot | undefined> {
  const root = await realpath(workspaceRoot);
  const paths = sessionPaths(root, sessionId);
  const maxBytes = options.maxBytes ?? MAX_BYTES;
  if (!(await chainExists(paths))) return undefined;
  const raw = await readPure(paths.state, maxBytes) as { config?: { maxTodoItems?: unknown } } | undefined;
  if (raw === undefined) return undefined;
  const maxTodoItems = Number(raw.config?.maxTodoItems);
  const stored = parseStoredSession(raw, { maxMessages: MAX_MESSAGES, maxTodoItems: Number.isSafeInteger(maxTodoItems) && maxTodoItems > 0 ? maxTodoItems : 100 });
  if (stored.sessionId !== sessionId) problem(paths.state, "names another session");
  const e = stored.execution;
  let pendingApproval: OmegaAgentPendingApproval | undefined;
  if (e.state === "suspended") {
    const decision = parseDecision(await readPure(paths.decision, maxBytes), MAX_MESSAGES);
    if (decision.approvalId !== e.approvalId || decision.sessionId !== sessionId) problem(paths.decision, "belongs to another suspension");
    pendingApproval = pendingApprovalOf(decision);
  }
  let uncertainEffects: string[] = e.state === "interrupted" ? [...new Set(e.uncommittedTools)] : [];
  if (e.state === "running") {
    const journal = await readPure(paths.journal, maxBytes) as { records?: unknown[] } | undefined;
    uncertainEffects = [...new Set((journal?.records ?? []).map((r) => normalizeOmegaDurableTaskJournalRecord(r as OmegaDurableTaskJournalRecordInput))
      .map(uncertainLabel))];
  }
  const claim = await claimHolder(paths.claim);
  return {
    protocol: OMEGA_AGENT_SESSION_SNAPSHOT_PROTOCOL, sessionId, revision: stored.revision, createdAt: stored.createdAt, updatedAt: stored.updatedAt,
    execution: e.state, ...(claim ? { claim } : {}), ...("invocationId" in e ? { invocationId: e.invocationId } : {}), ...(pendingApproval ? { pendingApproval } : {}),
    uncertainEffects, lastRun: stored.lastRun,
    config: { modelId: stored.config.modelId, profileId: stored.config.profileId, tools: [...stored.config.tools], ...(stored.config.features ? { features: structuredClone(stored.config.features) } : {}) },
    transcript: structuredClone(stored.history) as SessionMessage[], todos: todoStateFromSnapshot(stored.todos.goals, stored.config.maxTodoItems)
  };
}

/** Every named session of a workspace (by its stored id), read the same pure way; invalid entries are skipped and named. */
export async function listOmegaAgentSessions(workspaceRoot: string, options: { readonly maxBytes?: number } = {}): Promise<{
  readonly sessions: readonly OmegaAgentSessionSnapshot[]; readonly skipped: readonly { readonly entry: string; readonly reason: string }[];
}> {
  const root = await realpath(workspaceRoot);
  const dir = path.dirname(sessionPaths(root, "x").dir);
  const entries = await readdir(dir).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? [] : Promise.reject(error));
  const sessions: OmegaAgentSessionSnapshot[] = [], skipped: { entry: string; reason: string }[] = [];
  for (const entry of entries.sort()) {
    try {
      const raw = await readPure(path.join(dir, entry, "state.json"), options.maxBytes ?? MAX_BYTES) as { sessionId?: unknown } | undefined;
      if (typeof raw?.sessionId !== "string" || path.basename(sessionPaths(root, raw.sessionId).dir) !== entry) throw new Error("its directory does not match its session id");
      const snapshot = await readOmegaAgentSession(root, raw.sessionId, options);
      if (snapshot) sessions.push(snapshot);
    } catch (error) { skipped.push({ entry, reason: error instanceof Error ? error.message : String(error) }); }
  }
  return { sessions, skipped };
}

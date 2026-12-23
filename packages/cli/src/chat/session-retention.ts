import type { DurableRunRecord, DurableRunStore } from "@omega/core";
import { CHAT_SESSION_USER_METADATA_KEY, sessionUserMatches } from "./chat-user-id.js";
import { ownField } from "../own-fields.js";
import { indexedSession, sessionIsOfProject } from "./session-project.js";
import { type ChatSessionIndexLookup, olderVersionSavedAt } from "./session-store-v2.js";
import { sessionsOpenElsewhere } from "./live-sessions.js";
import {
  CHAT_LAST_MESSAGE_AT_METADATA_KEY,
  CHAT_TUI_TURN_QUEUE_METADATA_KEY,
} from "./session-controls.js";
import { liveChatSessionRef } from "./session-switch.js";

export const CHAT_SESSION_RETENTION_PROTOCOL = "omega-chat-session-retention/v1" as const;
export const CHAT_SESSION_TITLE_METADATA_KEY = "sessionTitle" as const;
export const CHAT_SESSION_PINNED_METADATA_KEY = "sessionPinned" as const;

/** The limits `/sessions prune` uses. A launch never applies them: see {@link pruneChatSessionsAtLaunch}. */
export const DEFAULT_CHAT_SESSION_RETENTION_POLICY = {
  maxAgeDays: 90,
  maxCount: 100,
  maxBytes: 50 * 1024 * 1024,
  warningBytes: 40 * 1024 * 1024,
} as const;

/** An absent limit removes nothing. */
export interface ChatSessionRetentionPolicy {
  readonly maxAgeDays?: number | undefined;
  readonly maxCount?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly warningBytes: number;
}

export interface ChatSessionRetentionStore {
  /** Remove durable records and their derived index rows atomically. */
  removeSessionRecords(ids: readonly string[]): Promise<number>;
}

export interface ChatSessionRetentionPlan {
  readonly protocol: typeof CHAT_SESSION_RETENTION_PROTOCOL;
  readonly projectId: string;
  readonly totalSessions: number;
  readonly protectedSessions: number;
  readonly totalBytes: number;
  readonly candidateIds: readonly string[];
  readonly candidateBytes: number;
  readonly policy: ChatSessionRetentionPolicy;
  readonly warning: boolean;
}

export interface ChatSessionRetentionResult extends ChatSessionRetentionPlan {
  readonly dryRun: boolean;
  readonly applied: boolean;
  readonly removed: number;
  readonly unsupported: boolean;
}

/** The limits set in the environment, over `defaults`. A limit set to 0, or to no whole number, is off. */
export function chatSessionRetentionPolicy(
  env: NodeJS.ProcessEnv = process.env,
  defaults: ChatSessionRetentionPolicy = DEFAULT_CHAT_SESSION_RETENTION_POLICY,
): ChatSessionRetentionPolicy {
  return {
    maxAgeDays: positiveSetting(env.OMEGA_CHAT_SESSION_MAX_AGE_DAYS, defaults.maxAgeDays),
    maxCount: positiveSetting(env.OMEGA_CHAT_SESSION_MAX_COUNT, defaults.maxCount),
    maxBytes: positiveSetting(env.OMEGA_CHAT_SESSION_MAX_BYTES, defaults.maxBytes),
    warningBytes:
      positiveSetting(env.OMEGA_CHAT_SESSION_WARNING_BYTES, defaults.warningBytes) ??
      defaults.warningBytes,
  };
}

/**
 * Build a deterministic preview. The count and size limits cut the list at one point: every session newer than the cut stays, and so
 * does a protected one that is older. A protected session never makes a newer one go in its place.
 */
export function planChatSessionRetention(
  records: readonly DurableRunRecord[],
  projectId: string,
  currentSessionId: string | undefined,
  userId: string | undefined,
  policy: ChatSessionRetentionPolicy = DEFAULT_CHAT_SESSION_RETENTION_POLICY,
  now = new Date(),
  open: ReadonlySet<string> = new Set(),
): ChatSessionRetentionPlan {
  const scoped = records.filter((record) => isProjectSession(record, projectId, userId));
  // Every launch saves a session before its first message. Those hold no chat, so they neither count
  // toward the count and size limits nor are removed by them; the age limit still removes them.
  const oldestFirst = scoped
    .filter(hasMessages)
    .sort((left, right) => activity(left).localeCompare(activity(right)));
  const protectedIds = new Set(
    scoped
      .filter(
        (record) =>
          isProtectedSession(record, currentSessionId) ||
          open.has(record.metadata?.chatSessionId as string),
      )
      .map((record) => record.id),
  );
  const sizes = new Map(scoped.map((record) => [record.id, recordSizeBytes(record)]));
  const selected = new Set<string>();
  const select = (record: DurableRunRecord): void => {
    if (!protectedIds.has(record.id)) selected.add(record.id);
  };

  if (policy.maxCount !== undefined && oldestFirst.length > policy.maxCount) {
    oldestFirst.slice(0, oldestFirst.length - policy.maxCount).forEach(select);
  }

  if (policy.maxAgeDays !== undefined) {
    const cutoff = now.getTime() - policy.maxAgeDays * 24 * 60 * 60 * 1000;
    for (const record of scoped) {
      const timestamp = Date.parse(activity(record));
      if (Number.isFinite(timestamp) && timestamp < cutoff) select(record);
    }
  }

  const totalBytes = [...sizes.values()].reduce((sum, value) => sum + value, 0);
  if (policy.maxBytes !== undefined) {
    let remainingBytes = oldestFirst.reduce((sum, { id }) => sum + (sizes.get(id) ?? 0), 0);
    for (const record of oldestFirst) {
      if (remainingBytes <= policy.maxBytes) break;
      select(record);
      remainingBytes -= sizes.get(record.id) ?? 0;
    }
  }

  const candidateIds = [...selected];
  const candidateBytes = candidateIds.reduce((sum, id) => sum + (sizes.get(id) ?? 0), 0);
  return {
    protocol: CHAT_SESSION_RETENTION_PROTOCOL,
    projectId,
    totalSessions: scoped.length,
    protectedSessions: protectedIds.size,
    totalBytes,
    candidateIds,
    candidateBytes,
    policy,
    warning: totalBytes > policy.warningBytes,
  };
}

export async function pruneChatSessions(
  store: DurableRunStore,
  projectId: string,
  currentSessionId: string | undefined,
  userId: string | undefined,
  options: {
    readonly dryRun?: boolean;
    readonly env?: NodeJS.ProcessEnv;
    readonly policy?: ChatSessionRetentionPolicy;
    readonly now?: Date;
    readonly records?: readonly DurableRunRecord[];
  } = {},
): Promise<ChatSessionRetentionResult> {
  const records = options.records ?? (await store.list());
  const env = options.env ?? process.env;
  const policy = options.policy ?? chatSessionRetentionPolicy(env);
  // `/resume`, `/fork` and `/new` move this chat to another session than the one it started with.
  const live = liveChatSessionRef(store)?.sessionId;
  const open = new Set([
    ...sessionsOpenElsewhere({ env }).keys(),
    ...(live === undefined ? [] : [live]),
  ]);
  const plan = planChatSessionRetention(
    records,
    projectId,
    currentSessionId,
    userId,
    policy,
    options.now,
    open,
  );
  const maintenance = store as Partial<ChatSessionRetentionStore>;
  const unsupported = typeof maintenance.removeSessionRecords !== "function";
  const dryRun = ownField(options, "dryRun") === true;
  if (dryRun || plan.candidateIds.length === 0 || unsupported) {
    return { ...plan, dryRun, applied: false, removed: 0, unsupported };
  }
  const removed = await maintenance.removeSessionRecords!(plan.candidateIds);
  return { ...plan, dryRun: false, applied: true, removed, unsupported: false };
}

/**
 * Launch cleanup is opt-in: it applies only the limits the user set and, with none set, does not even
 * list the sessions. It never stops a launch. Returns the line to show when it removed sessions.
 */
export async function pruneChatSessionsAtLaunch(
  store: DurableRunStore,
  projectId: string,
  sessionId: string,
  userId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const { warningBytes } = DEFAULT_CHAT_SESSION_RETENTION_POLICY;
  const policy = chatSessionRetentionPolicy(env, { warningBytes });
  const settings = [
    ...(policy.maxAgeDays !== undefined ? ["OMEGA_CHAT_SESSION_MAX_AGE_DAYS"] : []),
    ...(policy.maxCount !== undefined ? ["OMEGA_CHAT_SESSION_MAX_COUNT"] : []),
    ...(policy.maxBytes !== undefined ? ["OMEGA_CHAT_SESSION_MAX_BYTES"] : []),
  ];
  if (settings.length === 0) return undefined;
  try {
    const { removed } = await pruneChatSessions(store, projectId, sessionId, userId, {
      env,
      policy,
    });
    if (removed === 0) return undefined;
    return `Removed ${removed} saved session${removed === 1 ? "" : "s"} over the limit you set. To keep every session, unset ${settings.join(", ")}.`;
  } catch {
    return undefined;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function sessionRetentionWarning(plan: ChatSessionRetentionPlan): string | undefined {
  return sizeWarning(plan.totalBytes, plan.policy.warningBytes);
}

function sizeWarning(totalBytes: number, warningBytes: number): string | undefined {
  if (totalBytes <= warningBytes) return undefined;
  return `  ⚠ saved sessions use about ${formatBytes(totalBytes)}; retention is above the ${formatBytes(warningBytes)} warning threshold. Run /sessions prune to preview cleanup.\n`;
}

/**
 * The warning `/sessions` shows under its list. The sizes come from the session index when the list was made from it, so that no
 * transcript is read for it.
 */
export async function savedSessionsWarning(input: {
  readonly records: readonly DurableRunRecord[] | undefined;
  readonly store: DurableRunStore | undefined;
  readonly projectId: string;
  readonly currentSessionId: string | undefined;
  readonly userId: string | undefined;
  readonly env: NodeJS.ProcessEnv;
}): Promise<string | undefined> {
  const { records, store, projectId, currentSessionId, userId, env } = input;
  const policy = chatSessionRetentionPolicy(env);
  if (records !== undefined)
    return sessionRetentionWarning(
      planChatSessionRetention(records, projectId, currentSessionId, userId, policy),
    );
  const rows =
    (await (store as Partial<ChatSessionIndexLookup> | undefined)
      ?.listSessionIndexEntries?.()
      .catch(() => [])) ?? [];
  const totalBytes = rows
    .filter(
      (row) =>
        row.chatSessionId !== undefined &&
        sessionIsOfProject(indexedSession(row), projectId) &&
        sessionUserMatches(ownField(row, "userId"), userId),
    )
    .reduce((sum, { size }) => sum + size, 0);
  return sizeWarning(totalBytes, policy.warningBytes);
}

function isProjectSession(
  record: DurableRunRecord,
  projectId: string,
  userId: string | undefined,
): boolean {
  const metadata = record.metadata;
  return (
    sessionIsOfProject(record, projectId) &&
    typeof metadata?.chatSessionId === "string" &&
    sessionUserMatches(
      typeof ownField(metadata, CHAT_SESSION_USER_METADATA_KEY) === "string"
        ? (ownField(metadata, CHAT_SESSION_USER_METADATA_KEY) as string)
        : undefined,
      userId,
    )
  );
}

/** Whether a session holds something the user typed: a message, or a prompt still waiting in its saved queue. */
function hasMessages(record: DurableRunRecord): boolean {
  const { transcript, [CHAT_TUI_TURN_QUEUE_METADATA_KEY]: queue } = record.metadata ?? {};
  const queued = (queue as { readonly items?: unknown } | null | undefined)?.items;
  return (
    (Array.isArray(transcript) && transcript.length > 0) ||
    (Array.isArray(queued) && queued.length > 0)
  );
}

function isProtectedSession(
  record: DurableRunRecord,
  currentSessionId: string | undefined,
): boolean {
  const metadata = record.metadata ?? {};
  const title = metadata[CHAT_SESSION_TITLE_METADATA_KEY];
  return (
    metadata.chatSessionId === currentSessionId ||
    (typeof title === "string" && title.trim().length > 0) ||
    metadata[CHAT_SESSION_PINNED_METADATA_KEY] === true
  );
}

/**
 * When the session was last talked in. A window keeps writing to its first session while later ones go on. An older version does
 * not renew the time of the last message, so its save counts as one.
 */
function activity(record: DurableRunRecord): string {
  const said = record.metadata?.[CHAT_LAST_MESSAGE_AT_METADATA_KEY];
  const lastMessage =
    typeof said === "string"
      ? [said, olderVersionSavedAt(record)].filter(validTimestamp).sort().at(-1)
      : undefined;
  return (
    lastMessage ??
    validTimestamp(record.updatedAt) ??
    validTimestamp(record.createdAt) ??
    "1970-01-01T00:00:00.000Z"
  );
}

function validTimestamp(value: string | undefined): string | undefined {
  return value !== undefined && Number.isFinite(Date.parse(value)) ? value : undefined;
}

function recordSizeBytes(record: DurableRunRecord): number {
  return Buffer.byteLength(JSON.stringify(record), "utf8");
}

function positiveSetting(
  raw: string | undefined,
  fallback: number | undefined,
): number | undefined {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

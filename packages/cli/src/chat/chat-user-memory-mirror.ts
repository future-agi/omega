/**
 * Lazy-loaded cross-project `--user` memory mirror, temporal superseding, and verified erasure
 * helper. Dynamically imported by `withCrossProjectUserMemory` only when a `--user` session
 * executes store operations so default chat startup loads 0 extra bytes.
 */
import { createHash } from "node:crypto";
import {
  FileMemoryStore,
  MEMORY_SUPERSEDES_METADATA_KEY as CROSS_SUPERSEDES_KEY,
  type JsonObject,
  type MemoryRecord,
  type MemorySearchResult,
  type MemoryStore,
} from "@omega/core";
import { supersededMemoryIds as crossSupersededIds } from "@omega/memory/machinery";
import path from "node:path";
import { ownField } from "../own-fields.js";
import { CHAT_MEMORY_STORE_OPTIONS } from "./chat-memory-policy.js";
import { profileHome } from "./profiles.js";

const CROSS_USER_TOMBSTONE_TAG = "__omega_user_tombstone__";

interface CrossUserTombstone {
  readonly id: string;
  readonly targetId?: string;
  readonly contentHash?: string;
  readonly deletedAt: string;
}

function fieldOf(record: unknown, key: string): unknown {
  return record !== null && typeof record === "object"
    ? ownField(record as Record<string, unknown>, key)
    : undefined;
}

function foldedCrossContent(text: string): string {
  return text.replace(/\s+/gu, " ").trim().toLowerCase();
}

function hashCrossContent(text: string): string {
  return createHash("sha256").update(foldedCrossContent(text), "utf8").digest("hex");
}

function isCrossUserTombstone(record: {
  readonly tags?: readonly string[];
  readonly metadata?: unknown;
}): boolean {
  const tags = ownField(record, "tags");
  if (Array.isArray(tags) && tags.includes(CROSS_USER_TOMBSTONE_TAG)) return true;
  return fieldOf(ownField(record, "metadata"), "tombstone") === true;
}

function splitMirrorRecords(records: readonly MemoryRecord[]): {
  readonly live: MemoryRecord[];
  readonly tombstones: CrossUserTombstone[];
} {
  const live: MemoryRecord[] = [];
  const tombstones: CrossUserTombstone[] = [];
  for (const rec of records) {
    if (isCrossUserTombstone(rec)) {
      const meta = ownField(rec, "metadata");
      const targetId = fieldOf(meta, "targetId");
      const contentHash = fieldOf(meta, "contentHash");
      const deletedAt = fieldOf(meta, "deletedAt");
      tombstones.push({
        id: rec.id,
        ...(typeof targetId === "string" && targetId.length > 0 ? { targetId } : {}),
        ...(typeof contentHash === "string" && contentHash.length > 0 ? { contentHash } : {}),
        deletedAt:
          typeof deletedAt === "string" && deletedAt.length > 0 ? deletedAt : rec.createdAt,
      });
    } else {
      live.push(rec);
    }
  }
  return { live, tombstones };
}

function isTombstonedRecord(
  record: MemoryRecord,
  tombstones: readonly CrossUserTombstone[],
): boolean {
  if (tombstones.length === 0) return false;
  const contentHash = hashCrossContent(record.content);
  for (const t of tombstones) {
    const idMatches = t.targetId !== undefined && t.targetId === record.id;
    const hashMatches = t.contentHash !== undefined && t.contentHash === contentHash;
    if (!idMatches && !hashMatches) continue;
    if (idMatches || t.deletedAt >= record.createdAt) return true;
  }
  return false;
}

function isUserFactRecordShape(record: {
  readonly tags?: readonly string[];
  readonly metadata?: unknown;
}): boolean {
  if (isCrossUserTombstone(record)) return false;
  const tags = ownField(record, "tags");
  if (Array.isArray(tags) && tags.includes("user-fact")) return true;
  return fieldOf(ownField(record, "metadata"), "source") === "user-fact";
}

function rawSupersedesList(record: { readonly metadata?: unknown }): readonly string[] {
  const meta = ownField(record, "metadata");
  const raw = fieldOf(meta, CROSS_SUPERSEDES_KEY);
  return Array.isArray(raw)
    ? raw.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
}

function crossSupersededSets(records: readonly MemoryRecord[]): {
  readonly ids: ReadonlySet<string>;
  readonly contents: ReadonlySet<string>;
} {
  const ids = crossSupersededIds(records);
  const liveContents = new Set<string>();
  const supersededContents = new Set<string>();
  for (const rec of records) {
    const norm = foldedCrossContent(rec.content);
    if (ids.has(rec.id)) {
      supersededContents.add(norm);
    } else {
      liveContents.add(norm);
    }
  }
  for (const live of liveContents) {
    supersededContents.delete(live);
  }
  return { ids, contents: supersededContents };
}

export interface CrossUserMirrorContext {
  readonly userId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly hasExplicitMemoryStore: boolean;
  readonly userStore: () => FileMemoryStore;
}

export function createCrossUserStoreAccessor(env: NodeJS.ProcessEnv): () => FileMemoryStore {
  let opened: FileMemoryStore | undefined;
  return () => {
    opened ??= new FileMemoryStore(
      path.join(profileHome(env), "user-memory.json"),
      CHAT_MEMORY_STORE_OPTIONS,
    );
    return opened;
  };
}

export async function crossUserPut<T extends MemoryStore>(
  ctx: CrossUserMirrorContext,
  target: T,
  basePut: (...args: unknown[]) => Promise<unknown>,
  record: Parameters<T["put"]>[0],
  rest: readonly unknown[],
): Promise<MemoryRecord> {
  const recScope = ownField(record, "scope");
  const recOwner = ownField(record, "ownerId");
  const isOwnUserFact =
    recScope === "user" && recOwner === ctx.userId && isUserFactRecordShape(record);
  const toInner =
    isOwnUserFact && ctx.hasExplicitMemoryStore
      ? {
          ...record,
          metadata: {
            ...(ownField(record, "metadata") ?? {}),
            crossProjectUser: true,
          },
        }
      : record;
  const saved = (await basePut.call(target, toInner, ...rest)) as MemoryRecord;
  if (isOwnUserFact && !ctx.hasExplicitMemoryStore) {
    try {
      const store = ctx.userStore();
      const mirrorRaw = (await store.list("user")).filter(
        (r) => ownField(r, "ownerId") === ctx.userId,
      );
      const { live: mirrorAll, tombstones } = splitMirrorRecords(mirrorRaw);
      const savedHash = hashCrossContent(saved.content);
      for (const tomb of tombstones) {
        if (tomb.contentHash === savedHash || tomb.targetId === saved.id) {
          await store.delete(tomb.id).catch(() => false);
        }
      }
      const localAll = (await target.list("user")).filter(
        (r) => ownField(r, "ownerId") === ctx.userId && !isCrossUserTombstone(r),
      );
      const incomingSupersedes = rawSupersedesList(saved);
      const mirrorSupersededIds = new Set<string>();
      if (incomingSupersedes.length > 0) {
        const supersededNorms = new Set<string>();
        for (const supId of incomingSupersedes) {
          const localMatch = localAll.find((r) => r.id === supId);
          if (localMatch !== undefined) supersededNorms.add(foldedCrossContent(localMatch.content));
          const mirrorMatch = mirrorAll.find((r) => r.id === supId);
          if (mirrorMatch !== undefined) {
            mirrorSupersededIds.add(mirrorMatch.id);
            supersededNorms.add(foldedCrossContent(mirrorMatch.content));
          }
        }
        for (const rec of mirrorAll) {
          if (supersededNorms.has(foldedCrossContent(rec.content))) {
            mirrorSupersededIds.add(rec.id);
          }
        }
      }
      const dup = mirrorAll.find(
        (r) => foldedCrossContent(r.content) === foldedCrossContent(saved.content),
      );
      const shouldWriteMirror =
        dup === undefined ||
        (mirrorSupersededIds.size > 0 &&
          [...mirrorSupersededIds].some((id) => !rawSupersedesList(dup).includes(id)));
      if (shouldWriteMirror) {
        const withoutWs: Record<string, unknown> = Object.assign(Object.create(null), record);
        delete withoutWs.workspaceId;
        const nextMeta: Record<string, unknown> = {
          ...(ownField(saved, "metadata") ?? {}),
          crossProjectUser: true,
        };
        if (mirrorSupersededIds.size > 0) {
          nextMeta[CROSS_SUPERSEDES_KEY] = [...mirrorSupersededIds];
        } else {
          delete nextMeta[CROSS_SUPERSEDES_KEY];
        }
        await store.put({
          ...(withoutWs as Parameters<MemoryStore["put"]>[0]),
          scope: "user",
          ownerId: ctx.userId,
          metadata: nextMeta as JsonObject,
        });
      }
    } catch {
      // Fail-soft: primary workspace write already succeeded.
    }
  }
  return saved;
}

export async function crossUserGet<T extends MemoryStore>(
  ctx: CrossUserMirrorContext,
  target: T,
  baseGet: (...args: unknown[]) => Promise<unknown>,
  id: string,
  rest: readonly unknown[],
): Promise<MemoryRecord | undefined> {
  const local = (await baseGet.call(target, id, ...rest)) as MemoryRecord | undefined;
  if (ctx.hasExplicitMemoryStore) return local;
  let tombstones: readonly CrossUserTombstone[] = [];
  try {
    const mirrorRaw = (await ctx.userStore().list("user")).filter(
      (r) => ownField(r, "ownerId") === ctx.userId,
    );
    tombstones = splitMirrorRecords(mirrorRaw).tombstones;
  } catch {
    // ignore
  }
  if (local !== undefined) {
    if (
      ownField(local, "scope") === "user" &&
      ownField(local, "ownerId") === ctx.userId &&
      isTombstonedRecord(local, tombstones)
    ) {
      await target.delete(local.id).catch(() => false);
      return undefined;
    }
    return local;
  }
  try {
    const found = await ctx.userStore().get(id);
    if (
      found !== undefined &&
      !isCrossUserTombstone(found) &&
      ownField(found, "scope") === "user" &&
      ownField(found, "ownerId") === ctx.userId &&
      !isTombstonedRecord(found, tombstones)
    ) {
      return found;
    }
  } catch {
    // ignore
  }
  return undefined;
}

export async function crossUserSearch<T extends MemoryStore>(
  ctx: CrossUserMirrorContext,
  target: T,
  baseSearch: (...args: unknown[]) => Promise<unknown>,
  query: Parameters<T["search"]>[0],
  rest: readonly unknown[],
): Promise<MemorySearchResult[]> {
  const rawScopes = ownField(query, "scopes");
  const includesUser = Array.isArray(rawScopes) ? rawScopes.includes("user") : true;
  const queryOwner = ownField(query, "ownerId");
  const isThisUsersQuery = includesUser && (queryOwner === undefined || queryOwner === ctx.userId);
  const primary = (await baseSearch.call(target, query, ...rest)) as MemorySearchResult[];
  if (!isThisUsersQuery) return primary;

  if (ctx.hasExplicitMemoryStore) {
    if (ownField(query, "workspaceId") === undefined) return primary;
    const crossQuery: Record<string, unknown> = Object.assign(Object.create(null), query);
    delete crossQuery.workspaceId;
    crossQuery.scopes = ["user"];
    crossQuery.ownerId = ctx.userId;
    const extra = (await baseSearch.call(
      target,
      crossQuery as unknown as Parameters<T["search"]>[0],
      ...rest,
    )) as MemorySearchResult[];
    const seenIds = new Set(primary.map((h) => h.record.id));
    const seenContent = new Set(primary.map((h) => foldedCrossContent(h.record.content)));
    const combined = [...primary];
    for (const hit of extra) {
      if (
        ownField(hit.record, "scope") !== "user" ||
        ownField(hit.record, "ownerId") !== ctx.userId ||
        isCrossUserTombstone(hit.record)
      )
        continue;
      const norm = foldedCrossContent(hit.record.content);
      if (seenIds.has(hit.record.id) || seenContent.has(norm)) continue;
      seenIds.add(hit.record.id);
      seenContent.add(norm);
      combined.push(hit);
    }
    return combined;
  }

  try {
    const store = ctx.userStore();
    const mirrorRaw = (await store.list("user")).filter(
      (r) => ownField(r, "ownerId") === ctx.userId,
    );
    const { live: mirrorAll, tombstones } = splitMirrorRecords(mirrorRaw);
    const localRaw = (await target.list("user")).filter(
      (r) => ownField(r, "ownerId") === ctx.userId && !isCrossUserTombstone(r),
    );
    const localAll: MemoryRecord[] = [];
    for (const rec of localRaw) {
      if (isTombstonedRecord(rec, tombstones)) {
        await target.delete(rec.id).catch(() => false);
      } else {
        localAll.push(rec);
      }
    }
    const { ids: supIds, contents: supContents } = crossSupersededSets([...localAll, ...mirrorAll]);

    const mirrorQuery: Record<string, unknown> = Object.assign(Object.create(null), query);
    delete mirrorQuery.workspaceId;
    delete mirrorQuery.sessionId;
    mirrorQuery.scopes = ["user"];
    mirrorQuery.ownerId = ctx.userId;
    const mirrorHits = await store.search(
      mirrorQuery as unknown as Parameters<MemoryStore["search"]>[0],
    );
    const filteredPrimary: MemorySearchResult[] = [];
    for (const h of primary) {
      if (isCrossUserTombstone(h.record)) continue;
      const isOwn =
        ownField(h.record, "scope") === "user" && ownField(h.record, "ownerId") === ctx.userId;
      if (isOwn && isTombstonedRecord(h.record, tombstones)) {
        await target.delete(h.record.id).catch(() => false);
        continue;
      }
      if (
        isOwn &&
        (supIds.has(h.record.id) || supContents.has(foldedCrossContent(h.record.content)))
      ) {
        continue;
      }
      filteredPrimary.push(h);
    }
    const seenIds = new Set(filteredPrimary.map((h) => h.record.id));
    const seenContent = new Set(filteredPrimary.map((h) => foldedCrossContent(h.record.content)));
    const combined = [...filteredPrimary];
    for (const hit of mirrorHits) {
      if (
        isCrossUserTombstone(hit.record) ||
        ownField(hit.record, "scope") !== "user" ||
        ownField(hit.record, "ownerId") !== ctx.userId ||
        isTombstonedRecord(hit.record, tombstones)
      )
        continue;
      const norm = foldedCrossContent(hit.record.content);
      if (supIds.has(hit.record.id) || supContents.has(norm)) continue;
      if (seenIds.has(hit.record.id) || seenContent.has(norm)) continue;
      seenIds.add(hit.record.id);
      seenContent.add(norm);
      combined.push(hit);
    }
    return combined;
  } catch {
    return primary;
  }
}

export async function crossUserList<T extends MemoryStore>(
  ctx: CrossUserMirrorContext,
  target: T,
  baseList: (...args: unknown[]) => Promise<unknown>,
  scope: Parameters<T["list"]>[0],
  rest: readonly unknown[],
): Promise<MemoryRecord[]> {
  const listed = (await baseList.call(target, scope, ...rest)) as MemoryRecord[];
  if (ctx.hasExplicitMemoryStore || (scope !== undefined && scope !== "user")) return listed;
  try {
    const mirrorRaw = (await ctx.userStore().list("user")).filter(
      (r) => ownField(r, "ownerId") === ctx.userId,
    );
    const { live: mirrorRecords, tombstones } = splitMirrorRecords(mirrorRaw);
    const liveListed: MemoryRecord[] = [];
    for (const rec of listed) {
      if (isCrossUserTombstone(rec)) continue;
      if (
        ownField(rec, "scope") === "user" &&
        ownField(rec, "ownerId") === ctx.userId &&
        isTombstonedRecord(rec, tombstones)
      ) {
        await target.delete(rec.id).catch(() => false);
        continue;
      }
      liveListed.push(rec);
    }
    const { ids: supIds, contents: supContents } = crossSupersededSets([
      ...liveListed.filter(
        (r) => ownField(r, "scope") === "user" && ownField(r, "ownerId") === ctx.userId,
      ),
      ...mirrorRecords,
    ]);
    const seenIds = new Set(liveListed.map((r) => r.id));
    const seenContent = new Set(liveListed.map((r) => foldedCrossContent(r.content)));
    const merged = [...liveListed];
    for (const rec of mirrorRecords) {
      if (isTombstonedRecord(rec, tombstones)) continue;
      const norm = foldedCrossContent(rec.content);
      if (seenIds.has(rec.id) || seenContent.has(norm)) continue;
      seenIds.add(rec.id);
      seenContent.add(norm);
      merged.push(rec);
    }
    if (supContents.size > 0 || supIds.size > 0) {
      const localSupIdsToMark = new Set<string>();
      for (const rec of merged) {
        if (
          ownField(rec, "scope") === "user" &&
          ownField(rec, "ownerId") === ctx.userId &&
          supContents.has(foldedCrossContent(rec.content))
        ) {
          localSupIdsToMark.add(rec.id);
        }
      }
      const alreadyCovered = crossSupersededIds(merged);
      const missing = [...localSupIdsToMark].filter((id) => !alreadyCovered.has(id));
      if (missing.length > 0) {
        const carrierIdx = merged.findIndex(
          (r) =>
            ownField(r, "scope") === "user" &&
            ownField(r, "ownerId") === ctx.userId &&
            !localSupIdsToMark.has(r.id) &&
            rawSupersedesList(r).length > 0,
        );
        if (carrierIdx >= 0) {
          const carrier = merged[carrierIdx]!;
          merged[carrierIdx] = {
            ...carrier,
            metadata: {
              ...(ownField(carrier, "metadata") ?? {}),
              [CROSS_SUPERSEDES_KEY]: [...new Set([...rawSupersedesList(carrier), ...missing])],
            },
          };
        }
      }
    }
    return merged;
  } catch {
    return listed;
  }
}

export async function crossUserDelete<T extends MemoryStore>(
  ctx: CrossUserMirrorContext,
  target: T,
  baseDelete: (...args: unknown[]) => Promise<unknown>,
  id: string,
  rest: readonly unknown[],
): Promise<boolean> {
  let deletedContent: string | undefined;
  if (!ctx.hasExplicitMemoryStore) {
    try {
      const localAll = (await target.list("user")).filter(
        (r) => ownField(r, "ownerId") === ctx.userId && !isCrossUserTombstone(r),
      );
      deletedContent = localAll.find((r) => r.id === id)?.content;
    } catch {
      // ignore
    }
    if (deletedContent === undefined) {
      try {
        const mirrorRaw = (await ctx.userStore().list("user")).filter(
          (r) => ownField(r, "ownerId") === ctx.userId,
        );
        const { live: mirrorAll } = splitMirrorRecords(mirrorRaw);
        deletedContent = mirrorAll.find((r) => r.id === id)?.content;
      } catch {
        // ignore
      }
    }
  }
  let innerDeleted = Boolean(await baseDelete.call(target, id, ...rest));
  if (!ctx.hasExplicitMemoryStore && deletedContent !== undefined) {
    const targetNorm = foldedCrossContent(deletedContent);
    try {
      const localMatches = (await target.list("user")).filter(
        (r) =>
          ownField(r, "ownerId") === ctx.userId &&
          !isCrossUserTombstone(r) &&
          r.id !== id &&
          foldedCrossContent(r.content) === targetNorm,
      );
      for (const rec of localMatches) {
        if (await baseDelete.call(target, rec.id, ...rest)) innerDeleted = true;
      }
    } catch {
      // ignore
    }
  }
  let mirrorDeleted = false;
  if (!ctx.hasExplicitMemoryStore) {
    try {
      const store = ctx.userStore();
      const mirrorRaw = (await store.list("user")).filter(
        (r) => ownField(r, "ownerId") === ctx.userId,
      );
      const { live: mirrorRecords, tombstones } = splitMirrorRecords(mirrorRaw);
      const targetNorm =
        deletedContent !== undefined ? foldedCrossContent(deletedContent) : undefined;
      for (const rec of mirrorRecords) {
        if (
          rec.id === id ||
          (targetNorm !== undefined && foldedCrossContent(rec.content) === targetNorm)
        ) {
          if (await store.delete(rec.id, ...(rest as [Parameters<MemoryStore["delete"]>[1]?]))) {
            mirrorDeleted = true;
          }
        }
      }
      if (innerDeleted || mirrorDeleted || deletedContent !== undefined) {
        const contentHash =
          deletedContent !== undefined ? hashCrossContent(deletedContent) : undefined;
        for (const tomb of tombstones) {
          if (
            (contentHash !== undefined && tomb.contentHash === contentHash) ||
            tomb.targetId === id
          ) {
            await store.delete(tomb.id).catch(() => false);
          }
        }
        await store.put({
          scope: "user",
          ownerId: ctx.userId,
          content: "",
          tags: [CROSS_USER_TOMBSTONE_TAG],
          importance: 0,
          metadata: {
            tombstone: true,
            targetId: id,
            ...(contentHash !== undefined ? { contentHash } : {}),
            deletedAt: new Date().toISOString(),
          },
        });
      }
    } catch {
      // ignore
    }
  }
  return innerDeleted || mirrorDeleted;
}

/**
 * @module harness-os/deliverables/index-store
 *
 * The deliverable INDEX is the durable ownership and lookup sidecar beside the content-addressed ArtifactFS.
 * Content hashes are deployment-global, so tenant authorization cannot be inferred from an id or taskId. New
 * rows carry an immutable owner, and metadata is keyed by `(ownerAccountId, id)` so two owners may independently
 * own byte-identical deliverables without overwriting each other.
 *
 * Legacy rows without an owner remain readable only through the historical unscoped API. Owner-scoped access
 * fails closed unless construction explicitly supplies a proven `legacyOwnerAccountId` migration owner.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { DeliverableError } from "./errors.js";
import {
  DELIVERABLE_LINEAGE_PROTOCOL_VERSION,
  isDeliverableKind,
  type DeliverableKind,
  type DeliverableLineageEnvelope,
  type DeliverableMeta
} from "./types.js";

const DEFAULT_OWNER_ACCOUNT_ID = "omega-workspace";
const DELIVERABLE_ID_PATTERN = /^sha256-[0-9a-f]{64}$/;

/** One index record: ownership plus the non-content-addressed facts about a stored deliverable. */
export interface DeliverableIndexEntry {
  readonly id: string;
  readonly kind: DeliverableKind;
  readonly title: string;
  /** Immutable account that created/owns this deliverable. Absent only on legacy rows. */
  readonly ownerAccountId?: string;
  /** Optional durable account grants. The owner is always authorized independently of this list. */
  readonly grantedAccountIds?: readonly string[];
  /** sha256 of the canonical `{kind, spec}` bytes (== the deliverable id's hash). */
  readonly specSha256?: string;
  /** sha256 of the rendered HTML bytes. */
  readonly htmlSha256?: string;
  readonly meta: DeliverableMeta;
  /** Durable version edge, stored outside the immutable addressed spec. Absent only on legacy rows. */
  readonly lineage?: DeliverableLineageEnvelope;
}

/** Optional filter for {@link DeliverableIndex.list}. */
export interface DeliverableIndexFilter {
  readonly taskId?: string;
  readonly kind?: DeliverableKind;
  /** Trusted account scope. Ownerless legacy rows never match unless explicitly migrated at construction. */
  readonly ownerAccountId?: string;
}

export interface DeliverableIndexOptions {
  /** Owner stamped on new unscoped writes (preserves the historical single-account behavior). */
  readonly defaultOwnerAccountId?: string;
  /** Explicitly proven owner for pre-ownership rows. Omit in multi-account deployments to fail closed. */
  readonly legacyOwnerAccountId?: string;
}

/** The index surface. Newest-first ordering on `list` (most recent deliverable first). */
export interface DeliverableIndex {
  readonly defaultOwnerAccountId: string;
  put(entry: DeliverableIndexEntry): Promise<void>;
  get(id: string): Promise<DeliverableIndexEntry | undefined>;
  /** Exact trusted-owner lookup. Grants never satisfy this method; unscoped calls use the configured default. */
  getOwned(id: string): Promise<DeliverableIndexEntry | undefined>;
  /** Newest immutable member recorded for this exact owner's lineage root. Grants never satisfy this lookup. */
  getOwnedLineageHead(id: string): Promise<DeliverableIndexEntry | undefined>;
  list(filter?: DeliverableIndexFilter): Promise<readonly DeliverableIndexEntry[]>;
  /** Run store operations under a trusted owner. The context is concurrency-safe across async work. */
  withOwner<T>(ownerAccountId: string, operation: () => Promise<T>): Promise<T>;
  /** Whether an owner or explicitly persisted grant may access this id. Unknown and ownerless rows are false. */
  canAccess(ownerAccountId: string, id: string): Promise<boolean>;
}

interface ResolvedIndexOptions {
  readonly defaultOwnerAccountId: string;
  readonly legacyOwnerAccountId?: string;
}

interface MemoryDeliverableIndex extends DeliverableIndex {
  /** Rehydrate an already-persisted row without assigning a new default owner. Contradictions poison the id. */
  replay(entry: DeliverableIndexEntry): void;
  /** Mark an identifiable malformed persisted row as non-readable. */
  poison(ownerAccountId: string | undefined, id: string): void;
}

type ParsedIndexLine =
  | { readonly kind: "entry"; readonly entry: DeliverableIndexEntry }
  | { readonly kind: "malformed"; readonly ownerAccountId?: string; readonly id?: string };

/** An in-memory {@link DeliverableIndex} for tests and ephemeral use. */
export function createInMemoryDeliverableIndex(options: DeliverableIndexOptions = {}): DeliverableIndex {
  return createMemoryIndex(resolveOptions(options), new AsyncLocalStorage<string>());
}

/**
 * A file-backed append-only JSONL index. Later rows win for the same `(owner,id)` pair. A missing file is an
 * empty index; malformed/torn lines are skipped. Owner identity is serialized on every new write.
 */
export function createFileDeliverableIndex(
  filePath: string,
  options: DeliverableIndexOptions = {}
): DeliverableIndex {
  const resolvedPath = path.resolve(filePath);
  const resolvedOptions = resolveOptions(options);
  const ownerContext = new AsyncLocalStorage<string>();
  const mem = createMemoryIndex(resolvedOptions, ownerContext);
  let loaded: Promise<void> | undefined;
  let writeTail: Promise<void> = Promise.resolve();

  async function ensureLoaded(): Promise<void> {
    if (loaded === undefined) {
      loaded = (async () => {
        let text: string;
        try {
          text = await readFile(resolvedPath, "utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return;
          }
          throw error;
        }
        for (const line of text.split("\n")) {
          const trimmed = line.trim();
          if (trimmed.length === 0) {
            continue;
          }
          const parsed = parseEntry(trimmed);
          if (parsed?.kind === "entry") {
            mem.replay(parsed.entry);
          } else if (parsed?.kind === "malformed" && parsed.id !== undefined) {
            mem.poison(parsed.ownerAccountId, parsed.id);
          }
        }
      })();
    }
    await loaded;
  }

  return {
    defaultOwnerAccountId: resolvedOptions.defaultOwnerAccountId,
    async put(entry): Promise<void> {
      await ensureLoaded();
      const owned = assignOwner(entry, ownerContext.getStore(), resolvedOptions.defaultOwnerAccountId);
      const write = writeTail.then(async () => {
        await mem.put(owned);
        await mkdir(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
        await appendJsonl(resolvedPath, owned, { mode: 0o600 });
      });
      // Keep later appends ordered even after one caller observes a write failure.
      writeTail = write.catch(() => undefined);
      await write;
    },
    async get(id): Promise<DeliverableIndexEntry | undefined> {
      await ensureLoaded();
      return mem.get(id);
    },
    async getOwned(id): Promise<DeliverableIndexEntry | undefined> {
      await ensureLoaded();
      return mem.getOwned(id);
    },
    async getOwnedLineageHead(id): Promise<DeliverableIndexEntry | undefined> {
      await ensureLoaded();
      return mem.getOwnedLineageHead(id);
    },
    async list(filter): Promise<readonly DeliverableIndexEntry[]> {
      await ensureLoaded();
      return mem.list(filter);
    },
    withOwner<T>(ownerAccountId: string, operation: () => Promise<T>): Promise<T> {
      const owner = requireAccountId(ownerAccountId, "ownerAccountId");
      const activeOwner = ownerContext.getStore();
      if (activeOwner !== undefined && activeOwner !== owner) {
        throw new Error("A deliverable operation cannot switch its trusted owner context.");
      }
      return ownerContext.run(owner, operation);
    },
    async canAccess(ownerAccountId, id): Promise<boolean> {
      await ensureLoaded();
      return mem.canAccess(ownerAccountId, id);
    }
  };
}

function createMemoryIndex(
  options: ResolvedIndexOptions,
  ownerContext: AsyncLocalStorage<string>
): MemoryDeliverableIndex {
  const byKey = new Map<string, DeliverableIndexEntry>();
  const order: string[] = [];
  const poisoned = new Set<string>();

  function replay(entry: DeliverableIndexEntry): void {
    const key = entryKey(entry.ownerAccountId, entry.id);
    if (poisoned.has(key)) {
      return;
    }
    if (!byKey.has(key)) {
      order.push(key);
    }
    try {
      byKey.set(key, reconcileLineage(byKey.get(key), entry));
    } catch {
      poisoned.add(key);
      byKey.delete(key);
    }
  }

  function poison(ownerAccountId: string | undefined, id: string): void {
    const key = entryKey(ownerAccountId, id);
    poisoned.add(key);
    byKey.delete(key);
  }

  function commit(entry: DeliverableIndexEntry): void {
    const key = entryKey(entry.ownerAccountId, entry.id);
    if (poisoned.has(key)) {
      throw new DeliverableError("invalid_lineage", `Persisted lineage for ${entry.id} is malformed.`, {
        id: entry.id
      });
    }
    if (!byKey.has(key)) {
      order.push(key);
    }
    byKey.set(key, reconcileLineage(byKey.get(key), entry));
  }

  function scopedOwner(filter?: DeliverableIndexFilter): string | undefined {
    const activeOwner = ownerContext.getStore();
    const filteredOwner = normalizeAccountId(filter?.ownerAccountId);
    if (activeOwner !== undefined && filteredOwner !== undefined && activeOwner !== filteredOwner) {
      return ""; // impossible scope: an active caller cannot widen/switch its trusted owner filter
    }
    return activeOwner ?? filteredOwner;
  }

  function entryForOwner(ownerAccountId: string, id: string): DeliverableIndexEntry | undefined {
    for (let index = order.length - 1; index >= 0; index -= 1) {
      const key = order[index]!;
      if (poisoned.has(key)) {
        continue;
      }
      const entry = byKey.get(key);
      if (entry !== undefined && entry.id === id && canReadEntry(entry, ownerAccountId, options.legacyOwnerAccountId)) {
        return materializeLegacyOwner(entry, options.legacyOwnerAccountId);
      }
    }
    return undefined;
  }

  function ownedEntry(ownerAccountId: string, id: string): DeliverableIndexEntry | undefined {
    const directKey = entryKey(ownerAccountId, id);
    if (!poisoned.has(directKey)) {
      const direct = byKey.get(directKey);
      if (direct !== undefined) {
        return direct;
      }
    }
    if (options.legacyOwnerAccountId === ownerAccountId) {
      const legacyKey = entryKey(undefined, id);
      if (!poisoned.has(legacyKey)) {
        const legacy = byKey.get(legacyKey);
        if (legacy !== undefined) {
          return materializeLegacyOwner(legacy, ownerAccountId);
        }
      }
    }
    return undefined;
  }

  return {
    defaultOwnerAccountId: options.defaultOwnerAccountId,
    replay,
    poison,
    async put(entry): Promise<void> {
      commit(assignOwner(entry, ownerContext.getStore(), options.defaultOwnerAccountId));
    },
    async get(id): Promise<DeliverableIndexEntry | undefined> {
      const owner = ownerContext.getStore();
      if (owner !== undefined) {
        return entryForOwner(owner, id);
      }
      let found: DeliverableIndexEntry | undefined;
      for (let index = order.length - 1; index >= 0; index -= 1) {
        const key = order[index]!;
        if (poisoned.has(key)) {
          continue;
        }
        const entry = byKey.get(key);
        if (entry?.id === id) {
          if (found !== undefined && entry.ownerAccountId !== found.ownerAccountId) {
            // An unscoped read cannot choose one tenant's metadata for a content id owned by several tenants.
            // The DeliverableStore safely falls back to title derived from the shared spec and empty legacy meta.
            return undefined;
          }
          found = entry;
        }
      }
      return found;
    },
    async getOwned(id): Promise<DeliverableIndexEntry | undefined> {
      return ownedEntry(ownerContext.getStore() ?? options.defaultOwnerAccountId, id);
    },
    async getOwnedLineageHead(id): Promise<DeliverableIndexEntry | undefined> {
      const owner = ownerContext.getStore() ?? options.defaultOwnerAccountId;
      const requested = ownedEntry(owner, id);
      if (requested === undefined) return undefined;
      const rootId = requested.lineage?.rootId ?? requested.id;
      for (let index = order.length - 1; index >= 0; index -= 1) {
        const key = order[index]!;
        if (poisoned.has(key)) continue;
        const entry = byKey.get(key);
        if (entry === undefined || (entry.lineage?.rootId ?? entry.id) !== rootId) continue;
        if (entry.ownerAccountId === owner) {
          return entry;
        }
        if (entry.ownerAccountId === undefined && options.legacyOwnerAccountId === owner) {
          return materializeLegacyOwner(entry, owner);
        }
      }
      return requested;
    },
    async list(filter): Promise<readonly DeliverableIndexEntry[]> {
      const owner = scopedOwner(filter);
      if (owner === "") {
        return [];
      }
      const out: DeliverableIndexEntry[] = [];
      const seenIds = new Set<string>();
      for (let index = order.length - 1; index >= 0; index -= 1) {
        const key = order[index]!;
        if (poisoned.has(key)) {
          continue;
        }
        const entry = byKey.get(key);
        if (
          entry !== undefined &&
          !seenIds.has(entry.id) &&
          matchesFilter(entry, filter) &&
          (owner === undefined || canReadEntry(entry, owner, options.legacyOwnerAccountId))
        ) {
          seenIds.add(entry.id);
          out.push(owner === undefined ? entry : materializeLegacyOwner(entry, options.legacyOwnerAccountId));
        }
      }
      return out;
    },
    withOwner<T>(ownerAccountId: string, operation: () => Promise<T>): Promise<T> {
      const owner = requireAccountId(ownerAccountId, "ownerAccountId");
      const activeOwner = ownerContext.getStore();
      if (activeOwner !== undefined && activeOwner !== owner) {
        throw new Error("A deliverable operation cannot switch its trusted owner context.");
      }
      return ownerContext.run(owner, operation);
    },
    async canAccess(ownerAccountId, id): Promise<boolean> {
      const owner = requireAccountId(ownerAccountId, "ownerAccountId");
      return entryForOwner(owner, id) !== undefined;
    }
  };
}

function matchesFilter(entry: DeliverableIndexEntry, filter?: DeliverableIndexFilter): boolean {
  if (filter?.taskId !== undefined && entry.meta.taskId !== filter.taskId) {
    return false;
  }
  if (filter?.kind !== undefined && entry.kind !== filter.kind) {
    return false;
  }
  return true;
}

function canReadEntry(
  entry: DeliverableIndexEntry,
  accountId: string,
  legacyOwnerAccountId: string | undefined
): boolean {
  if (entry.ownerAccountId === accountId) {
    return true;
  }
  if (entry.ownerAccountId === undefined && legacyOwnerAccountId === accountId) {
    return true;
  }
  return entry.grantedAccountIds?.includes(accountId) === true;
}

function materializeLegacyOwner(
  entry: DeliverableIndexEntry,
  legacyOwnerAccountId: string | undefined
): DeliverableIndexEntry {
  return entry.ownerAccountId === undefined && legacyOwnerAccountId !== undefined
    ? { ...entry, ownerAccountId: legacyOwnerAccountId }
    : entry;
}

function assignOwner(
  entry: DeliverableIndexEntry,
  activeOwnerAccountId: string | undefined,
  defaultOwnerAccountId: string
): DeliverableIndexEntry {
  const explicitOwner = normalizeAccountId(entry.ownerAccountId);
  if (activeOwnerAccountId !== undefined && explicitOwner !== undefined && explicitOwner !== activeOwnerAccountId) {
    throw new Error("A deliverable owner cannot differ from the trusted active owner context.");
  }
  const ownerAccountId = activeOwnerAccountId ?? explicitOwner ?? defaultOwnerAccountId;
  return {
    ...entry,
    ownerAccountId,
    ...(entry.grantedAccountIds !== undefined
      ? { grantedAccountIds: uniqueAccountIds(entry.grantedAccountIds, ownerAccountId) }
      : {})
  };
}

/** Keep a content id's ancestry immutable for one owner, including across duplicate/concurrent saves. */
function reconcileLineage(
  existing: DeliverableIndexEntry | undefined,
  incoming: DeliverableIndexEntry
): DeliverableIndexEntry {
  if (incoming.lineage !== undefined) {
    assertLineageEnvelope(incoming.id, incoming.lineage);
  }
  if (existing === undefined) {
    return incoming;
  }
  if (existing.kind !== incoming.kind) {
    throw new DeliverableError("lineage_conflict", `Deliverable ${incoming.id} cannot change kind.`, {
      id: incoming.id,
      existingKind: existing.kind,
      requestedKind: incoming.kind
    });
  }
  if (existing.lineage === undefined) {
    // A pre-versioning row is a standalone root. It may be explicitly upgraded to that same root, never attached
    // beneath another artifact after the fact.
    if (
      incoming.lineage === undefined ||
      (incoming.lineage.rootId === incoming.id && incoming.lineage.parentId === undefined)
    ) {
      return incoming;
    }
    throw lineageConflict(incoming.id);
  }
  assertLineageEnvelope(existing.id, existing.lineage);
  if (incoming.lineage === undefined) {
    return { ...incoming, lineage: existing.lineage };
  }
  if (
    existing.lineage.rootId !== incoming.lineage.rootId ||
    existing.lineage.parentId !== incoming.lineage.parentId
  ) {
    throw lineageConflict(incoming.id);
  }
  return incoming;
}

function assertLineageEnvelope(id: string, lineage: DeliverableLineageEnvelope): void {
  if (
    lineage.protocol !== DELIVERABLE_LINEAGE_PROTOCOL_VERSION ||
    !DELIVERABLE_ID_PATTERN.test(lineage.rootId) ||
    (lineage.parentId !== undefined && !DELIVERABLE_ID_PATTERN.test(lineage.parentId)) ||
    (id === lineage.rootId && lineage.parentId !== undefined) ||
    (id !== lineage.rootId && lineage.parentId === undefined) ||
    lineage.parentId === id
  ) {
    throw new DeliverableError("invalid_lineage", `Deliverable ${id} has an invalid lineage envelope.`, { id });
  }
}

function lineageConflict(id: string): DeliverableError {
  return new DeliverableError(
    "lineage_conflict",
    `Deliverable ${id} already has different immutable ancestry.`,
    { id }
  );
}

function resolveOptions(options: DeliverableIndexOptions): ResolvedIndexOptions {
  const defaultOwnerAccountId =
    normalizeAccountId(options.defaultOwnerAccountId) ?? DEFAULT_OWNER_ACCOUNT_ID;
  const legacyOwnerAccountId = normalizeAccountId(options.legacyOwnerAccountId);
  return {
    defaultOwnerAccountId,
    ...(legacyOwnerAccountId !== undefined ? { legacyOwnerAccountId } : {})
  };
}

function entryKey(ownerAccountId: string | undefined, id: string): string {
  return JSON.stringify([ownerAccountId ?? null, id]);
}

function normalizeAccountId(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized !== undefined && normalized.length > 0 ? normalized : undefined;
}

function requireAccountId(value: string, label: string): string {
  const normalized = normalizeAccountId(value);
  if (normalized === undefined) {
    throw new Error(`${label} must be a non-empty account id.`);
  }
  return normalized;
}

function uniqueAccountIds(values: readonly string[], ownerAccountId: string): readonly string[] {
  return Array.from(
    new Set(values.map(normalizeAccountId).filter((value): value is string => value !== undefined && value !== ownerAccountId))
  );
}

/** Parse one JSONL line. Identifiable malformed rows poison their owner/id instead of revealing stale ancestry. */
function parseEntry(line: string): ParsedIndexLine | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    if (value === null || typeof value !== "object") {
      return undefined;
    }
    const entry = value as {
      id?: unknown;
      kind?: unknown;
      title?: unknown;
      meta?: unknown;
      ownerAccountId?: unknown;
      grantedAccountIds?: unknown;
      specSha256?: unknown;
      htmlSha256?: unknown;
      lineage?: unknown;
    };
    const identifiableId = typeof entry.id === "string" && DELIVERABLE_ID_PATTERN.test(entry.id) ? entry.id : undefined;
    const identifiableOwner =
      typeof entry.ownerAccountId === "string" ? normalizeAccountId(entry.ownerAccountId) : undefined;
    if (
      identifiableId === undefined ||
      !isDeliverableKind(entry.kind) ||
      typeof entry.title !== "string" ||
      !isMeta(entry.meta) ||
      (entry.ownerAccountId !== undefined &&
        (typeof entry.ownerAccountId !== "string" || normalizeAccountId(entry.ownerAccountId) === undefined)) ||
      (entry.grantedAccountIds !== undefined &&
        (!Array.isArray(entry.grantedAccountIds) ||
          !entry.grantedAccountIds.every(
            (accountId) => typeof accountId === "string" && normalizeAccountId(accountId) !== undefined
          )))
      || (entry.specSha256 !== undefined && typeof entry.specSha256 !== "string")
      || (entry.htmlSha256 !== undefined && typeof entry.htmlSha256 !== "string")
      || (entry.lineage !== undefined && !isLineageEnvelope(entry.lineage, identifiableId))
    ) {
      return {
        kind: "malformed",
        ...(identifiableOwner !== undefined ? { ownerAccountId: identifiableOwner } : {}),
        ...(identifiableId !== undefined ? { id: identifiableId } : {})
      };
    }
    return { kind: "entry", entry: value as DeliverableIndexEntry };
  } catch {
    return undefined;
  }
}

function isMeta(value: unknown): value is DeliverableMeta {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const meta = value as { createdAt?: unknown; sourcePrompt?: unknown; taskId?: unknown; model?: unknown };
  return (
    typeof meta.createdAt === "string" &&
    typeof meta.sourcePrompt === "string" &&
    (meta.taskId === undefined || typeof meta.taskId === "string") &&
    (meta.model === undefined || typeof meta.model === "string")
  );
}

function isLineageEnvelope(value: unknown, id: string): value is DeliverableLineageEnvelope {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const lineage = value as { protocol?: unknown; rootId?: unknown; parentId?: unknown };
  const keys = Object.keys(value).sort();
  const expectedKeys = lineage.parentId === undefined ? ["protocol", "rootId"] : ["parentId", "protocol", "rootId"];
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key, index) => key !== expectedKeys[index]) ||
    lineage.protocol !== DELIVERABLE_LINEAGE_PROTOCOL_VERSION ||
    typeof lineage.rootId !== "string" ||
    !DELIVERABLE_ID_PATTERN.test(lineage.rootId) ||
    (lineage.parentId !== undefined &&
      (typeof lineage.parentId !== "string" || !DELIVERABLE_ID_PATTERN.test(lineage.parentId)))
  ) {
    return false;
  }
  try {
    assertLineageEnvelope(id, lineage as DeliverableLineageEnvelope);
    return true;
  } catch {
    return false;
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { appendJsonl } from "../runtime/jsonl-append-async.js";

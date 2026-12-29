import { createTenantScopedMemoryStore, memoryCallerMayDelete, MEMORY_SUPERSEDES_METADATA_KEY, type MemoryScope, type MemoryScopeIdentity, type MemoryTenancyOptions, type OmegaRuntime } from "@omega/core";
import { STUDIO_MEMORY_RECORD_KINDS, type StudioMemoryRecord, type StudioMemoryRecordKind, type StudioMemorySearchMode, type StudioRunMemory } from "@omega/studio-protocol";
import type { StudioWorkflowFixture } from "../server.js";

// A leaf module: the worker imports it without loading Studio's chat code.
export const MEMORY_UNAVAILABLE: StudioRunMemory = { available: false, reason: "This entry does not expose its memory store here." };

/** The run was made by code that is not loaded any more. Its memory is there, but it is read through the code of its own run only. */
export const MEMORY_OF_EARLIER_CODE: StudioRunMemory = { available: false, reason: "Your code was loaded again since this answer. Ask once more in this chat to see its memory here." };

/** Optional search parameters forwarded into `listRuntimeMemory`. */
export interface StudioRunMemorySearch {
  readonly q?: string;
  readonly mode?: StudioMemorySearchMode;
  readonly scope?: StudioMemoryRecord["scope"];
}

const ALL_MEMORY_SCOPES: readonly MemoryScope[] = ["global", "org", "workspace", "agent", "user", "session"];

function tokenize(text: string): readonly string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/u).filter((token) => token.length > 0);
}

/** Deterministic lexical relevance score (0–1) used for lexical fallback or direct substring/tag matches. */
function lexicalScore(record: Pick<StudioMemoryRecord, "content" | "tags">, query: string): number {
  const needle = query.trim().toLowerCase();
  if (needle === "") return 0;
  const content = record.content.toLowerCase();
  const tags = record.tags.map((tag) => tag.toLowerCase());
  const exactPhrase = content.includes(needle) || tags.some((tag) => tag.includes(needle));
  const tokens = tokenize(needle);
  if (tokens.length === 0) return exactPhrase ? 1 : 0;
  let matched = 0;
  for (const token of tokens) {
    if (content.includes(token) || tags.some((tag) => tag.includes(token))) matched += 1;
  }
  if (matched === 0 && !exactPhrase) return 0;
  const coverage = matched / tokens.length;
  const boost = exactPhrase ? 0.25 : 0;
  return Math.round(Math.min(1, coverage * 0.75 + boost) * 1000) / 1000;
}

function normalizeScore(raw: number, maxRaw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  const value = maxRaw > 1 ? raw / maxRaw : raw;
  return Math.round(Math.max(0, Math.min(1, value)) * 1000) / 1000;
}

/**
 * Whether the store can compare meanings. A store with a place for an embedder can when one is there: the descriptor of such a store
 * names what its database can do, with or without one. The descriptor decides only for a store that has no such place.
 * Without an embedder a search compares words, whatever mode was asked for.
 */
function searchesByMeaning(store: object): boolean {
  try {
    if (ranksByVectors(store)) return true;
    if (Object.hasOwn(store, "embedder")) return false;
    // A store in front of another one: the inner one searches.
    const inner: unknown = Object.hasOwn(store, "inner") ? Reflect.get(store, "inner") : undefined;
    if (inner !== null && typeof inner === "object" && Object.hasOwn(inner, "embedder")) return ranksByVectors(inner);
    return describesVectorSearch(store);
  } catch { return false; }
}

/** An embedder of its own, or a vector source it was given to ask (`vectorSource`). */
function ranksByVectors(store: object): boolean {
  return ["embedder", "vectorSource"].some((name) => Object.hasOwn(store, name) && Reflect.get(store, name) != null);
}

function describesVectorSearch(store: object): boolean {
  const describe: unknown = Reflect.get(store, "describe");
  const described: unknown = typeof describe === "function" ? Reflect.apply(describe, store, []) : undefined;
  const capabilities = described !== null && typeof described === "object" && Object.hasOwn(described, "capabilities") ? (described as { readonly capabilities: unknown }).capabilities : undefined;
  return capabilities !== null && typeof capabilities === "object" && Object.hasOwn(capabilities, "vectorSearch") && (capabilities as { readonly vectorSearch: unknown }).vectorSearch === true;
}

/** Callers have already refused omega-agent and bridge entries; filter and cap before records leave their runtime. */
export async function listRuntimeMemory(fixture: StudioWorkflowFixture | undefined, identity: MemoryScopeIdentity, search?: StudioRunMemorySearch): Promise<StudioRunMemory> {
  if (fixture === undefined) return MEMORY_UNAVAILABLE;
  const app = fixture.app as { readonly runtime?: OmegaRuntime; listMemory?(identity: MemoryScopeIdentity, search?: StudioRunMemorySearch): Promise<StudioRunMemory> } | undefined;
  const runtime = app === undefined ? fixture.runnerOptions?.runtime : app.runtime;
  if (runtime?.memory === undefined) return app?.listMemory?.(identity, search) ?? MEMORY_UNAVAILABLE;
  const memory = createTenantScopedMemoryStore(runtime.memory, identity);
  const tenancy = declaredTenancy(runtime.memory);
  const orgId = Object.hasOwn(identity, "orgId") ? identity.orgId : undefined;
  // The single-org store permits a missing caller org; the drawer must not expose a named org without it.
  const listed = (await memory.list()).filter((record) => {
    const recordOrgId = Object.hasOwn(record, "orgId") ? record.orgId : undefined;
    const scope = Object.hasOwn(record, "scope") ? record.scope : undefined;
    return scope === "global" || recordOrgId === undefined || recordOrgId === orgId;
  });
  const superseded = new Set(listed.flatMap((record) => {
    const metadata = Object.hasOwn(record, "metadata") ? record.metadata : undefined;
    const ids = metadata != null && Object.hasOwn(metadata, MEMORY_SUPERSEDES_METADATA_KEY) ? metadata[MEMORY_SUPERSEDES_METADATA_KEY] : undefined;
    return (typeof ids === "string" ? [ids] : Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []).filter((id) => id !== record.id);
  }));
  const visible = listed.filter((record) => !superseded.has(record.id)).map((record): StudioMemoryRecord => {
    const scope = Object.hasOwn(record, "scope") ? record.scope : undefined;
    if (scope === undefined) throw new Error("Memory record has no scope.");
    const ownerId = Object.hasOwn(record, "ownerId") ? record.ownerId : undefined;
    const memoryKind = recordMemoryKind(record);
    return { id: record.id, scope, content: record.content, tags: record.tags, createdAt: record.createdAt,
      changeable: memoryCallerMayDelete(record, { identity }, tenancy), shared: scope === "global" || (scope === "session" && ownerId == null),
      ...(record.metadata === undefined ? {} : { metadata: record.metadata }), ...(memoryKind === undefined ? {} : { memoryKind }) };
  });
  const semanticSearch = searchesByMeaning(runtime.memory);
  const can = semanticSearch ? { semanticSearch } as const : {};
  const scopeFilter = search?.scope;
  const scoped = scopeFilter === undefined ? visible : visible.filter((record) => record.scope === scopeFilter);
  const queryText = search?.q?.trim() ?? "";
  if (queryText === "") {
    // list has no paging options: the cap bounds the response, not the underlying read.
    const records = scoped.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 200);
    return { available: true, records, ...can };
  }
  // The mode the store can serve, not the one asked for: words found by a store without an embedder are not a match by meaning.
  const requestedMode: StudioMemorySearchMode = semanticSearch ? search?.mode ?? "semantic" : "lexical";
  const byId = new Map(scoped.map((record) => [record.id, record]));
  const scopes: MemoryScope[] = scopeFilter === undefined ? [...ALL_MEMORY_SCOPES] : [scopeFilter];
  const scored: StudioMemoryRecord[] = [];
  let effectiveMode: StudioMemorySearchMode = requestedMode;
  if (typeof memory.search === "function") {
    try {
      const hits = await memory.search({
        text: queryText,
        scopes,
        limit: 200,
        retrieval: { mode: search?.mode === "lexical" ? "keyword" : "hybrid" }
      });
      const matchedHits = hits.filter((hit) => byId.has(hit.record.id) && Number.isFinite(hit.score) && hit.score > 0);
      // An embedder that could not answer leaves the store with its word scores: the hits then carry no similarity.
      if (matchedHits.length > 0 && matchedHits.every((hit) => hit.signals !== undefined && !Object.hasOwn(hit.signals, "embeddingScore"))) effectiveMode = "lexical";
      const maxRaw = matchedHits.reduce((best, hit) => Math.max(best, hit.score), 0);
      for (const hit of matchedHits) {
        const base = byId.get(hit.record.id)!;
        scored.push({ ...base, score: normalizeScore(hit.score, maxRaw), matchMode: effectiveMode });
      }
    } catch {
      effectiveMode = "lexical";
    }
  } else {
    effectiveMode = "lexical";
  }
  if (scored.length === 0) {
    effectiveMode = "lexical";
    for (const record of scoped) {
      const score = lexicalScore(record, queryText);
      if (score > 0) scored.push({ ...record, score, matchMode: "lexical" });
    }
  }
  scored.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return { available: true, records: scored.slice(0, 200), searchMode: effectiveMode, ...can };
}

// Store classes may declare tenancy on their prototype; ignore ambient Object.prototype defaults.
function declaredTenancy(store: object): MemoryTenancyOptions["tenancy"] {
  for (let holder: object | null = store; holder !== null && holder !== Object.prototype; holder = Object.getPrototypeOf(holder) as object | null) {
    if (Object.hasOwn(holder, "tenancy")) return Reflect.get(holder, "tenancy", store) as MemoryTenancyOptions["tenancy"];
  }
  return undefined;
}

/**
 * The kind its writer gave a record (MemoryRecord.kind), read as the record's own data property: one of the five
 * MemoryKind values, else undefined (no kind, another value, an inherited one or an accessor).
 */
export function recordMemoryKind(record: object): StudioMemoryRecordKind | undefined {
  const descriptor = Reflect.getOwnPropertyDescriptor(record, "kind");
  const kind: unknown = descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
  return STUDIO_MEMORY_RECORD_KINDS.find((known) => known === kind);
}

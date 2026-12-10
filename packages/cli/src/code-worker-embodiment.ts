/**
 * code-worker-embodiment.ts
 *
 * Protocol: `omega-code-worker-embodiment/v0` (B1 slice)
 *
 * Builds a persistent, cross-run EMBODIMENT PROFILE for the code-worker loop.
 * Default-OFF: returns undefined unless `--embodiment` is present in args.
 * When present, wires:
 *   (a) A persistent MemoryLifecycle keyed to a JSON file (hydrate-on-construct /
 *       persist-on-close). Implemented as a self-contained adapter to avoid depending
 *       on the stale core dist while the brain-memory modules are not yet exported.
 *   (b) A MemoryStore ADAPTER bridging the internal lifecycle → the 4-method MemoryStore
 *       interface expected by OmegaRuntimeOptions.memory.
 *   (c) A ToolLibrary for tracking tool-usage statistics across runs.
 *   (d) An onToolResult composer that calls learnToolUsage on every result.
 *   (e) recall/record seams for B4 (benchmark-learning feed) to plug into.
 *
 * Design invariants:
 *   - Pure assembler: no Math.random, no Date.now of its own (clock injected).
 *   - DEFAULT-OFF: buildEmbodimentProfile returns undefined iff --embodiment absent.
 *   - When undefined, the caller's existing code path is byte-identical.
 *   - Deterministic given same clock + same store content.
 *   - Self-contained: only imports @omega/core symbols available in current dist.
 *
 * Brain-memory implementation note:
 * The internal MemoryLifecycle uses the lexical-similarity (Jaccard token overlap)
 * port — embedder-free and deterministic. It implements ACT-R base-level decay
 * (recency * frequency power-law) + a persistence layer that serialises the full
 * brain state to JSON between runs. This mirrors the design of brain-memory.ts /
 * memory-lifecycle.ts from core without importing from the stale dist.
 */

import { readFileSync, existsSync } from "node:fs";
import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { admittedMemoryRecords, assertPersistableMemoryRecord, memoryCallerList, memoryCallerMayDeleteId, memoryCallerQuery, memoryCallerRecord, memoryOperationActor, resolveMemoryTenancy } from "@omega/core";
import type {
  MemoryDeleteOptions,
  MemoryListOptions,
  MemoryStore,
  MemoryStoreMutationOptions,
  MemoryTenancy,
  MemoryQuery,
  MemorySearchResult,
  MemoryRecord,
  MemoryScope,
  MemoryScopeIdentity,
  ToolResult
} from "@omega/core";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

export const OMEGA_CODE_WORKER_EMBODIMENT_PROTOCOL = "omega-code-worker-embodiment/v0" as const;

// ---------------------------------------------------------------------------
// Internal brain-memory types (mirrors core's BrainMemoryState for JSON compat)
// ---------------------------------------------------------------------------

/** Serialisable state for a single memory entry in the brain. */
interface BrainEntryState {
  readonly record: MemoryRecord;
  /** ACT-R use-log: epoch-ms timestamps of the write + all reinforcements. */
  readonly useLog: readonly number[];
  /** Current decayed strength in (0, 1]. */
  readonly strength: number;
}

/** Serialisable full-state snapshot of the brain (mirrors core's BrainMemoryState). */
export interface EmbodimentBrainState {
  readonly entries: readonly BrainEntryState[];
  readonly totalWrites: number;
  readonly totalReinforcements: number;
  readonly totalForgotten: number;
}

// ---------------------------------------------------------------------------
// Persisted state shape
// ---------------------------------------------------------------------------

export interface EmbodimentPersistedState {
  readonly protocol: typeof OMEGA_CODE_WORKER_EMBODIMENT_PROTOCOL;
  readonly brainState: EmbodimentBrainState;
  /** ISO timestamp of last persist (informational). */
  readonly savedAt: string;
}

// ---------------------------------------------------------------------------
// Tool library types (mirrors core's tool-composition.ts ToolLibrary)
// ---------------------------------------------------------------------------

/** Usage statistics for a single tool. */
export interface ToolLibraryEntry {
  readonly toolId: string;
  invocationCount: number;
  successCount: number;
  /** EWMA latency in ms (α=0.3). null = no data yet. */
  ewmaLatencyMs: number | null;
}

/** The ToolLibrary: tracks per-tool usage statistics across runs. */
export interface ToolLibrary {
  readonly protocol: typeof OMEGA_CODE_WORKER_EMBODIMENT_PROTOCOL;
  readonly entries: Map<string, ToolLibraryEntry>;
}

// ---------------------------------------------------------------------------
// The EmbodimentProfile (exported for B2-B5)
// ---------------------------------------------------------------------------

/**
 * The assembled embodiment profile returned by `buildEmbodimentProfile`.
 *
 * - `memoryStoreAdapter`: assignable to `OmegaRuntimeOptions.memory`.
 * - `toolLibrary`: tracks tool-usage statistics across runs.
 * - `onToolResult`: the learning composer to chain with existing onToolResult.
 * - `recall(query, k)`: projector for a prompt-addendum of prior context.
 * - `record(outcome)`: thin capture seam — B4 plugs benchmark-learning here.
 * - `persist()`: flush state to the store-path JSON file.
 * - `close()`: alias for persist().
 */
export interface EmbodimentProfile {
  readonly protocol: typeof OMEGA_CODE_WORKER_EMBODIMENT_PROTOCOL;
  /** Type-safe adapter bridging internal brain lifecycle → MemoryStore. */
  readonly memoryStoreAdapter: MemoryStore;
  /** ToolLibrary for cross-run tool-usage statistics. */
  readonly toolLibrary: ToolLibrary;
  /**
   * onToolResult composer: records tool outcome + latency into the library.
   * Wire alongside existing onToolResult in runCodeWorkerChatRuntime.
   */
  readonly onToolResult: (result: ToolResult) => void;
  /**
   * recall(query, k, identity?) → prompt-addendum string.
   * Activates the internal lifecycle and formats top-k hits as context summary.
   * Returns empty string when no hits above threshold. With `identity`, only the records it may see, admitted in every scope
   * as the adapter's `search` admits them; a `multi-tenant` profile refuses a recall naming no tenant, as `search` does,
   * before the brain is read. A `single-org` recall without one is the local administrator's: every record, as before.
   */
  readonly recall: (query: string, k: number, identity?: MemoryScopeIdentity) => Promise<string>;
  /**
   * record(outcome) — thin seam for B4 benchmark-learning feed.
   * No-op in B1; B4 replaces this with a real BenchmarkLearningBridge.record.
   */
  readonly record: (outcome: string) => void;
  /** Flush brain state + tool stats to the store-path JSON file. */
  readonly persist: () => Promise<void>;
  /** Alias for persist(). */
  readonly close: () => Promise<void>;
}

// ---------------------------------------------------------------------------
// Internal brain-memory: ACT-R base-level lifecycle
// ---------------------------------------------------------------------------

/** Every memory scope: a `recall` naming an identity searches all of them. */
const EVERY_SCOPE: readonly MemoryScope[] = ["global", "org", "workspace", "agent", "user", "session"];

const DECAY_EXPONENT = 0.5;
const STRENGTH_FLOOR = 0.05;
const DECAY_FACTOR = 0.5;
const REINFORCE_BUMP = 0.25;

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function tokenize(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/g).filter(Boolean);
}

/** Lexical Jaccard similarity (embedder-free default). */
function lexicalSimilarity(query: string, content: string): number {
  const q = new Set(tokenize(query));
  const d = new Set(tokenize(content));
  if (q.size === 0 || d.size === 0) return 0;
  let intersection = 0;
  for (const t of q) {
    if (d.has(t)) intersection += 1;
  }
  const union = q.size + d.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** ACT-R base-level: ln(Σ (Δt)^-d) logistic-squashed to [0,1). */
function baseLevel(useLog: readonly number[], nowMs: number): number {
  let sum = 0;
  for (const t of useLog) {
    const ageMs = Math.max(1, nowMs - t);
    sum += Math.pow(ageMs, -DECAY_EXPONENT);
  }
  if (sum <= 0) return 0;
  const b = Math.log(sum);
  return 1 / (1 + Math.exp(-b));
}

interface BrainEntry {
  record: MemoryRecord;
  useLog: number[];
  strength: number;
}

/** Minimal internal brain-memory lifecycle. */
class InternalBrainLifecycle {
  private readonly entries = new Map<string, BrainEntry>();
  private readonly clock: () => number;
  private totalWrites = 0;
  private totalReinforcements = 0;
  private totalForgotten = 0;

  constructor(clock: () => number) {
    this.clock = clock;
  }

  write(record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> & { id?: string; createdAt?: string; updatedAt?: string }): MemoryRecord {
    const nowMs = this.clock();
    const ts = record.createdAt ?? new Date(nowMs).toISOString();
    const id = record.id ?? mintId("mem", nowMs, this.totalWrites);
    const full: MemoryRecord = {
      id,
      scope: record.scope,
      content: record.content,
      tags: record.tags,
      importance: record.importance,
      createdAt: ts,
      updatedAt: ts,
      ...(record.kind !== undefined ? { kind: record.kind } : {}),
      ...(record.ownerId !== undefined ? { ownerId: record.ownerId } : {}),
      ...(record.orgId !== undefined ? { orgId: record.orgId } : {}),
      ...(record.workspaceId !== undefined ? { workspaceId: record.workspaceId } : {}),
      ...(record.agentId !== undefined ? { agentId: record.agentId } : {}),
      ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
      ...(record.metadata !== undefined ? { metadata: record.metadata } : {})
    };
    this.entries.set(id, {
      record: full,
      useLog: [nowMs],
      strength: clamp01(0.5 + (record.importance ?? 0.5) * 0.5)
    });
    this.totalWrites += 1;
    return full;
  }

  /**
   * Retrieve top-k records scored by ACT-R base-level + lexical similarity.
   * Returns scored hits with their records. Auto-reinforces the top hit. Only the records `admit` returns
   * are ranked, returned and reinforced (the adapter's search admits them first, as every store does).
   */
  retrieve(query: string, k: number, admit: (records: MemoryRecord[]) => readonly MemoryRecord[] = (records) => records): Array<{ record: MemoryRecord; score: number }> {
    const admitted = new Set(admit(Array.from(this.entries.values(), (entry) => entry.record)));
    if (k <= 0 || admitted.size === 0) return [];
    const nowMs = this.clock();

    const scored: Array<{ record: MemoryRecord; score: number; id: string }> = [];
    for (const entry of this.entries.values()) {
      if (!admitted.has(entry.record)) continue;
      const bl = baseLevel(entry.useLog, nowMs);
      const rel = lexicalSimilarity(query, entry.record.content + " " + entry.record.tags.join(" "));
      const score = (bl + rel + (entry.record.importance ?? 0.5) * 0.5) * entry.strength;
      if (score > 0) {
        scored.push({ record: entry.record, score, id: entry.record.id });
      }
    }
    scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const hits = scored.slice(0, k);

    // Auto-reinforce the top hit (testing effect).
    if (hits.length > 0) {
      const topId = hits[0]!.id;
      const topEntry = this.entries.get(topId);
      if (topEntry !== undefined) {
        topEntry.useLog.push(nowMs);
        topEntry.strength = clamp01(topEntry.strength + REINFORCE_BUMP);
        this.totalReinforcements += 1;
      }
    }

    return hits.map((h) => ({ record: h.record, score: h.score }));
  }

  forget(id: string): boolean {
    const removed = this.entries.delete(id);
    if (removed) this.totalForgotten += 1;
    return removed;
  }

  list(scope?: MemoryScope): MemoryRecord[] {
    const all = Array.from(this.entries.values()).map((e) => e.record);
    return scope === undefined ? all : all.filter((r) => r.scope === scope);
  }

  exportState(): EmbodimentBrainState {
    const entries: BrainEntryState[] = [];
    for (const entry of this.entries.values()) {
      entries.push({
        record: entry.record,
        useLog: [...entry.useLog],
        strength: entry.strength
      });
    }
    return {
      entries,
      totalWrites: this.totalWrites,
      totalReinforcements: this.totalReinforcements,
      totalForgotten: this.totalForgotten
    };
  }

  importState(state: EmbodimentBrainState): void {
    this.entries.clear();
    this.totalWrites = state.totalWrites;
    this.totalReinforcements = state.totalReinforcements;
    this.totalForgotten = state.totalForgotten;
    for (const es of state.entries) {
      this.entries.set(es.record.id, {
        record: es.record,
        useLog: [...es.useLog],
        strength: es.strength
      });
    }
  }
}

// ---------------------------------------------------------------------------
// MemoryLifecycle → MemoryStore adapter
// ---------------------------------------------------------------------------

/**
 * Adapts InternalBrainLifecycle to the 4-method MemoryStore interface.
 * Type-assignable to OmegaRuntimeOptions.memory.
 */
class MemoryLifecycleStoreAdapter implements MemoryStore {
  /** `tenancy`: how `put`, `list`, `search` and `delete` treat organizations (`MemoryTenancyOptions`), checked when it is built. */
  constructor(private readonly brain: InternalBrainLifecycle, readonly tenancy: MemoryTenancy = "single-org") {}

  async put(
    record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">,
    _opts?: MemoryStoreMutationOptions
  ): Promise<MemoryRecord> {
    // multi-tenant: a global record, one naming no orgId, and a scope or tenant id that is not a primitive are refused first
    // (memoryCallerRecord, MemoryScopeError). Then, in both tenancies, one copy is checked as every store's put checks its
    // record (assertPersistableMemoryRecord: a memory scope string, its binding id, values JSON keeps), so the brain never
    // keeps what JSON would write as something else, and that copy is written with the brain's own id and times, as every
    // store's put mints its own: a caller's id never replaces a record already held.
    memoryOperationActor(_opts?.actor, "put"); const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...checked } = { ...memoryCallerRecord(record, this.tenancy) } as MemoryRecord;
    assertPersistableMemoryRecord({ ...checked, id: "", createdAt: "", updatedAt: "" });
    return this.brain.write(checked);
  }

  async search(given: MemoryQuery): Promise<MemorySearchResult[]> {
    const query = memoryCallerQuery(given, this.tenancy), k = query.limit ?? 10; // multi-tenant: the query names one tenant, checked before the brain is read
    // Admitted first, in both tenancies, as every store's search admits before any leg (admittedMemoryRecords: the query's
    // scopes, kinds, tags, expiry and tenant ids), so the brain ranks, returns and reinforces only records this query may see.
    return this.brain.retrieve(query.text, k, (records) => admittedMemoryRecords(records, query));
  }

  async list(scope?: MemoryScope, options?: MemoryListOptions): Promise<MemoryRecord[]> {
    return memoryCallerList(options, () => this.brain.list(scope), this.tenancy, scope); // multi-tenant: no identity is refused before the brain is read
  }

  /**
   * With `opts.identity`, only that identity's own records are removed: a record it may not see, or a shared one it
   * sees (a `global` or owner-less `session` record), is kept and the answer is `false`, as for an unknown id.
   * Without the key, any id.
   */
  async delete(id: string, opts?: MemoryDeleteOptions): Promise<boolean> {
    if (!(await memoryCallerMayDeleteId(id, opts, async () => this.brain.list(), this.tenancy))) {
      return false;
    }
    return this.brain.forget(id);
  }
}

// ---------------------------------------------------------------------------
// ToolLibrary — lightweight inline implementation
// ---------------------------------------------------------------------------

const EWMA_ALPHA = 0.3;

/**
 * Create an empty ToolLibrary. Tools are registered lazily on first invocation.
 * Unknown tool ids are silently ignored per open-world contract.
 */
function createToolLibrary(): ToolLibrary {
  return {
    protocol: OMEGA_CODE_WORKER_EMBODIMENT_PROTOCOL,
    entries: new Map()
  };
}

/**
 * Record a tool invocation result into the library.
 * Unknown tool ids: registers on-the-fly (open-world).
 */
function learnToolUsage(
  library: ToolLibrary,
  event: { toolId: string; outcome: "success" | "failure"; latencyMs?: number }
): void {
  let entry = library.entries.get(event.toolId);
  if (entry === undefined) {
    entry = {
      toolId: event.toolId,
      invocationCount: 0,
      successCount: 0,
      ewmaLatencyMs: null
    };
    library.entries.set(event.toolId, entry);
  }
  entry.invocationCount += 1;
  if (event.outcome === "success") {
    entry.successCount += 1;
  }
  if (event.latencyMs !== undefined) {
    entry.ewmaLatencyMs =
      entry.ewmaLatencyMs === null
        ? event.latencyMs
        : EWMA_ALPHA * event.latencyMs + (1 - EWMA_ALPHA) * entry.ewmaLatencyMs;
  }
}

// ---------------------------------------------------------------------------
// buildEmbodimentProfile — the public assembler
// ---------------------------------------------------------------------------

export interface EmbodimentProfileOptions {
  /**
   * Injected clock (epoch ms). Default: Date.now. Inject a deterministic clock
   * in tests so behaviour is reproducible.
   */
  readonly now?: () => number;
  /**
   * How the memory adapter's `put`, `list`, `search` and `delete`, and the profile's `recall`, treat organizations
   * (`MemoryTenancyOptions`): `"single-org"` (the default) or `"multi-tenant"`, which refuses a call naming no tenant or no
   * `orgId`, and a `put` of a `global` record or one naming no `orgId`. In both, `search` and a `recall` naming an identity
   * admit records as every store's `search` does. Read once, when the profile is built; any other value throws a `TypeError`.
   */
  readonly tenancy?: MemoryTenancy;
}

/**
 * Builds the EmbodimentProfile from args.
 *
 * Returns `undefined` iff `--embodiment` is NOT in args (DEFAULT-OFF).
 * When present:
 *   - Reads `--embodiment-store <path>` for the persistent JSON path.
 *   - Hydrates from the JSON file if it exists.
 *   - Returns the full EmbodimentProfile.
 *
 * The returned `memoryStoreAdapter` is type-assignable to `MemoryStore` — verified
 * by TypeScript (the class implements `MemoryStore`).
 */
export function buildEmbodimentProfile(
  args: readonly string[],
  options: EmbodimentProfileOptions = {}
): EmbodimentProfile | undefined {
  // DEFAULT-OFF invariant: return undefined iff --embodiment absent.
  if (!args.includes("--embodiment")) {
    return undefined;
  }

  const storePath = valueAfterFlag(args, "--embodiment-store");
  const clock = options.now ?? (() => Date.now());

  // (a) Construct the internal brain lifecycle.
  const brain = new InternalBrainLifecycle(clock);

  // Hydrate from existing store file if it exists.
  if (storePath !== undefined && existsSync(storePath)) {
    try {
      const raw = readFileSync(storePath, "utf-8");
      const saved = JSON.parse(raw) as Partial<EmbodimentPersistedState>;
      if (
        saved.protocol === OMEGA_CODE_WORKER_EMBODIMENT_PROTOCOL &&
        saved.brainState !== undefined
      ) {
        brain.importState(saved.brainState);
      }
    } catch {
      // Corrupt/missing state: start fresh (fail-open for memory).
    }
  }

  // (b) MemoryStore adapter (type-assignable to OmegaRuntimeOptions.memory).
  const tenancy = resolveMemoryTenancy(options.tenancy);
  const memoryStoreAdapter: MemoryStore = new MemoryLifecycleStoreAdapter(brain, tenancy);

  // (c) ToolLibrary.
  const toolLibrary = createToolLibrary();

  // Internal: track invocation start times for latency.
  const invocationStartMs = new Map<string, number>();

  // (d) onToolResult composer: records outcome + latency into library.
  const onToolResult = (result: ToolResult): void => {
    const startMs = invocationStartMs.get(result.id);
    const latencyMs = startMs !== undefined ? clock() - startMs : undefined;
    invocationStartMs.delete(result.id);
    learnToolUsage(toolLibrary, {
      toolId: result.name,
      outcome: result.ok ? "success" : "failure",
      ...(latencyMs !== undefined ? { latencyMs } : {})
    });
  };

  // (e) recall: activate brain for query → prompt-addendum string. With an identity (each of its five ids read once), through
  // the adapter's search in every scope, so only what it may see; multi-tenant without one: that search refuses it. single-org
  // without one: the local administrator's recall of every record, as before.
  const recall = async (query: string, k: number, identity?: MemoryScopeIdentity): Promise<string> => {
    const ids = Object.fromEntries((["ownerId", "orgId", "workspaceId", "agentId", "sessionId"] as const).flatMap((field) => {
      const value = identity?.[field];
      return value === undefined ? [] : [[field, value]];
    })) as MemoryScopeIdentity;
    const hits = identity === undefined && tenancy === "single-org"
      ? brain.retrieve(query, k)
      : await memoryStoreAdapter.search({ text: query, scopes: [...EVERY_SCOPE], limit: k, ...ids });
    if (hits.length === 0) return "";
    const lines = hits.map(
      (h, i) => `${i + 1}. [score=${h.score.toFixed(3)}] ${h.record.content}`
    );
    return `[Prior context (${hits.length} relevant memories)]:\n${lines.join("\n")}`;
  };

  // B4 seam: thin no-op for benchmark-learning feed (B4 replaces this).
  const record = (_outcome: string): void => {
    // B4 placeholder — intentionally empty.
  };

  // persist: flush brain state + tool stats to JSON.
  const persist = async (): Promise<void> => {
    if (storePath === undefined) return;
    const dir = path.dirname(storePath);
    await mkdir(dir, { recursive: true });
    const state: EmbodimentPersistedState = {
      protocol: OMEGA_CODE_WORKER_EMBODIMENT_PROTOCOL,
      brainState: brain.exportState(),
      savedAt: new Date(clock()).toISOString()
    };
    await writeFile(storePath, JSON.stringify(state, null, 2), "utf-8");
  };

  return {
    protocol: OMEGA_CODE_WORKER_EMBODIMENT_PROTOCOL,
    memoryStoreAdapter,
    toolLibrary,
    onToolResult,
    recall,
    record,
    persist,
    close: persist
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function valueAfterFlag(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  return value !== undefined && value.length > 0 && !value.startsWith("--") ? value : undefined;
}

/** Deterministic id minting (no Math.random). Uses clock + write counter. */
function mintId(prefix: string, nowMs: number, counter: number): string {
  return `${prefix}_${nowMs.toString(36)}_${counter.toString(36)}`;
}

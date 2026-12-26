/**
 * Drop-In Cognee ECL Compat Layer (`@omega/memory/compat/cognee`).
 *
 * Exposes Cognee's signature Extract-Cognify-Load + Memify API backed by Omega's FREE,
 * deterministic, governed graph & living memory engine (zero enterprise graph paywall!):
 *   - `add(data, options?)` -> secret-screened ingestion into tenant-scoped dataset
 *   - `cognify(options?)` -> composes Omega's REAL `extractMemoryGraph()` +
 *     `createMemoryEntityResolver()` + `createMemoryGraphIndex()` + `reconcileMemory()`
 *   - `memify(options?)` -> runs `runLivingReconciliation()` (Dreaming + Playbook
 *     Distillation + Wilson Outcome Feedback enrichment)
 *   - `search({ queryText, queryType: "GRAPH_COMPLETION" | "CHUNKS" | "SUMMARIES" | "PROCEDURAL" })`
 *   - `prune(options?)` -> erase the dataset's records and their text in the change history + graph reset
 */

import { DEFAULT_RECALL_RETRIEVAL } from "../default-recall-retrieval.js";
import { createMemoryGraphIndex, type MemoryGraphIndex } from "../graph/graph.js";
import { createMemoryEntityResolver } from "../graph/resolve.js";
import { memoryRecordGraphSources } from "../graph/sources.js";
import {
  redactLivingText,
  resolveLivingTenant,
  type LivingTenantBinding
} from "../living/action-ledger.js";
import {
  renderLivingMemoryBrief,
  runLivingReconciliation,
  type LivingReconciliationReport
} from "../living/living-brief.js";
import { rankPlaybooksByUtility } from "../living/outcome-feedback.js";
import { reconcileMemory, type ReconciliationResult } from "../memory-reconciliation.js";
import { supersededMemoryIds } from "../memory-supersession.js";
import { CRYPTOGRAPHIC_ERASURE, eraseOwnedMemories, unfinishedErasures, type MemoryErasureUnfinished } from "../memory-owned-erasure.js";
import { createTenantScopedMemoryStore } from "../memory-tenant-scoped-store.js";
import type { MemoryStore } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";

/** Protocol identifier stamped on Cognee compat outputs. */
export const OMEGA_COGNEE_COMPAT_PROTOCOL = "omega-compat-cognee/v1" as const;

/** Cognee search query types supported natively in Omega Memory. */
export type CogneeQueryType = "GRAPH_COMPLETION" | "CHUNKS" | "SUMMARIES" | "PROCEDURAL";

/** Constructor options for `CogneeCompat`. */
export interface CogneeCompatOptions {
  /** Default strict tenant binding when calls omit `tenant`. */
  readonly defaultTenant: LivingTenantBinding;
  readonly now?: () => string;
}

/** Options for `CogneeCompat.add()`. */
export interface CogneeAddOptions {
  readonly datasetName?: string;
  readonly tenant?: LivingTenantBinding;
  readonly tags?: readonly string[];
}

/** Result from `CogneeCompat.add()`. */
export interface CogneeAddResult {
  readonly protocol: typeof OMEGA_COGNEE_COMPAT_PROTOCOL;
  readonly datasetName: string;
  readonly recordIds: readonly string[];
  readonly addedCount: number;
  readonly redactedFindingCount: number;
}

/** Result from `CogneeCompat.cognify()`. */
export interface CogneeCognifyResult {
  readonly protocol: typeof OMEGA_COGNEE_COMPAT_PROTOCOL;
  readonly datasetName: string;
  readonly indexedRecords: number;
  readonly entityCount: number;
  readonly relationCount: number;
  readonly resolvedLexemeCount: number;
  readonly abstractionProposals: number;
  readonly contradictionProposals: number;
  readonly reconciliation: ReconciliationResult;
}

/** Options for `CogneeCompat.search()`. */
export interface CogneeSearchOptions {
  readonly queryText: string;
  readonly queryType: CogneeQueryType;
  readonly datasetName?: string;
  readonly limit?: number;
  readonly tenant?: LivingTenantBinding;
}

/** Single result item returned by `CogneeCompat.search()`. */
export interface CogneeSearchResultItem {
  readonly id: string;
  readonly text: string;
  readonly score: number;
  readonly queryType: CogneeQueryType;
  readonly datasetName: string;
  readonly entities?: readonly string[];
  readonly metadata?: Record<string, unknown>;
}

/** Result from `CogneeCompat.prune()`. */
export interface CogneePruneResult {
  readonly protocol: typeof OMEGA_COGNEE_COMPAT_PROTOCOL;
  readonly datasetName: string;
  /** How many records were erased, each with its text in the change history. */
  readonly erasedCount: number;
  /** Always `false`: an erase removes the text and destroys no key. Read `erasedCount`, `verified` and `unfinished`. */
  readonly cryptographicErasure: boolean;
  /** Every record is erased, and no remote copy and no other record of the tenant is known to hold a text. */
  readonly verified?: boolean;
  /** The records whose erase was not confirmed, one by one. Absent when there are none. */
  readonly unfinished?: readonly MemoryErasureUnfinished[];
}

function normalizeDatasetName(name?: string): string {
  const cleaned = (name ?? "main_dataset").trim();
  if (cleaned.length === 0 || cleaned.length > 120) {
    throw new TypeError("Cognee datasetName must be 1-120 characters.");
  }
  return cleaned;
}

function datasetTag(datasetName: string): string {
  return `cognee:dataset:${datasetName}`;
}

/**
 * Drop-in Cognee ECL + Memify facade powered by governed `@omega/memory`.
 */
export class CogneeCompat {
  private readonly store: MemoryStore;
  private readonly defaultTenant: LivingTenantBinding;
  private readonly now: () => string;
  private readonly graphsByDataset = new Map<string, MemoryGraphIndex>();

  constructor(store: MemoryStore, options: CogneeCompatOptions) {
    // Validate default tenant fail-closed immediately
    resolveLivingTenant(options.defaultTenant);
    this.store = store;
    this.defaultTenant = options.defaultTenant;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  private resolveContext(options?: { readonly datasetName?: string; readonly tenant?: LivingTenantBinding }) {
    const datasetName = normalizeDatasetName(options?.datasetName);
    const tenant = options?.tenant ?? this.defaultTenant;
    const resolved = resolveLivingTenant(tenant);
    const scoped = createTenantScopedMemoryStore(this.store, resolved.identity);
    const graphKey = `${resolved.scope}:${resolved.identity.orgId ?? ""}:${resolved.identity.workspaceId ?? ""}:${resolved.identity.ownerId ?? ""}:${datasetName}`;
    return { datasetName, tenant, resolved, scoped, graphKey };
  }

  private async listDatasetRecords(scoped: MemoryStore, datasetName: string): Promise<MemoryRecord[]> {
    const tag = datasetTag(datasetName);
    const all = await scoped.list();
    return all.filter((r) => r.tags.includes(tag));
  }

  /** Step 1 (Extract/Load): Ingest raw documents/chunks with mandatory secret redaction. */
  async add(data: string | readonly string[], options?: CogneeAddOptions): Promise<CogneeAddResult> {
    const ctx = this.resolveContext(options);
    const items = typeof data === "string" ? [data] : [...data];
    if (items.length === 0) {
      throw new TypeError("Cognee add() requires at least one non-empty text item.");
    }

    const nowIso = this.now();
    const recordIds: string[] = [];
    let redactedFindingCount = 0;

    for (const raw of items) {
      if (typeof raw !== "string" || raw.trim().length === 0) {
        throw new TypeError("Cognee add() items must be non-empty strings.");
      }
      const clean = redactLivingText(raw.trim());
      redactedFindingCount += clean.findingsCount;
      const saved = await ctx.scoped.put({
        kind: "episodic",
        ...ctx.resolved.recordFields,
        content: clean.text,
        tags: Array.from(new Set([datasetTag(ctx.datasetName), "cognee:chunk", ...(options?.tags ?? [])])),
        importance: 0.7,
        metadata: {
          cogneeDataset: ctx.datasetName,
          source: {
            timestamp: nowIso,
            protocol: OMEGA_COGNEE_COMPAT_PROTOCOL
          }
        }
      });
      recordIds.push(saved.id);
    }

    return {
      protocol: OMEGA_COGNEE_COMPAT_PROTOCOL,
      datasetName: ctx.datasetName,
      recordIds,
      addedCount: recordIds.length,
      redactedFindingCount
    };
  }

  /**
   * Step 2 (Cognify): Build deterministic knowledge graph + entity resolution + semantic
   * reconciliation using Omega's REAL `createMemoryGraphIndex()`, `createMemoryEntityResolver()`,
   * and `reconcileMemory()` — completely free & local (zero paywall!).
   */
  async cognify(options?: { readonly datasetName?: string; readonly tenant?: LivingTenantBinding }): Promise<CogneeCognifyResult> {
    const ctx = this.resolveContext(options);
    const records = await this.listDatasetRecords(ctx.scoped, ctx.datasetName);
    const hidden = supersededMemoryIds(records);
    const active = records.filter((r) => !hidden.has(r.id));

    // Real Omega deterministic graph index + bidirectional entity resolver
    const graph = createMemoryGraphIndex();
    const resolver = createMemoryEntityResolver();
    const sources = memoryRecordGraphSources(active);
    await graph.ingest(sources);
    for (const src of sources) {
      resolver.indexSource(src.id, src.text);
    }
    const summary = graph.summary();
    this.graphsByDataset.set(ctx.graphKey, graph);

    // Real Omega semantic reconciliation proposals
    const reconciliation = reconcileMemory(active, { now: this.now() });

    // Materialize proposed semantic abstractions into the dataset (idempotent by tag/content)
    const existingContents = new Set(active.map((r) => r.content));
    for (const abs of reconciliation.abstractionProposals) {
      if (existingContents.has(abs.semanticSummary.content)) continue;
      await ctx.scoped.put({
        kind: "semantic",
        ...ctx.resolved.recordFields,
        content: abs.semanticSummary.content,
        tags: Array.from(
          new Set([datasetTag(ctx.datasetName), "cognee:summary", ...abs.semanticSummary.tags])
        ),
        importance: abs.semanticSummary.importance,
        metadata: {
          cogneeDataset: ctx.datasetName,
          cogneeCognified: true,
          sourceIds: [...abs.sourceIds],
          source: { timestamp: this.now(), protocol: OMEGA_COGNEE_COMPAT_PROTOCOL }
        }
      });
      existingContents.add(abs.semanticSummary.content);
    }

    return {
      protocol: OMEGA_COGNEE_COMPAT_PROTOCOL,
      datasetName: ctx.datasetName,
      indexedRecords: active.length,
      entityCount: summary.entityCount,
      relationCount: summary.relationCount,
      resolvedLexemeCount: resolver.stats().sources,
      abstractionProposals: reconciliation.abstractionProposals.length,
      contradictionProposals: reconciliation.contradictionResolutionProposals.length,
      reconciliation
    };
  }

  /**
   * Step 3 (Memify): Enrich memory with Omega's `runLivingReconciliation()` (Dreaming +
   * Procedural Playbook Distillation + Wilson Outcome Feedback + Living Brief).
   */
  async memify(options?: {
    readonly datasetName?: string;
    readonly tenant?: LivingTenantBinding;
    readonly dryRun?: boolean;
  }): Promise<LivingReconciliationReport> {
    const ctx = this.resolveContext(options);
    return runLivingReconciliation(this.store, ctx.tenant, {
      ...(options?.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
      now: this.now
    });
  }

  /**
   * Search using Cognee's `queryType`:
   *   - `GRAPH_COMPLETION`: seed-and-expand over Omega's deterministic knowledge graph
   *   - `CHUNKS`: raw hybrid search over ingested dataset records
   *   - `SUMMARIES`: cognified semantic summaries + Living Wake-Up Brief
   *   - `PROCEDURAL`: Wilson-utility-ranked distilled procedural playbooks
   */
  async search(options: CogneeSearchOptions): Promise<CogneeSearchResultItem[]> {
    if (typeof options.queryText !== "string" || options.queryText.trim().length === 0) {
      throw new TypeError("Cognee search() requires a non-empty queryText.");
    }
    const ctx = this.resolveContext(options);
    const limit = Math.max(1, options.limit ?? 10);
    const queryText = options.queryText.trim();

    if (options.queryType === "PROCEDURAL") {
      const allVisible = await ctx.scoped.list();
      const ranked = rankPlaybooksByUtility(allVisible, { query: queryText, limit });
      return ranked.map((item) => ({
        id: item.record.id,
        text: item.record.content,
        score: item.combinedScore,
        queryType: "PROCEDURAL",
        datasetName: ctx.datasetName,
        metadata: {
          playbookSlug: item.playbook.slug,
          status: item.metrics.status,
          utilityScore: item.metrics.utilityScore
        }
      }));
    }

    if (options.queryType === "SUMMARIES") {
      const hits = await ctx.scoped.search({
        text: queryText,
        scopes: [ctx.resolved.scope],
        kinds: ["semantic"],
        tags: [datasetTag(ctx.datasetName)],
        retrieval: { ...DEFAULT_RECALL_RETRIEVAL },
        limit
      });
      if (hits.length > 0) {
        return hits.map((h) => ({
          id: h.record.id,
          text: h.record.content,
          score: Math.round(h.score * 10_000) / 10_000,
          queryType: "SUMMARIES",
          datasetName: ctx.datasetName
        }));
      }
      const brief = await renderLivingMemoryBrief(this.store, ctx.tenant, {
        query: queryText,
        now: this.now
      });
      return [
        {
          id: `brief:${ctx.datasetName}`,
          text: brief.markdown,
          score: 1.0,
          queryType: "SUMMARIES",
          datasetName: ctx.datasetName
        }
      ];
    }

    if (options.queryType === "GRAPH_COMPLETION") {
      let graph = this.graphsByDataset.get(ctx.graphKey);
      if (graph === undefined) {
        await this.cognify({ datasetName: ctx.datasetName, tenant: ctx.tenant });
        graph = this.graphsByDataset.get(ctx.graphKey);
      }
      const datasetRecords = await this.listDatasetRecords(ctx.scoped, ctx.datasetName);
      const byId = new Map(datasetRecords.map((r) => [r.id, r] as const));
      const visibleIds = new Set(datasetRecords.map((r) => r.id));

      if (graph !== undefined) {
        const expansion = await graph.expand(queryText, {
          depth: 2,
          visibility: { isVisible: (id: string) => visibleIds.has(id) }
        });
        const entityNames = expansion.entities.map((e) => e.name);
        if (expansion.events.length > 0) {
          return expansion.events.slice(0, limit).flatMap((ev) => {
            const rec = byId.get(ev.eventId);
            if (rec === undefined) return [];
            return [
              {
                id: rec.id,
                text: rec.content,
                score: Math.round(ev.score * 10_000) / 10_000,
                queryType: "GRAPH_COMPLETION" as const,
                datasetName: ctx.datasetName,
                entities: entityNames
              }
            ];
          });
        }
      }
      // Graceful fallback to hybrid chunk recall when query mentions no graph entity directly
    }

    // CHUNKS (or fallback for GRAPH_COMPLETION with no seed entity match)
    const hits = await ctx.scoped.search({
      text: queryText,
      scopes: [ctx.resolved.scope],
      tags: [datasetTag(ctx.datasetName)],
      retrieval: { ...DEFAULT_RECALL_RETRIEVAL },
      limit
    });
    return hits.map((h) => ({
      id: h.record.id,
      text: h.record.content,
      score: Math.round(h.score * 10_000) / 10_000,
      queryType: options.queryType,
      datasetName: ctx.datasetName
    }));
  }

  /** Erase all dataset records with their text in the change history, and clear derived graph state. */
  async prune(options?: { readonly datasetName?: string; readonly tenant?: LivingTenantBinding }): Promise<CogneePruneResult> {
    const ctx = this.resolveContext(options);
    const tag = datasetTag(ctx.datasetName);
    const erasures = await eraseOwnedMemories(this.store, ctx.resolved.identity, (record) => record.tags.includes(tag));
    this.graphsByDataset.delete(ctx.graphKey);
    const unfinished = unfinishedErasures(erasures);
    return {
      protocol: OMEGA_COGNEE_COMPAT_PROTOCOL,
      datasetName: ctx.datasetName,
      erasedCount: erasures.length - unfinished.length,
      cryptographicErasure: CRYPTOGRAPHIC_ERASURE,
      verified: erasures.every((entry) => entry.verified),
      ...(unfinished.length > 0 ? { unfinished } : {})
    };
  }
}

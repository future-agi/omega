/**
 * Drop-In GBrain (`garrytan/gbrain`) Migration & Compat Layer (`@omega/memory/compat/gbrain`).
 *
 * Provides a 1-command migration & GBrain-compatible API backed by governed `@omega/memory`:
 *   - `init(options?)`: configures tenant-scoped brain workspace & optional RESOLVER rules
 *   - `sync(inputDir)`: parses real `garrytan/gbrain` Markdown directories (YAML frontmatter
 *     `type`/`tags`/`aliases`, `## Compiled Truth`, `## Timeline`, `[[wikilinks]]`,
 *     `skills/*.md`, and `RESOLVER.md`) and ingests them with strict 5-ID tenancy & secret screening
 *   - `query(q, options?)`: hybrid BM25 + vector/store + graph Reciprocal Rank Fusion (RRF)
 *     returning ranked compiled pages, active Compiled Truths, wikilink neighbors, and timeline hits
 *   - `doctor(options?)`: deterministic health audit + optional safe auto-remediation
 *   - `exportMarkdown(outputDir)`: bidirectional Git-friendly Markdown+YAML export (zero lock-in!)
 */

import { DEFAULT_RECALL_RETRIEVAL } from "../default-recall-retrieval.js";
import { createMemoryGraphIndex } from "../graph/graph.js";
import { memoryRecordGraphSources } from "../graph/sources.js";
import {
  resolveLivingTenant,
  type LivingTenantBinding
} from "../living/action-ledger.js";
import {
  compileEntityPages,
  exportCompiledPagesToMarkdown,
  importGBrainMarkdownDirectory,
  runMemoryDoctor,
  type CompiledEntityPage,
  type ExportCompiledPagesResult,
  type ImportGBrainResult,
  type MemoryDoctorReport,
  type ParsedResolverRule
} from "../living/compiled-pages.js";
import { createTenantScopedMemoryStore } from "../memory-tenant-scoped-store.js";
import type { MemoryStore } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";

/** Protocol identifier stamped on GBrain compat outputs. */
export const OMEGA_GBRAIN_COMPAT_PROTOCOL = "omega-compat-gbrain/v1" as const;

/** Constructor options for `GBrainCompat`. */
export interface GBrainCompatOptions {
  readonly tenant: LivingTenantBinding;
  readonly brainName?: string;
  readonly now?: () => string;
}

/** Result from `GBrainCompat.init()`. */
export interface GBrainInitResult {
  readonly protocol: typeof OMEGA_GBRAIN_COMPAT_PROTOCOL;
  readonly brainName: string;
  readonly tenantScope: string;
  readonly initializedAt: string;
  readonly resolverRuleCount: number;
}

/** Options for `GBrainCompat.query()`. */
export interface GBrainQueryOptions {
  readonly limit?: number;
  readonly rrfK?: number;
}

/** Single fused result returned by `GBrainCompat.query()` (hybrid BM25 + vector + graph RRF). */
export interface GBrainQueryHit {
  readonly slug: string;
  readonly title: string;
  readonly entityType: string;
  readonly rrfScore: number;
  readonly legsMatched: readonly ("bm25" | "store" | "graph" | "resolver")[];
  readonly compiledTruth: readonly string[];
  readonly wikilinks: readonly string[];
  readonly backlinks: readonly string[];
  readonly latestTimelineEntry?: string;
}

/** Response returned by `GBrainCompat.query()`. */
export interface GBrainQueryResponse {
  readonly protocol: typeof OMEGA_GBRAIN_COMPAT_PROTOCOL;
  readonly query: string;
  readonly hits: readonly GBrainQueryHit[];
  readonly matchedResolverRules: readonly ParsedResolverRule[];
}

function tokenizeBm25(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_./-]+/gu, " ")
    .split(/\s+/u)
    .filter((t) => t.length >= 2);
}

/** Lightweight deterministic BM25 scorer over compiled entity pages. */
function scorePagesBm25(
  pages: readonly CompiledEntityPage[],
  query: string
): Map<string, number> {
  const qTerms = tokenizeBm25(query);
  const scores = new Map<string, number>();
  if (qTerms.length === 0 || pages.length === 0) return scores;

  const docs = pages.map((page) => {
    const text = [
      page.slug,
      page.title,
      page.aliases.join(" "),
      page.tags.join(" "),
      page.compiledTruth.join(" "),
      page.timeline.map((t) => t.summary).join(" ")
    ].join(" ");
    const tokens = tokenizeBm25(text);
    const tf = new Map<string, number>();
    for (const tok of tokens) tf.set(tok, (tf.get(tok) ?? 0) + 1);
    return { slug: page.slug, len: tokens.length, tf };
  });

  const avgLen = docs.reduce((acc, d) => acc + d.len, 0) / Math.max(1, docs.length);
  const df = new Map<string, number>();
  for (const term of new Set(qTerms)) {
    let count = 0;
    for (const d of docs) if (d.tf.has(term)) count += 1;
    df.set(term, count);
  }

  const k1 = 1.2;
  const b = 0.75;
  const N = docs.length;

  for (const doc of docs) {
    let score = 0;
    for (const term of qTerms) {
      const freq = doc.tf.get(term) ?? 0;
      if (freq === 0) continue;
      const docFreq = df.get(term) ?? 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      score += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + (b * doc.len) / Math.max(1, avgLen))));
    }
    if (score > 0) scores.set(doc.slug, score);
  }
  return scores;
}

/**
 * Drop-in GBrain (`garrytan/gbrain`) migration & runtime facade backed by `@omega/memory`.
 */
export class GBrainCompat {
  private readonly store: MemoryStore;
  private readonly tenant: LivingTenantBinding;
  private readonly brainName: string;
  private readonly now: () => string;
  private resolverRules: ParsedResolverRule[] = [];

  constructor(store: MemoryStore, options: GBrainCompatOptions) {
    resolveLivingTenant(options.tenant);
    this.store = store;
    this.tenant = options.tenant;
    this.brainName = (options.brainName ?? "omega-brain").trim() || "omega-brain";
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** Initialize the tenant-scoped GBrain workspace & optional RESOLVER rules. */
  async init(options?: { readonly resolverRules?: readonly ParsedResolverRule[] }): Promise<GBrainInitResult> {
    const resolved = resolveLivingTenant(this.tenant);
    const initializedAt = this.now();
    if (options?.resolverRules !== undefined) {
      this.resolverRules = [...options.resolverRules];
    }
    return {
      protocol: OMEGA_GBRAIN_COMPAT_PROTOCOL,
      brainName: this.brainName,
      tenantScope: resolved.scope,
      initializedAt,
      resolverRuleCount: this.resolverRules.length
    };
  }

  /** Sync/import a `garrytan/gbrain` Markdown directory into governed Omega Memory. */
  async sync(inputDir: string): Promise<ImportGBrainResult> {
    const result = await importGBrainMarkdownDirectory(this.store, this.tenant, inputDir, {
      now: this.now
    });
    if (result.resolverRules.length > 0) {
      const existingKeys = new Set(this.resolverRules.map((r) => `${r.pattern}=>${r.target}`));
      for (const rule of result.resolverRules) {
        const key = `${rule.pattern}=>${rule.target}`;
        if (!existingKeys.has(key)) {
          this.resolverRules.push(rule);
          existingKeys.add(key);
        }
      }
    }
    return result;
  }

  /**
   * Hybrid BM25 + Store (vector/lexical) + Graph Reciprocal Rank Fusion (RRF) query
   * returning ranked compiled pages strictly scoped to the tenant!
   */
  async query(q: string, options?: GBrainQueryOptions): Promise<GBrainQueryResponse> {
    if (typeof q !== "string" || q.trim().length === 0) {
      throw new TypeError("GBrain query() requires a non-empty query string.");
    }
    const query = q.trim();
    const limit = Math.max(1, options?.limit ?? 10);
    const rrfK = options?.rrfK ?? 60;

    const resolved = resolveLivingTenant(this.tenant);
    const scoped = createTenantScopedMemoryStore(this.store, resolved.identity);
    const pages = await compileEntityPages(this.store, this.tenant, { now: this.now });
    const pageBySlug = new Map(pages.map((p) => [p.slug, p] as const));

    // Map recordId -> page slugs that cite it
    const recordToSlugs = new Map<string, string[]>();
    for (const p of pages) {
      for (const recId of p.sourceRecordIds) {
        const list = recordToSlugs.get(recId) ?? [];
        list.push(p.slug);
        recordToSlugs.set(recId, list);
      }
    }

    const rrfScores = new Map<string, number>();
    const legsBySlug = new Map<string, Set<"bm25" | "store" | "graph" | "resolver">>();
    const addRrf = (slug: string, rank: number, leg: "bm25" | "store" | "graph" | "resolver", weight = 1): void => {
      if (!pageBySlug.has(slug)) return;
      rrfScores.set(slug, (rrfScores.get(slug) ?? 0) + weight / (rrfK + rank));
      const legs = legsBySlug.get(slug) ?? new Set();
      legs.add(leg);
      legsBySlug.set(slug, legs);
    };

    // Leg 1: Deterministic BM25 over compiled pages
    const bm25Scores = scorePagesBm25(pages, query);
    const bm25Ranked = [...bm25Scores.entries()].sort((a, b) => b[1] - a[1]);
    bm25Ranked.forEach(([slug], idx) => addRrf(slug, idx + 1, "bm25"));

    // Leg 2: Omega Memory store hybrid (vector + lexical) search
    const storeHits = await scoped.search({
      text: query,
      scopes: [resolved.scope],
      retrieval: { ...DEFAULT_RECALL_RETRIEVAL },
      limit: Math.max(limit * 2, 16)
    });
    const seenStoreSlugs = new Set<string>();
    let storeRank = 0;
    for (const hit of storeHits) {
      const slugs = recordToSlugs.get(hit.record.id) ?? [];
      for (const slug of slugs) {
        if (seenStoreSlugs.has(slug)) continue;
        seenStoreSlugs.add(slug);
        storeRank += 1;
        addRrf(slug, storeRank, "store");
      }
    }

    // Leg 3: Deterministic Omega Knowledge Graph expansion (1-hop & 2-hop wikilink/entity neighbors)
    const allRecords: MemoryRecord[] = await scoped.list();
    const graph = createMemoryGraphIndex();
    await graph.ingest(memoryRecordGraphSources(allRecords));
    const visibleIds = new Set(allRecords.map((r) => r.id));
    const expansion = await graph.expand(query, {
      depth: 2,
      visibility: { isVisible: (id: string) => visibleIds.has(id) }
    });
    const seenGraphSlugs = new Set<string>();
    let graphRank = 0;
    for (const ev of expansion.events) {
      const slugs = recordToSlugs.get(ev.eventId) ?? [];
      for (const slug of slugs) {
        if (seenGraphSlugs.has(slug)) continue;
        seenGraphSlugs.add(slug);
        graphRank += 1;
        addRrf(slug, graphRank, "graph");
      }
    }

    // Leg 4: Matched RESOLVER.md routing rules (loaded from memory or init)
    const allResolverRules = [...this.resolverRules];
    for (const rec of allRecords) {
      const ingest = rec.metadata?.["ingest"];
      const storedRules =
        ingest !== null && typeof ingest === "object" && !Array.isArray(ingest)
          ? (ingest as Record<string, unknown>)["gbrainResolverRules"]
          : undefined;
      if (Array.isArray(storedRules)) {
        for (const item of storedRules) {
          if (item !== null && typeof item === "object" && !Array.isArray(item)) {
            const r = item as Record<string, unknown>;
            if (typeof r["pattern"] === "string" && typeof r["target"] === "string") {
              allResolverRules.push({ pattern: r["pattern"], target: r["target"] });
            }
          }
        }
      }
    }
    const queryLower = query.toLowerCase();
    const matchedResolverRules: ParsedResolverRule[] = [];
    const seenRules = new Set<string>();
    for (const rule of allResolverRules) {
      const key = `${rule.pattern}=>${rule.target}`;
      if (seenRules.has(key)) continue;
      if (queryLower.includes(rule.pattern.toLowerCase())) {
        seenRules.add(key);
        matchedResolverRules.push(rule);
        const targetSlug = rule.target.replace(/^\[\[|\]\]$/gu, "").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "");
        if (pageBySlug.has(targetSlug)) {
          addRrf(targetSlug, 1, "resolver", 1.5);
        }
      }
    }

    const fused = [...rrfScores.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, limit);

    const hits: GBrainQueryHit[] = fused.map(([slug, score]) => {
      const page = pageBySlug.get(slug)!;
      const latest = page.timeline[page.timeline.length - 1];
      return {
        slug: page.slug,
        title: page.title,
        entityType: page.entityType,
        rrfScore: Math.round(score * 100_000) / 100_000,
        legsMatched: [...(legsBySlug.get(slug) ?? [])],
        compiledTruth: page.compiledTruth,
        wikilinks: page.outboundLinks.map((l) => l.targetSlug),
        backlinks: page.backlinks.map((l) => l.targetSlug),
        ...(latest !== undefined ? { latestTimelineEntry: `${latest.timestamp.slice(0, 19)}: ${latest.summary}` } : {})
      };
    });

    return {
      protocol: OMEGA_GBRAIN_COMPAT_PROTOCOL,
      query,
      hits,
      matchedResolverRules
    };
  }

  /** Run deterministic health & lint audit (`runMemoryDoctor`) with optional safe `autoFix`. */
  async doctor(options?: { readonly autoFix?: boolean }): Promise<MemoryDoctorReport> {
    return runMemoryDoctor(this.store, this.tenant, {
      ...(options?.autoFix !== undefined ? { autoFix: options.autoFix } : {}),
      now: this.now
    });
  }

  /** Export all compiled entity pages + `INDEX.md` + `OMEGA-MEMORY.md` to Git-friendly Markdown. */
  async exportMarkdown(outputDir: string, options?: { readonly briefMaxTokens?: number }): Promise<ExportCompiledPagesResult> {
    return exportCompiledPagesToMarkdown(this.store, this.tenant, outputDir, {
      ...(options?.briefMaxTokens !== undefined ? { briefMaxTokens: options.briefMaxTokens } : {}),
      now: this.now
    });
  }
}

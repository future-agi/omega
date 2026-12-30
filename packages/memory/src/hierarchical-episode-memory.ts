/**
 * Hierarchical episode memory and deterministic token-budgeted distiller.
 *
 * Compresses long multi-step agent trajectories/sessions into compact, deduplicated
 * `(entity, state, causalTrigger, stepRange, verifiedOutcome)` state nodes and reusable
 * operational learnings while retaining an indexed verbatim raw-step store. Retrieval
 * combines hybrid BM25 + dense cosine Reciprocal Rank Fusion (k=60) over distilled
 * summaries AND reserves a configurable share of the character budget for verbatim
 * matching raw step excerpts so exact identifiers, commands, and values are never lost.
 */

export interface EpisodeStepInput {
  readonly step: number;
  readonly entity: string;
  readonly action: string;
  readonly observation: string;
  readonly outcome?: "success" | "failure" | "partial" | "unknown";
  readonly stateDelta?: Readonly<Record<string, unknown>>;
}

export interface RawStepExcerpt {
  readonly episodeId: string;
  readonly step: number;
  readonly entity: string;
  readonly action: string;
  readonly observation: string;
}

export interface CompactStateNode {
  readonly id: string;
  readonly episodeId: string;
  readonly entity: string;
  readonly state: string;
  readonly causalTrigger: string;
  readonly stepRange: readonly [number, number];
  readonly verifiedOutcome: "success" | "failure" | "partial" | "unknown";
  readonly embedding?: readonly number[];
}

export interface OperationalLearning {
  readonly id: string;
  readonly episodeId: string;
  readonly summary: string;
  readonly tags: readonly string[];
  readonly embedding?: readonly number[];
}

export interface DistilledEpisodeResult {
  readonly episodeId: string;
  readonly stateNodes: readonly CompactStateNode[];
  readonly learnings: readonly OperationalLearning[];
  readonly originalStepCount: number;
  readonly compressionRatio: number;
}

export interface EpisodeDistillSummarizer {
  (steps: readonly EpisodeStepInput[]):
    | Promise<{
        readonly stateNodes?: readonly Omit<CompactStateNode, "id" | "episodeId">[];
        readonly learnings?: readonly Omit<OperationalLearning, "id" | "episodeId">[];
      }>
    | {
        readonly stateNodes?: readonly Omit<CompactStateNode, "id" | "episodeId">[];
        readonly learnings?: readonly Omit<OperationalLearning, "id" | "episodeId">[];
      };
}

export interface CompactContextQuery {
  readonly query: string;
  readonly queryEmbedding?: readonly number[];
  readonly maxChars?: number;
  readonly topK?: number;
  readonly episodeId?: string;
  /** Fraction of maxChars reserved for verbatim raw step excerpts (default 0.5). */
  readonly rawEvidenceBudgetRatio?: number;
}

export interface CompactContextResult {
  readonly context: string;
  readonly stateNodes: readonly CompactStateNode[];
  readonly learnings: readonly OperationalLearning[];
  readonly rawExcerpts: readonly RawStepExcerpt[];
  readonly charCount: number;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, " ")
    .split(" ")
    .filter((t) => t.length > 1);
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i += 1) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

function bm25Score(queryTokens: readonly string[], docTokens: readonly string[]): number {
  if (queryTokens.length === 0 || docTokens.length === 0) return 0;
  const tf = new Map<string, number>();
  for (const tok of docTokens) {
    tf.set(tok, (tf.get(tok) ?? 0) + 1);
  }
  let score = 0;
  for (const qt of queryTokens) {
    const c = tf.get(qt) ?? 0;
    if (c > 0) {
      score += (c * 2.2) / (c + 1.2 * (0.25 + 0.75 * (docTokens.length / 40)));
    }
  }
  return score;
}

export class EpisodeMemoryDistiller {
  async distillEpisode(
    episodeId: string,
    steps: readonly EpisodeStepInput[],
    llmSummarizer?: EpisodeDistillSummarizer,
  ): Promise<DistilledEpisodeResult> {
    if (llmSummarizer) {
      const custom = await llmSummarizer(steps);
      const stateNodes: CompactStateNode[] = (custom.stateNodes ?? []).map((n, idx) => ({
        ...n,
        id: `${episodeId}:node:${idx + 1}`,
        episodeId,
      }));
      const learnings: OperationalLearning[] = (custom.learnings ?? []).map((l, idx) => ({
        ...l,
        id: `${episodeId}:learning:${idx + 1}`,
        episodeId,
      }));
      const ratio = steps.length > 0 ? Number((steps.length / Math.max(1, stateNodes.length)).toFixed(2)) : 1;
      return {
        episodeId,
        stateNodes,
        learnings,
        originalStepCount: steps.length,
        compressionRatio: ratio,
      };
    }

    const byEntity = new Map<string, EpisodeStepInput[]>();
    for (const s of steps) {
      const key = s.entity.trim().toLowerCase() || "default";
      const list = byEntity.get(key) ?? [];
      list.push(s);
      byEntity.set(key, list);
    }

    const stateNodes: CompactStateNode[] = [];
    const learnings: OperationalLearning[] = [];
    let nodeIdx = 0;
    let learningIdx = 0;

    for (const [, group] of byEntity.entries()) {
      const sorted = [...group].sort((a, b) => a.step - b.step);
      const first = sorted[0]!;
      const last = sorted[sorted.length - 1]!;
      const mergedDelta: Record<string, unknown> = {};
      for (const item of sorted) {
        if (item.stateDelta) {
          for (const [k, v] of Object.entries(item.stateDelta)) {
            mergedDelta[k] = v;
          }
        }
      }
      const stateText =
        Object.keys(mergedDelta).length > 0
          ? JSON.stringify(mergedDelta)
          : last.observation.slice(0, 240);

      stateNodes.push({
        id: `${episodeId}:node:${++nodeIdx}`,
        episodeId,
        entity: first.entity,
        state: stateText,
        causalTrigger: first.action.slice(0, 160),
        stepRange: [first.step, last.step],
        verifiedOutcome: last.outcome ?? "unknown",
      });

      const failed = sorted.find((s) => s.outcome === "failure");
      const recovered = failed && last.outcome === "success";
      if (recovered) {
        learnings.push({
          id: `${episodeId}:learning:${++learningIdx}`,
          episodeId,
          summary: `For ${first.entity}, after failure on "${failed.action.slice(0, 80)}", "${last.action.slice(0, 80)}" succeeded.`,
          tags: [first.entity.toLowerCase(), "recovery"],
        });
      }
    }

    const ratio = steps.length > 0 ? Number((steps.length / Math.max(1, stateNodes.length)).toFixed(2)) : 1;
    return {
      episodeId,
      stateNodes,
      learnings,
      originalStepCount: steps.length,
      compressionRatio: ratio,
    };
  }
}

export class HierarchicalEpisodeMemory {
  private readonly nodes: CompactStateNode[] = [];
  private readonly learnings: OperationalLearning[] = [];
  private readonly rawSteps: RawStepExcerpt[] = [];
  private readonly distiller = new EpisodeMemoryDistiller();

  async ingestEpisode(
    episodeId: string,
    steps: readonly EpisodeStepInput[],
    llmSummarizer?: EpisodeDistillSummarizer,
  ): Promise<DistilledEpisodeResult> {
    for (const s of steps) {
      this.rawSteps.push({
        episodeId,
        step: s.step,
        entity: s.entity,
        action: s.action,
        observation: s.observation,
      });
    }
    const result = await this.distiller.distillEpisode(episodeId, steps, llmSummarizer);
    this.addDistilled(result);
    return result;
  }

  addDistilled(result: DistilledEpisodeResult): void {
    for (const node of result.stateNodes) {
      if (!this.nodes.some((n) => n.id === node.id)) {
        this.nodes.push(node);
      }
    }
    for (const learning of result.learnings) {
      if (!this.learnings.some((l) => l.id === learning.id)) {
        this.learnings.push(learning);
      }
    }
  }

  retrieveCompactContext(options: CompactContextQuery): CompactContextResult {
    const maxChars = Math.max(128, options.maxChars ?? 4000);
    const topK = Math.max(1, options.topK ?? 10);
    const rawRatio = Math.min(0.85, Math.max(0, options.rawEvidenceBudgetRatio ?? 0.5));
    const qTokens = tokenize(options.query);
    const RRF_K = 60;

    const rawBudget = this.rawSteps.length > 0 ? Math.floor(maxChars * rawRatio) : 0;
    const summaryBudget = maxChars - rawBudget;

    type Candidate =
      | { readonly kind: "node"; readonly item: CompactStateNode; readonly text: string; readonly emb?: readonly number[] }
      | { readonly kind: "learning"; readonly item: OperationalLearning; readonly text: string; readonly emb?: readonly number[] };

    const candidates: Candidate[] = [];
    for (const n of this.nodes) {
      if (options.episodeId && n.episodeId !== options.episodeId) continue;
      candidates.push({
        kind: "node",
        item: n,
        text: `[${n.entity} steps ${n.stepRange[0]}-${n.stepRange[1]} (${n.verifiedOutcome})] trigger=${n.causalTrigger} | state=${n.state}`,
        ...(n.embedding ? { emb: n.embedding } : {}),
      });
    }
    for (const l of this.learnings) {
      if (options.episodeId && l.episodeId !== options.episodeId) continue;
      candidates.push({
        kind: "learning",
        item: l,
        text: `[Learning ${l.tags.join(",")}] ${l.summary}`,
        ...(l.embedding ? { emb: l.embedding } : {}),
      });
    }

    const lexRanked = candidates
      .map((c, idx) => ({ idx, score: bm25Score(qTokens, tokenize(c.text)) }))
      .sort((a, b) => b.score - a.score);

    const denseRanked = options.queryEmbedding
      ? candidates
          .map((c, idx) => ({
            idx,
            score: c.emb ? cosineSimilarity(options.queryEmbedding!, c.emb) : 0,
          }))
          .sort((a, b) => b.score - a.score)
      : [];

    const rrf = new Map<number, number>();
    lexRanked.forEach(({ idx }, rank) => {
      rrf.set(idx, (rrf.get(idx) ?? 0) + 1 / (RRF_K + rank + 1));
    });
    denseRanked.forEach(({ idx }, rank) => {
      rrf.set(idx, (rrf.get(idx) ?? 0) + 1 / (RRF_K + rank + 1));
    });

    const rankedIndices = [...rrf.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, topK)
      .map(([idx]) => idx);

    const selectedNodes: CompactStateNode[] = [];
    const selectedLearnings: OperationalLearning[] = [];
    let summaryContext = "";

    for (const idx of rankedIndices) {
      const c = candidates[idx]!;
      const line = `${c.text}\n`;
      if (summaryContext.length + line.length > summaryBudget) {
        if (summaryContext.length === 0 && summaryBudget > 0) {
          summaryContext = line.slice(0, summaryBudget);
        }
        break;
      }
      summaryContext += line;
      if (c.kind === "node") selectedNodes.push(c.item);
      else selectedLearnings.push(c.item);
    }

    // Verbatim raw-evidence fallback: reserve budget for top matching raw step excerpts
    const selectedRaw: RawStepExcerpt[] = [];
    let rawContext = "";
    const remainingBudget = maxChars - summaryContext.length;

    if (remainingBudget > 0) {
      const scopedRaw = options.episodeId
        ? this.rawSteps.filter((r) => r.episodeId === options.episodeId)
        : this.rawSteps;

      const rawRanked = scopedRaw
        .map((r) => {
          const text = `[Raw Step ${r.step} (${r.entity})] action=${r.action} | obs=${r.observation}`;
          return { excerpt: r, text, score: bm25Score(qTokens, tokenize(text)) };
        })
        .sort((a, b) => b.score - a.score || a.excerpt.step - b.excerpt.step)
        .slice(0, topK);

      for (const item of rawRanked) {
        const line = `${item.text}\n`;
        if (rawContext.length + line.length > remainingBudget) {
          if (rawContext.length === 0) {
            rawContext = line.slice(0, remainingBudget);
            selectedRaw.push(item.excerpt);
          }
          break;
        }
        rawContext += line;
        selectedRaw.push(item.excerpt);
      }
    }

    const context = summaryContext + rawContext;
    return {
      context,
      stateNodes: selectedNodes,
      learnings: selectedLearnings,
      rawExcerpts: selectedRaw,
      charCount: context.length,
    };
  }
}

/**
 * General Workplace Runbook Memory (`WorkplaceRunbookMemory`).
 *
 * Stores distilled procedure/gotcha runbook cards and serves hybrid dense + lexical recall
 * across two operating modes:
 *   - `fast`: low-latency top-k retrieval with direct structured card formatting.
 *   - `accurate`: wider candidate recall with optional caller-supplied synthesis/verification.
 *
 * Pure TypeScript with injectable clock, embedder, and synthesizer hooks.
 */

export interface RunbookEmbedder {
  embed(text: string): Promise<readonly number[]>;
  embedMany?(texts: readonly string[]): Promise<readonly (readonly number[])[]>;
}

export interface RunbookCardInput {
  readonly id?: string;
  readonly title: string;
  readonly domain?: string;
  readonly procedure: string;
  readonly gotchas?: readonly string[];
  readonly tags?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

export interface RunbookCard {
  readonly id: string;
  readonly title: string;
  readonly domain: string;
  readonly procedure: string;
  readonly gotchas: readonly string[];
  readonly tags: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface RunbookSearchHit {
  readonly card: RunbookCard;
  readonly score: number;
  readonly lexicalScore: number;
  readonly denseScore: number;
}

export type RunbookQueryMode = "fast" | "accurate";

export interface RunbookQueryOptions {
  readonly mode?: RunbookQueryMode;
  readonly topK?: number;
  readonly domain?: string;
}

export interface RunbookSynthesizerInput {
  readonly query: string;
  readonly mode: RunbookQueryMode;
  readonly hits: readonly RunbookSearchHit[];
}

export type RunbookSynthesizer = (input: RunbookSynthesizerInput) => Promise<string> | string;

export interface RunbookQueryResult {
  readonly mode: RunbookQueryMode;
  readonly answer: string;
  readonly hits: readonly RunbookSearchHit[];
  readonly latencyMs: number;
}

export interface WorkplaceRunbookMemoryOptions {
  readonly embedder?: RunbookEmbedder | null;
  readonly synthesizer?: RunbookSynthesizer;
  readonly denseWeight?: number;
  readonly lexicalWeight?: number;
  readonly defaultFastTopK?: number;
  readonly defaultAccurateTopK?: number;
  readonly now?: () => number;
  readonly idFactory?: () => string;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_]+/g)
    .filter((tok) => tok.length >= 2);
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function cardSearchText(card: RunbookCard): string {
  const parts = [card.title, card.domain, card.procedure, ...card.gotchas, ...card.tags];
  return parts.filter(Boolean).join("\n");
}

function formatDirectRunbookAnswer(hits: readonly RunbookSearchHit[]): string {
  if (hits.length === 0) {
    return "No matching runbook cards found.";
  }
  return hits
    .map((hit, i) => {
      const gotchaBlock =
        hit.card.gotchas.length > 0
          ? `\nGotchas:\n${hit.card.gotchas.map((g) => `- ${g}`).join("\n")}`
          : "";
      return `[${i + 1}] ${hit.card.title} (${hit.card.domain})\nProcedure: ${hit.card.procedure}${gotchaBlock}`;
    })
    .join("\n\n");
}

export class WorkplaceRunbookMemory {
  private readonly cards = new Map<string, RunbookCard>();
  private readonly embeddings = new Map<string, readonly number[]>();
  private readonly embedder: RunbookEmbedder | null;
  private readonly synthesizer: RunbookSynthesizer | undefined;
  private readonly denseWeight: number;
  private readonly lexicalWeight: number;
  private readonly defaultFastTopK: number;
  private readonly defaultAccurateTopK: number;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private seq = 0;

  constructor(options: WorkplaceRunbookMemoryOptions = {}) {
    this.embedder = options.embedder ?? null;
    this.synthesizer = options.synthesizer;
    this.denseWeight = options.denseWeight ?? 0.65;
    this.lexicalWeight = options.lexicalWeight ?? 0.35;
    this.defaultFastTopK = options.defaultFastTopK ?? 3;
    this.defaultAccurateTopK = options.defaultAccurateTopK ?? 8;
    this.now = options.now ?? (() => Date.now());
    this.idFactory = options.idFactory ?? (() => `rb_${++this.seq}`);
  }

  async upsert(input: RunbookCardInput): Promise<RunbookCard> {
    const ts = this.now();
    const id = input.id?.trim() || this.idFactory();
    const existing = this.cards.get(id);
    const card: RunbookCard = {
      id,
      title: input.title.trim(),
      domain: (input.domain ?? "general").trim() || "general",
      procedure: input.procedure.trim(),
      gotchas: (input.gotchas ?? []).map((g) => g.trim()).filter(Boolean),
      tags: (input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean),
      metadata: input.metadata,
      createdAtMs: existing?.createdAtMs ?? ts,
      updatedAtMs: ts,
    };
    this.cards.set(id, card);
    if (this.embedder) {
      const vec = await this.embedder.embed(cardSearchText(card));
      this.embeddings.set(id, vec);
    } else {
      this.embeddings.delete(id);
    }
    return card;
  }

  async upsertMany(inputs: readonly RunbookCardInput[]): Promise<readonly RunbookCard[]> {
    const ts = this.now();
    const saved: RunbookCard[] = [];
    for (const input of inputs) {
      const id = input.id?.trim() || this.idFactory();
      const existing = this.cards.get(id);
      const card: RunbookCard = {
        id,
        title: input.title.trim(),
        domain: (input.domain ?? "general").trim() || "general",
        procedure: input.procedure.trim(),
        gotchas: (input.gotchas ?? []).map((g) => g.trim()).filter(Boolean),
        tags: (input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean),
        metadata: input.metadata,
        createdAtMs: existing?.createdAtMs ?? ts,
        updatedAtMs: ts,
      };
      this.cards.set(id, card);
      saved.push(card);
    }
    if (this.embedder && saved.length > 0) {
      const texts = saved.map(cardSearchText);
      const vectors = this.embedder.embedMany
        ? await this.embedder.embedMany(texts)
        : await Promise.all(texts.map((t) => this.embedder!.embed(t)));
      for (let i = 0; i < saved.length; i += 1) {
        const vec = vectors[i];
        if (vec) this.embeddings.set(saved[i]!.id, vec);
      }
    }
    return saved;
  }

  get(id: string): RunbookCard | undefined {
    return this.cards.get(id);
  }

  delete(id: string): boolean {
    this.embeddings.delete(id);
    return this.cards.delete(id);
  }

  list(domain?: string): readonly RunbookCard[] {
    const all = Array.from(this.cards.values());
    if (!domain) return all;
    const target = domain.trim().toLowerCase();
    return all.filter((c) => c.domain.toLowerCase() === target);
  }

  size(): number {
    return this.cards.size;
  }

  async search(query: string, options: RunbookQueryOptions = {}): Promise<readonly RunbookSearchHit[]> {
    const mode: RunbookQueryMode = options.mode ?? "fast";
    const topK = options.topK ?? (mode === "accurate" ? this.defaultAccurateTopK : this.defaultFastTopK);
    const candidates = this.list(options.domain);
    if (candidates.length === 0 || topK <= 0) return [];

    const qTokens = new Set(tokenize(query));
    const qVec = this.embedder ? await this.embedder.embed(query) : undefined;

    const scored: RunbookSearchHit[] = candidates.map((card) => {
      const docTokens = new Set(tokenize(cardSearchText(card)));
      let overlap = 0;
      for (const tok of qTokens) {
        if (docTokens.has(tok)) overlap += 1;
      }
      const lexicalScore = qTokens.size > 0 ? overlap / qTokens.size : 0;
      const docVec = qVec ? this.embeddings.get(card.id) : undefined;
      const denseScore = qVec && docVec ? Math.max(0, cosineSimilarity(qVec, docVec)) : 0;
      const score = qVec && docVec
        ? this.denseWeight * denseScore + this.lexicalWeight * lexicalScore
        : lexicalScore;
      return { card, score, lexicalScore, denseScore };
    });

    scored.sort((a, b) => b.score - a.score || b.card.updatedAtMs - a.card.updatedAtMs || a.card.id.localeCompare(b.card.id));
    return scored.slice(0, topK);
  }

  async query(query: string, options: RunbookQueryOptions = {}): Promise<RunbookQueryResult> {
    const t0 = this.now();
    const mode: RunbookQueryMode = options.mode ?? "fast";
    const hits = await this.search(query, options);
    const answer =
      mode === "accurate" && this.synthesizer
        ? await this.synthesizer({ query, mode, hits })
        : formatDirectRunbookAnswer(hits);
    const latencyMs = Math.max(0, this.now() - t0);
    return { mode, answer, hits, latencyMs };
  }
}

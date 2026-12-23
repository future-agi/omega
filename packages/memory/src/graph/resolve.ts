/**
 * Entity RESOLUTION: recognizing a thing the graph already knows when a later memory names it in a
 * form the surface extractor cannot type on its own.
 *
 * ## Why this exists
 *
 * A model-free extractor reads surface form, and surface form is not stable across authors. "Vega
 * Cluster runs the nightly job" yields the entity `vega cluster`; "the vega cluster was drained"
 * yields NOTHING, because nothing in that sentence is capitalized, quoted, slashed, or dotted. The
 * two memories are about the same thing and the graph would never join them. That is not a cosmetic
 * miss — it is the graph failing at the one job it was added for.
 *
 * Cognee papers over this with an LLM: `extract_graph_from_data` asks a model for typed entities per
 * chunk, so casing is irrelevant, and then relies on `DataPoint.identity_fields` to merge what the
 * model returns. We keep the deterministic extractor as the default (see `extract.ts` for that
 * trade), which means we have to recover the same merging WITHOUT a model. This module is how: once
 * something is a known entity, any later text that names it — in any casing — is a mention of it.
 * The graph's own accumulated vocabulary does the work the model would have done.
 *
 * ## The property that matters
 *
 * Resolution is **order-independent**. Ingesting `[a, b]` and ingesting `[b, a]` must produce the
 * same set of mentions, and ingesting `b` in a later session must produce the same graph as ingesting
 * it in the same batch as `a`. A forward-only lexicon (resolve each new memory against what is known
 * *so far*) silently violates this: whether two memories join depends on which one the log happened
 * to record first. So resolution runs in BOTH directions — a new memory against the whole vocabulary,
 * and a newly-discovered entity back across every memory already indexed.
 *
 * ## Cost
 *
 * Neither direction scans the vocabulary per memory or the corpus per entity, and neither slows down
 * when many names start with the same word ("Project Alpha", "Project Beta", ...):
 *  - new memory → known entities: names are kept as a tree of tokens, and from each token position the
 *    text itself is followed down the tree, so only names that stand there are ever looked at;
 *  - new entity → old memories: only memories that contain the RAREST token of the entity's name.
 *
 * Token strings are interned, so the retained per-source token arrays cost one pointer per token
 * rather than one string per token — the vocabulary of a memory log is far smaller than its length.
 */

import { cutEnd } from "./cut-end.js";
import type { MemoryEntityKind } from "./types.js";

/**
 * The shortest normalized name that may be resolved by back-matching. A one- or two-character name
 * ("id", "os") occurs incidentally in ordinary prose, so admitting it would attach an entity to
 * memories that merely contain the letters. Exact extraction is unaffected — this bound applies only
 * to the inferred direction, where there is no capitalization or punctuation evidence to lean on.
 */
export const MIN_RESOLVABLE_NAME_LENGTH = 3;

/** One entry of the graph's accumulated vocabulary: a known entity, matchable by name. */
export interface ResolvableLexeme {
  readonly entityId: string;
  readonly kind: MemoryEntityKind;
  readonly normalizedName: string;
  readonly name: string;
}

/** A back-matched mention: this lexeme is named by this source. */
export interface ResolvedMention {
  readonly lexeme: ResolvableLexeme;
  readonly sourceId: string;
  /** Token position of the match, so callers can order additions deterministically. */
  readonly at: number;
}

export interface MemoryEntityResolver {
  /** Retain a source's token sequence so a later-discovered entity can still be found in it. */
  indexSource(sourceId: string, text: string): void;
  /** Admit a known entity into the matchable vocabulary. Idempotent per entity id. */
  addLexeme(lexeme: ResolvableLexeme): void;
  /** Every known entity named by this source, in token order. */
  resolveSource(sourceId: string): readonly ResolvedMention[];
  /** Every already-indexed source that names this entity, in indexing order. */
  resolveLexeme(lexeme: ResolvableLexeme): readonly ResolvedMention[];
  /** Retained sources and vocabulary size, for diagnostics. */
  stats(): { readonly sources: number; readonly lexemes: number; readonly tokens: number };
}

/**
 * Fold text into the token sequence resolution matches on. Applied to BOTH sides — source text and
 * entity name — so the two are always compared in the same alphabet: lowercase, split on whitespace,
 * with each token stripped of the punctuation that ordinary prose puts around a word (commas, periods,
 * parentheses) but NOT of the structural characters that carry meaning inside one (`/._:-`), which is
 * what keeps `packages/core` a single token rather than three.
 */
export function resolutionTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const raw of text.toLowerCase().split(/\s+/)) {
    const token = cutEnd(raw.replace(/^[^a-z0-9_./:-]+/, ""), /[^a-z0-9_./:-]/);
    if (token.length > 0) {
      tokens.push(token);
    }
  }
  return tokens;
}

/** A known entity and its place in the order of admission. */
interface KnownName {
  readonly lexeme: ResolvableLexeme;
  readonly order: number;
}

/** One token of the known names: the names that end with it, and the tokens that follow it in longer names. */
interface NameStep {
  readonly ends: KnownName[];
  next?: Map<string, NameStep>;
}

/** The step for `token`, added when it is not there yet. */
function stepFor(steps: Map<string, NameStep>, token: string): NameStep {
  let step = steps.get(token);
  if (step === undefined) {
    step = { ends: [] };
    steps.set(token, step);
  }
  return step;
}

/** True when `needle` occurs in `haystack` starting exactly at `start`. */
function matchesAt(haystack: readonly string[], needle: readonly string[], start: number): boolean {
  if (start + needle.length > haystack.length) {
    return false;
  }
  for (let offset = 0; offset < needle.length; offset += 1) {
    if (haystack[start + offset] !== needle[offset]) {
      return false;
    }
  }
  return true;
}

export function createMemoryEntityResolver(): MemoryEntityResolver {
  /** sourceId → its interned token sequence, in document order. */
  const sourceTokens = new Map<string, readonly string[]>();
  /** token → sources containing it. Drives the new-entity → old-sources direction. */
  const tokenSources = new Map<string, Set<string>>();
  /** The known names by their first token, each followed by its next tokens. Drives the new-source → known-entities direction. */
  const names = new Map<string, NameStep>();
  /** entityId → its precomputed name tokens. Doubles as the "already admitted" set. */
  const lexemeTokens = new Map<string, readonly string[]>();
  /** Token intern table: one string per distinct token across the whole index. */
  const interned = new Map<string, string>();

  function intern(token: string): string {
    const existing = interned.get(token);
    if (existing !== undefined) {
      return existing;
    }
    interned.set(token, token);
    return token;
  }

  /** A name is matchable only if it is long enough and survives tokenization. */
  function lexemeTokensOf(lexeme: ResolvableLexeme): readonly string[] | undefined {
    if (lexeme.normalizedName.length < MIN_RESOLVABLE_NAME_LENGTH) {
      return undefined;
    }
    const tokens = resolutionTokens(lexeme.normalizedName);
    return tokens.length === 0 ? undefined : tokens;
  }

  return {
    indexSource(sourceId, text) {
      if (sourceTokens.has(sourceId)) {
        return;
      }
      const tokens = resolutionTokens(text).map((token) => intern(token));
      sourceTokens.set(sourceId, tokens);
      for (const token of new Set(tokens)) {
        let sources = tokenSources.get(token);
        if (sources === undefined) {
          sources = new Set<string>();
          tokenSources.set(token, sources);
        }
        sources.add(sourceId);
      }
    },

    addLexeme(lexeme) {
      if (lexemeTokens.has(lexeme.entityId)) {
        return;
      }
      const tokens = lexemeTokensOf(lexeme);
      if (tokens === undefined) {
        return;
      }
      const order = lexemeTokens.size;
      lexemeTokens.set(lexeme.entityId, tokens);
      let steps = names;
      let last: NameStep | undefined;
      for (const token of tokens) {
        if (last !== undefined) {
          steps = last.next ??= new Map<string, NameStep>();
        }
        last = stepFor(steps, token);
      }
      last?.ends.push({ lexeme, order });
    },

    resolveSource(sourceId) {
      const tokens = sourceTokens.get(sourceId);
      if (tokens === undefined) {
        return [];
      }
      const found: ResolvedMention[] = [];
      const seen = new Set<string>();
      for (let at = 0; at < tokens.length; at += 1) {
        const here: KnownName[] = [];
        let steps: ReadonlyMap<string, NameStep> | undefined = names;
        for (let end = at; end < tokens.length && steps !== undefined; end += 1) {
          const step: NameStep | undefined = steps.get(tokens[end] ?? "");
          here.push(...(step?.ends ?? []));
          steps = step?.next;
        }
        // Names at one position go in the order they were admitted, not by length: a source keeps only its
        // first entities (see the budget in `graph.ts`), so this order decides which ones.
        for (const { lexeme } of here.sort((left, right) => left.order - right.order)) {
          if (!seen.has(lexeme.entityId)) {
            seen.add(lexeme.entityId);
            found.push({ lexeme, sourceId, at });
          }
        }
      }
      return found;
    },

    resolveLexeme(lexeme) {
      const needle = lexemeTokens.get(lexeme.entityId) ?? lexemeTokensOf(lexeme);
      if (needle === undefined) {
        return [];
      }
      // Only the sources that hold the rarest token of the name, in indexing order: `indexSource` adds each
      // source once, to every set and to `sourceTokens` in the same step, and nothing removes one, so a set
      // keeps that order.
      let holders: ReadonlySet<string> | undefined;
      for (const token of needle) {
        const sources = tokenSources.get(token);
        if (sources === undefined) {
          return [];
        }
        if (holders === undefined || sources.size < holders.size) {
          holders = sources;
        }
      }
      const found: ResolvedMention[] = [];
      for (const sourceId of holders ?? []) {
        const tokens = sourceTokens.get(sourceId) ?? [];
        for (let at = 0; at < tokens.length; at += 1) {
          if (matchesAt(tokens, needle, at)) {
            found.push({ lexeme, sourceId, at });
            break;
          }
        }
      }
      return found;
    },

    stats() {
      return { sources: sourceTokens.size, lexemes: lexemeTokens.size, tokens: interned.size };
    }
  };
}

/**
 * CONTENT-ADDRESSED WORK CACHE + BATCHING — the two things that decide whether a head-to-head can be
 * run on the larger benchmark at all, or only on a slice with an asterisk.
 *
 * ## The blocker this closes, in the numbers that produced it
 *
 * The cognee head-to-head reached LoCoMo at 343 of 1527 questions (2 of 10 conversations) and did not
 * reach LongMemEval at scale AT ALL. The reason was never a defect in the comparison; it was arithmetic.
 * MEASURED on `longmemeval_s` (2026-07-28, `buildLongMemEvalDatasets` over the real file):
 *
 *   - **500 haystacks, 122,506 corpus items.**
 *   - **93,991 DISTINCT texts by sha256** — a 1.303x repeat factor WITHIN one arm, because the
 *     benchmark draws every question's haystack from a shared pool of sessions and the same session
 *     text appears in several haystacks.
 *   - 30,751,527 characters total against 23,294,290 distinct: 1.32x by volume.
 *
 * A comparison arm that embeds or cognifies every item pays 122,506 model calls; one that is keyed on
 * content pays 93,991. That alone is 23.3% of the bill. The larger factor is that a head-to-head is by
 * construction SEVERAL arms over the SAME corpus — the published comparison ran four (cognee CHUNKS,
 * cognee CHUNKS_LEXICAL, omega, omega + cognee's embedder). Naively that is 490,024 per-item calls; keyed
 * on content across runs it is 93,991 computed ONCE and read back four times, a **5.21x** reduction, and
 * every re-measurement after the first is free. The measured wall clock this is aimed at is ~17 h and
 * ~205k LLM calls.
 *
 * ## Why the cache is keyed on a NAMESPACE as well as the text
 *
 * A vector from `text-embedding-004` and a vector from a hashing vectorizer are both "the embedding of
 * this text", and a cache that cannot tell them apart will hand one arm the other arm's numbers — which
 * would not fail, would not warn, and would produce a head-to-head where both systems silently share a
 * leg. The namespace is the producing identity (model id, dimension, revision) and it is part of the
 * key, so a cache entry can only ever be returned to a caller asking the same question of the same
 * producer. Changing a model id invalidates by construction rather than by remembering to.
 *
 * ## Why the length check in {@link computeCached} throws instead of padding
 *
 * A batch API that returns 63 vectors for 64 inputs, or returns them re-ordered, attaches every
 * subsequent embedding to the WRONG record. Nothing downstream can detect it: the store accepts the
 * vectors, retrieval returns plausible neighbours, and the benchmark reports a number produced by a
 * corrupted index. There is no safe recovery, so this module refuses rather than continues. That is the
 * single most important line in the file.
 *
 * This module makes NO model call and knows no provider. It takes a `compute` function and is exercised
 * offline in tests with a counting stub, which is why its own guarantees are measurable rather than
 * asserted.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { PinnedStoreDirectory } from "../pinned-store-file.js";
import path from "node:path";

/**
 * The identity of one cached computation: `sha256(namespace \n text)`, hex.
 *
 * The separator is a newline rather than nothing, so `("ab", "c")` and `("a", "bc")` cannot collide.
 */
export function contentKey(namespace: string, text: string): string {
  // The namespace/text boundary is a single newline, so a namespace containing one would make
  // ("a\nb","c") and ("a","b\nc") hash identically. Refuse it rather than re-key (and so cold-start) every
  // existing on-disk cache.
  if (namespace.includes("\n")) {
    throw new Error("contentKey: a cache namespace must not contain a newline (it is the namespace/text separator).");
  }
  return createHash("sha256").update(namespace, "utf8").update("\n", "utf8").update(text, "utf8").digest("hex");
}

/** What a run actually spent, so a claim about cost is a reading rather than an estimate. */
export interface ContentCacheStats {
  /** Texts asked for, including repeats. */
  readonly requested: number;
  /** Distinct `(namespace, text)` pairs among them. */
  readonly distinct: number;
  /** Distinct pairs served from the cache without computing. */
  readonly hits: number;
  /** Distinct pairs that had to be computed. */
  readonly computed: number;
  /** Calls made to `compute`. `computed / batches` is the achieved batch size. */
  readonly batches: number;
}

/** A store of finished work, addressed by content. Both implementations below satisfy it. */
export interface ContentCache<T> {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
  /** Persist anything buffered. A cache that never flushes is a cache that never resumes. */
  flush(): Promise<void>;
  readonly size: number;
}

/** In-process only. Useful in tests and for a single run that will not be resumed. */
export class MemoryContentCache<T> implements ContentCache<T> {
  private readonly entries = new Map<string, T>();

  get(key: string): T | undefined {
    return this.entries.get(key);
  }

  set(key: string, value: T): void {
    this.entries.set(key, value);
  }

  async flush(): Promise<void> {
    // Nothing to persist. Present so a caller never has to know which cache it holds.
  }

  get size(): number {
    return this.entries.size;
  }
}

/**
 * APPEND-ONLY JSONL on disk, loaded once into memory.
 *
 * Append-only rather than rewrite-in-place for one reason: a run that is killed mid-flight — which is
 * the normal end of a 17-hour run — must leave a file whose completed prefix is still readable. A
 * rewrite can be interrupted with the file truncated and every prior hour lost. A torn final line is
 * dropped on load and its one entry is recomputed; nothing else is affected.
 */
export class JsonlContentCache<T> implements ContentCache<T> {
  private readonly entries = new Map<string, T>();
  private pending: string[] = [];

  /** `directory`: the one the cache was opened in; a line for the file is refused in any other one. */
  private constructor(private readonly file: string, private readonly directory: PinnedStoreDirectory) {}

  /** Open (creating the parent directory if needed) and load whatever survived a previous run. */
  static async open<T>(file: string): Promise<JsonlContentCache<T>> {
    file = path.resolve(file);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const cache = new JsonlContentCache<T>(file, new PinnedStoreDirectory(path.dirname(file)));
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch {
      await cache.directory.append(file, ""); // no-follow create; refuses a link
      return cache;
    }
    for (const line of raw.split("\n")) {
      if (line.length === 0) {
        continue;
      }
      try {
        const record = JSON.parse(line) as { readonly k?: unknown; readonly v?: T };
        if (typeof record.k === "string" && "v" in record) {
          cache.entries.set(record.k, record.v as T);
        }
      } catch {
        // A torn final line from a killed process. Dropping it costs one recomputation, and it is the
        // whole reason this file is append-only rather than rewritten.
      }
    }
    return cache;
  }

  get(key: string): T | undefined {
    return this.entries.get(key);
  }

  set(key: string, value: T): void {
    if (this.entries.has(key)) {
      return;
    }
    this.entries.set(key, value);
    this.pending.push(JSON.stringify({ k: key, v: value }));
  }

  async flush(): Promise<void> {
    if (this.pending.length === 0) {
      return;
    }
    const lines = this.pending.splice(0);
    try { await this.directory.append(this.file, `${lines.join("\n")}\n`); } catch (error) {
      this.pending = lines.concat(this.pending); // not on disk: the next flush writes them
      throw error;
    }
  }

  get size(): number {
    return this.entries.size;
  }
}

/** Namespace, optional cache, positive integer batch size, compute callback, and batch progress/persistence settings. */
export interface ComputeCachedOptions<T> {
  /** The producing identity — model id, dimension, revision. Part of the key. See the module docs. */
  readonly namespace: string;
  /** Where finished work lives. Omit for a run that should recompute everything. */
  readonly cache?: ContentCache<T>;
  /** Maximum texts per `compute` call. Must be >= 1. */
  readonly batchSize: number;
  /**
   * Does the work. It receives distinct texts that are not yet cached and must return one value per text, in
   * order.
   */
  readonly compute: (batch: readonly string[]) => Promise<readonly T[]>;
  /** Called after each batch with the running totals, for a progress line on a long run. */
  readonly onProgress?: (stats: ContentCacheStats) => void;
  /**
   * Write the cache to disk after each batch, so a run that is killed keeps the work finished so far.
   *
   * @default true
   */
  readonly flushEachBatch?: boolean;
}

/**
 * Deduplicate by content, serve what is cached, compute the rest in batches, return one value per
 * INPUT in input order.
 *
 * The returned array is positional and parallel to `texts`, including repeats: a caller zipping it back
 * onto its records never has to know that deduplication happened.
 */
export async function computeCached<T>(
  texts: readonly string[],
  options: ComputeCachedOptions<T>
): Promise<{ readonly values: readonly T[]; readonly stats: ContentCacheStats }> {
  if (!Number.isInteger(options.batchSize) || options.batchSize < 1) {
    throw new Error(`computeCached: batchSize must be a positive integer, got ${String(options.batchSize)}`);
  }
  const keys = texts.map((text) => contentKey(options.namespace, text));
  const resolved = new Map<string, T>();
  const missing: string[] = [];
  const missingKeys: string[] = [];
  const seen = new Set<string>();

  for (let index = 0; index < texts.length; index += 1) {
    const key = keys[index] as string;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const cached = options.cache?.get(key);
    if (cached !== undefined) {
      resolved.set(key, cached);
      continue;
    }
    missing.push(texts[index] as string);
    missingKeys.push(key);
  }

  const distinct = seen.size;
  let hits = resolved.size;
  let batches = 0;

  for (let start = 0; start < missing.length; start += options.batchSize) {
    const batch = missing.slice(start, start + options.batchSize);
    const produced = await options.compute(batch);
    if (produced.length !== batch.length) {
      // See the module docs: a length mismatch silently attaches every later value to the wrong record.
      throw new Error(
        `computeCached: compute returned ${produced.length} values for ${batch.length} inputs ` +
          `(namespace "${options.namespace}", batch ${batches + 1}). Refusing to continue: a mismatch ` +
          "attaches every subsequent value to the wrong record and cannot be detected downstream."
      );
    }
    batches += 1;
    for (let offset = 0; offset < batch.length; offset += 1) {
      const key = missingKeys[start + offset] as string;
      const value = produced[offset] as T;
      resolved.set(key, value);
      options.cache?.set(key, value);
    }
    if (options.flushEachBatch !== false) {
      await options.cache?.flush();
    }
    options.onProgress?.({ requested: texts.length, distinct, hits, computed: resolved.size - hits, batches });
  }
  await options.cache?.flush();

  const values = keys.map((key) => {
    const value = resolved.get(key);
    if (value === undefined) {
      throw new Error(`computeCached: no value resolved for key ${key}. This is a bug in this module.`);
    }
    return value;
  });
  hits = distinct - missing.length;
  return {
    values,
    stats: { requested: texts.length, distinct, hits, computed: missing.length, batches }
  };
}

/** Render a stats line for a run log. Counts only — nothing is derived that cannot be checked by hand. */
export function renderContentCacheStats(label: string, stats: ContentCacheStats): string {
  const saved = stats.requested - stats.computed;
  return (
    `[${label}] requested=${stats.requested} distinct=${stats.distinct} cached-hits=${stats.hits} ` +
    `computed=${stats.computed} batches=${stats.batches} calls-avoided=${saved}`
  );
}

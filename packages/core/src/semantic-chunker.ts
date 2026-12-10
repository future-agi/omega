import type { TextSplitterDocument } from "./text-splitters.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";

/** Statistic used to identify semantic boundaries between buffered sentences. */
export type SemanticBreakpointType = "percentile" | "standard_deviation" | "interquartile" | "gradient";

/** Provider-neutral semantic splitting options; only own properties are used. */
export interface SemanticChunkerOptions {
  /** Own embedBatch callback; called once per multi-sentence text with kind "document". */
  readonly embedder: Pick<BatchMemoryEmbedder, "embedBatch">;
  /** Nonnegative safe integer neighbours on each side of a sentence; defaults to 1. */
  readonly bufferSize?: number;
  /** Defaults to "percentile". Gradient thresholds and compares distance gradients. */
  readonly breakpointType?: SemanticBreakpointType;
  /** Finite nonnegative amount: defaults 95, 3, 1.5, 95 respectively; percentiles must be <= 100. */
  readonly breakpointAmount?: number;
  /** Positive safe integer target; overrides the statistic with cluster-count percentile interpolation. Not an exact count. */
  readonly numberOfChunks?: number;
  /** Defaults to /(?<=[.?!])\s+/. Matches are discarded, captures ignored, empty pieces omitted; lastIndex is untouched. */
  readonly sentenceSplitRegex?: RegExp;
  /** Nonnegative safe integer minimum candidate length in Unicode code points; defaults to 0 (disabled). */
  readonly minChunkSize?: number;
}

interface Settings {
  embedder: Pick<BatchMemoryEmbedder, "embedBatch">;
  embedBatch: BatchMemoryEmbedder["embedBatch"];
  bufferSize: number;
  breakpointType: SemanticBreakpointType;
  breakpointAmount: number;
  numberOfChunks: number | undefined;
  sentenceSplitRegex: RegExp;
  minChunkSize: number;
}

function own<T extends object, K extends keyof T>(object: T, key: K): T[K] | undefined {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

function integer(value: number, name: string, minimum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be a safe integer >= ${minimum}`);
  }
  return value;
}

function settings(options: SemanticChunkerOptions): Settings {
  const embedder = own(options, "embedder");
  if (embedder === null || typeof embedder !== "object") {
    throw new TypeError("embedder must be an own object property");
  }
  const embedBatch = own(embedder, "embedBatch");
  if (typeof embedBatch !== "function") throw new TypeError("embedder.embedBatch must be an own function property");
  const bufferSize = integer(own(options, "bufferSize") ?? 1, "bufferSize", 0);
  const minChunkSize = integer(own(options, "minChunkSize") ?? 0, "minChunkSize", 0);
  const breakpointType = own(options, "breakpointType") ?? "percentile";
  let defaultAmount: number;
  switch (breakpointType) {
    case "percentile": case "gradient": defaultAmount = 95; break;
    case "standard_deviation": defaultAmount = 3; break;
    case "interquartile": defaultAmount = 1.5; break;
    default: throw new TypeError("breakpointType must be percentile, standard_deviation, interquartile, or gradient");
  }
  const breakpointAmount = own(options, "breakpointAmount") ?? defaultAmount;
  if (!Number.isFinite(breakpointAmount) || breakpointAmount < 0 ||
      ((breakpointType === "percentile" || breakpointType === "gradient") && breakpointAmount > 100)) {
    throw new RangeError("breakpointAmount must be finite and nonnegative (percentiles <= 100)");
  }
  const numberOfChunks = own(options, "numberOfChunks");
  if (numberOfChunks !== undefined) integer(numberOfChunks, "numberOfChunks", 1);
  const sentenceSplitRegex = own(options, "sentenceSplitRegex") ?? /(?<=[.?!])\s+/;
  if (!(sentenceSplitRegex instanceof RegExp)) throw new TypeError("sentenceSplitRegex must be a RegExp");
  return { embedder, embedBatch, bufferSize, breakpointType, breakpointAmount, numberOfChunks, sentenceSplitRegex, minChunkSize };
}

// Read RegExp internal slots, not caller-overridden/inherited source/flags/exec.
const sourceGetter = Object.getOwnPropertyDescriptor(RegExp.prototype, "source")!.get!;
const flagGetters = ([
  ["hasIndices", "d"], ["ignoreCase", "i"], ["multiline", "m"], ["dotAll", "s"],
  ["unicode", "u"], ["unicodeSets", "v"]
] as const).flatMap(([name, flag]) => {
  const getter = Object.getOwnPropertyDescriptor(RegExp.prototype, name)?.get;
  return getter === undefined ? [] : [{ getter, flag }];
});
const regexExec = RegExp.prototype.exec;

function boundary(text: string, index: number): boolean {
  if (index === 0 || index === text.length) return true;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}

function sentences(text: string, pattern: RegExp): string[] {
  let flags = "g";
  for (const { getter, flag } of flagGetters) {
    if (Reflect.apply(getter, pattern, [])) flags += flag;
  }
  const regex = new RegExp(Reflect.apply(sourceGetter, pattern, []) as string, flags);
  const result: string[] = [];
  let start = 0;
  for (let match = Reflect.apply(regexExec, regex, [text]) as RegExpExecArray | null; match !== null;
    match = Reflect.apply(regexExec, regex, [text]) as RegExpExecArray | null) {
    const end = match.index + match[0].length;
    if (boundary(text, match.index) && boundary(text, end)) {
      if (match.index > start) result.push(text.slice(start, match.index));
      start = end;
    }
    if (match[0].length === 0) {
      regex.lastIndex++;
      if (!boundary(text, regex.lastIndex)) regex.lastIndex++;
    }
  }
  if (start < text.length) result.push(text.slice(start));
  return result;
}

// Validate before using a batch; sparse/inherited coordinates cannot supply data.
// Scaling before normalization avoids overflow/underflow for finite coordinates.
function normalizedVectors(batch: number[][], count: number): number[][] {
  if (!Array.isArray(batch) || batch.length !== count) throw new TypeError("embedding batch must contain one vector per sentence");
  const result: number[][] = [];
  let dimensions: number | undefined;
  for (let index = 0; index < count; index++) {
    const vector = own(batch, index);
    if (!Array.isArray(vector) || vector.length === 0 || (dimensions !== undefined && vector.length !== dimensions)) {
      throw new TypeError("embedding vectors must be nonempty and have equal dimensions");
    }
    dimensions = vector.length;
    let scale = 0;
    const coordinates: number[] = [];
    for (let coordinate = 0; coordinate < dimensions; coordinate++) {
      const value = own(vector, coordinate);
      if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError("embedding coordinates must be own finite numbers");
      coordinates.push(value);
      scale = Math.max(scale, Math.abs(value));
    }
    if (scale === 0) {
      result.push(new Array<number>(dimensions).fill(0));
      continue;
    }
    const scaled = coordinates.map((value) => value / scale);
    const norm = Math.sqrt(scaled.reduce((sum, value) => sum + value * value, 0));
    result.push(scaled.map((value) => value / norm));
  }
  return result;
}

function distance(left: readonly number[], right: readonly number[]): number {
  if (left.every((value) => value === 0) || right.every((value) => value === 0)) return 0;
  let dot = 0;
  for (let index = 0; index < left.length; index++) dot += left[index]! * right[index]!;
  return 1 - Math.max(-1, Math.min(1, dot));
}

function percentile(values: readonly number[], amount: number): number {
  const sorted = [...values].sort((left, right) => left - right);
  const position = (sorted.length - 1) * amount / 100;
  const lower = Math.floor(position);
  const fraction = position - lower;
  return sorted[lower]! + (sorted[Math.ceil(position)]! - sorted[lower]!) * fraction;
}

function breakpoints(distances: number[], config: Settings): { values: number[]; threshold: number } {
  const { numberOfChunks, breakpointType, breakpointAmount } = config;
  if (numberOfChunks !== undefined) {
    // LangChain _threshold_from_clusters: interpolate (1, 100) to (N, 0),
    // where N is the distance count, NOT the number of sentences.
    const count = distances.length;
    const amount = count === 1 ? 100 : 100 * (count - Math.min(count, numberOfChunks)) / (count - 1);
    return { values: distances, threshold: percentile(distances, amount) };
  }
  if (breakpointType === "gradient") {
    const gradient = distances.map((_value, index) => {
      if (index === 0) return distances[1]! - distances[0]!;
      if (index === distances.length - 1) return distances[index]! - distances[index - 1]!;
      return (distances[index + 1]! - distances[index - 1]!) / 2;
    });
    return { values: gradient, threshold: percentile(gradient, breakpointAmount) };
  }
  if (breakpointType === "percentile") return { values: distances, threshold: percentile(distances, breakpointAmount) };
  const mean = distances.reduce((sum, value) => sum + value, 0) / distances.length;
  const spread = breakpointType === "standard_deviation"
    ? Math.sqrt(distances.reduce((sum, value) => sum + (value - mean) ** 2, 0) / distances.length)
    : percentile(distances, 75) - percentile(distances, 25);
  return { values: distances, threshold: mean + breakpointAmount * spread };
}

async function split(text: string, config: Settings): Promise<string[]> {
  if (typeof text !== "string") throw new TypeError("text must be a string");
  if (text.length === 0) return [];
  const parts = sentences(text, config.sentenceSplitRegex);
  if (parts.length <= 1 || (parts.length === 2 && config.breakpointType === "gradient")) return [text];
  const buffered = parts.map((_part, index) => parts.slice(
    Math.max(0, index - config.bufferSize), Math.min(parts.length, index + config.bufferSize + 1)
  ).join(" "));
  const vectors = normalizedVectors(await Reflect.apply(config.embedBatch, config.embedder, [buffered, "document"]), parts.length);
  const distances = vectors.slice(1).map((vector, index) => distance(vectors[index]!, vector));
  const { values, threshold } = breakpoints(distances, config);
  const chunks: string[] = [];
  let start = 0;
  let length = 0;
  for (let index = 0; index < values.length; index++) {
    length += Array.from(parts[index]!).length + (index > start ? 1 : 0);
    if (values[index]! > threshold && length >= config.minChunkSize) {
      chunks.push(parts.slice(start, index + 1).join(" "));
      start = index + 1;
      length = 0;
    }
  }
  chunks.push(parts.slice(start).join(" "));
  return chunks;
}

/**
 * Split at semantic changes using one provider-neutral document-kind embedding
 * batch of sentences with bufferSize neighbours on each side. Defaults: buffer=1,
 * percentile=95, sentenceSplitRegex=/(?<=[.?!])\s+/, minChunkSize=0.
 * Consecutive cosine distances use 0 if either vector is zero. Nonempty, equally
 * sized finite vectors are required; malformed batches and embedder errors reject.
 *
 * Percentiles use linear interpolation. Standard deviation uses population
 * variance; interquartile uses mean + amount * (Q3 - Q1), not Q3 + amount * IQR.
 * Gradient uses centred differences internally and one-sided endpoint differences,
 * then compares the GRADIENT values with their percentile. All splits are strict
 * greater-than, so ties do not split. numberOfChunks instead uses the distance
 * percentile 100 * (N - clamp(target, 1, N)) / (N - 1), N=distance count. For N=1
 * it uses percentile 100. The target is approximate, not a guaranteed count.
 *
 * Empty text yields []; zero/one nonempty sentence yields the original [text],
 * without embedding. Two sentences in gradient mode also return [text] without
 * embedding (including with numberOfChunks). Delimiters/captures and empty pieces
 * are omitted otherwise, and sentences are joined with one space, without trimming
 * sentence contents. Regex matching starts at zero, disregards g/y state, never
 * changes the supplied regex, and ignores matches that cut a surrogate pair.
 *
 * A candidate shorter than minChunkSize (Unicode code points including spaces)
 * merges forward by skipping that breakpoint. As in LangChain, the final remainder
 * is emitted even if shorter than the minimum. Buffering affects embeddings only,
 * not emitted text. Own option and embedBatch fields only; validation runs even on
 * empty input. Callbacks retain their embedder receiver. No input is mutated.
 */
export async function splitTextSemantically(text: string, options: SemanticChunkerOptions): Promise<string[]> {
  return split(text, settings(options));
}

/**
 * Split each document in input order with the same semantic options (one batch per
 * eligible document). Uses the existing text-splitter document contract: pageContent
 * must be an own string property; inherited document fields and array holes are
 * ignored. Each emitted chunk receives an independent structuredClone of its own
 * metadata (or {}), copying own enumerable string-keyed fields and preserving
 * cloneable nested values and cycles. Non-cloneable metadata rejects with the native
 * structuredClone error. No input is mutated; empty text emits no document.
 */
export async function splitDocumentsSemantically(
  docs: readonly TextSplitterDocument[],
  options: SemanticChunkerOptions
): Promise<Required<TextSplitterDocument>[]> {
  const config = settings(options);
  const result: Required<TextSplitterDocument>[] = [];
  for (let index = 0; index < docs.length; index++) {
    if (!Object.hasOwn(docs, index)) continue;
    const doc = docs[index]!;
    const text = own(doc, "pageContent");
    if (typeof text !== "string") throw new TypeError("pageContent must be an own string property");
    const metadata = own(doc, "metadata");
    for (const pageContent of await split(text, config)) {
      result.push({ pageContent, metadata: structuredClone(metadata === undefined ? {} : metadata) });
    }
  }
  return result;
}

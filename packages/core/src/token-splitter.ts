import type { TextSplitterDocument } from "./text-splitters.js";

/**
 * A deterministic, lossless token adapter with own encode/decode methods. Wrap
 * prototype methods in own closures when adapting a tokenizer class. Token arrays
 * must be dense and homogeneous (finite numbers or strings). Methods retain their
 * receiver and decode receives a fresh array, never the encoder's original array.
 * Decoding must compose losslessly at the requested window boundaries; adapters
 * whose byte/subword boundaries cannot do so are rejected, not silently repaired.
 */
export interface TokenTokenizer<T extends number | string = number | string> {
  /** Encode text without normalization, dropping whitespace, or adding text. */
  encode(text: string): T[];
  /** Decode tokens exactly; full-input and requested-window round trips are checked. */
  decode(tokens: T[]): string;
}

/** Options for fixed token windows; only own properties are read. */
export interface TokenSplitterOptions<T extends number | string = number | string> {
  /** Positive safe integer maximum number of original encoded tokens per window. */
  readonly chunkSize: number;
  /** Safe integer in [0, chunkSize); defaults to zero, including for small windows. */
  readonly chunkOverlap?: number;
  /** Lossless adapter; defaults to approximateTokenizer, not a provider tokenizer. */
  readonly tokenizer?: TokenTokenizer<T>;
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

function own(object: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

function textValue(value: unknown): string {
  if (typeof value !== "string") throw new TypeError("text and decoded tokens must be strings");
  return value;
}

function tokenValues(value: unknown, stringsOnly = false): (number | string)[] {
  if (!Array.isArray(value)) throw new TypeError("encode must return an array of tokens");
  const result: (number | string)[] = [];
  let kind: string | undefined;
  for (let index = 0; index < value.length; index++) {
    const token: unknown = Object.hasOwn(value, index) ? value[index] : undefined;
    const type = typeof token;
    if ((typeof token !== "string" && (stringsOnly || typeof token !== "number" || !Number.isFinite(token))) ||
      (kind !== undefined && kind !== type)) {
      throw new TypeError("tokens must be own homogeneous strings or finite numbers");
    }
    kind = type;
    result.push(token as number | string);
  }
  return result;
}

/**
 * Dependency-free approximate tokenizer, not BPE or model-specific accounting.
 * Unicode letter/mark/number/underscore runs and whitespace runs are split into
 * pieces of at most four UTF-16 units, without cutting surrogate pairs. Other
 * code points (punctuation, symbols, controls) are individual tokens. Joining
 * tokens round-trips exactly, including original whitespace and lone surrogates;
 * grapheme clusters and words are not guaranteed to remain whole.
 *
 * Honest estimator tolerance: for L UTF-16 units, E = ceil(L / 4), the count N
 * satisfies E <= N <= L <= 4E (zero for empty input). Thus it can overcount by
 * up to 300%, notably punctuation-heavy text; it does not promise a small relative
 * error on prose or any agreement with a real model. estimateContextTokens for
 * one plain-text message is E + 4: its four role/formatting tokens are NOT included
 * here. Runs divisible by four ASCII units achieve N = E. No normalization occurs.
 */
export const approximateTokenizer: Readonly<TokenTokenizer<string>> = Object.freeze({
  encode(text: string): string[] {
    const tokens: string[] = [];
    const pieces = textValue(text).matchAll(/[\p{L}\p{M}\p{N}_]+|\s+|[^\p{L}\p{M}\p{N}_\s]/gu);
    for (const match of pieces) {
      let token = "";
      for (const point of match[0]) {
        if (token.length + point.length > 4) {
          tokens.push(token);
          token = "";
        }
        token += point;
      }
      if (token.length > 0) tokens.push(token);
    }
    return tokens;
  },
  decode(tokens: string[]): string {
    return tokenValues(tokens, true).join("");
  }
});

interface Settings {
  chunkSize: number;
  chunkOverlap: number;
  encode: (text: string) => unknown;
  decode: (tokens: (number | string)[]) => string;
}

function settings(options: unknown): Settings {
  const input = record(options, "options");
  const size = own(input, "chunkSize");
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) {
    throw new RangeError("chunkSize must be a positive safe integer");
  }
  const suppliedOverlap = own(input, "chunkOverlap");
  const overlap = suppliedOverlap === undefined ? 0 : suppliedOverlap;
  if (typeof overlap !== "number" || !Number.isSafeInteger(overlap) || overlap < 0 || overlap >= size) {
    throw new RangeError("chunkOverlap must be a safe integer in [0, chunkSize)");
  }
  const suppliedTokenizer = own(input, "tokenizer");
  const tokenizer = record(suppliedTokenizer === undefined ? approximateTokenizer : suppliedTokenizer, "tokenizer");
  const encode = own(tokenizer, "encode");
  const decode = own(tokenizer, "decode");
  if (typeof encode !== "function" || typeof decode !== "function") {
    throw new TypeError("tokenizer must have own callable encode and decode methods");
  }
  return {
    chunkSize: size,
    chunkOverlap: overlap,
    encode: (text) => Reflect.apply(encode, tokenizer, [text]) as unknown,
    decode: (tokens) => textValue(Reflect.apply(decode, tokenizer, [tokens]))
  };
}

function isBoundary(text: string, index: number): boolean {
  if (index === 0 || index === text.length) return true;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}

function split(text: string, config: Settings): string[] {
  textValue(text);
  if (text.length === 0) return [];
  const tokens = tokenValues(config.encode(text));
  if (tokens.length === 0 || config.decode(tokens.slice()) !== text) {
    throw new TypeError("tokenizer must round-trip the complete input exactly");
  }
  const windows: { start: number; end: number }[] = [];
  const boundaries = new Set<number>([0]);
  const stride = config.chunkSize - config.chunkOverlap;
  for (let start = 0; start < tokens.length; start += stride) {
    const end = Math.min(start + config.chunkSize, tokens.length);
    windows.push({ start, end });
    boundaries.add(start);
    boundaries.add(end);
    if (end === tokens.length) break;
  }

  // Decode disjoint segments at the union of window endpoints instead of every
  // growing prefix. This checks compositionality in linear decoded input volume,
  // plus sorting endpoints and the output volume (which includes overlap).
  const offsets = new Map<number, number>([[0, 0]]);
  let previous = 0;
  let offset = 0;
  for (const boundary of [...boundaries].sort((left, right) => left - right)) {
    if (boundary === 0) continue;
    const segment = config.decode(tokens.slice(previous, boundary));
    const end = offset + segment.length;
    if (!text.startsWith(segment, offset) || !isBoundary(text, end)) {
      throw new RangeError("token window boundary cannot decode losslessly without splitting a surrogate pair");
    }
    offsets.set(boundary, end);
    previous = boundary;
    offset = end;
  }
  if (offset !== text.length) throw new RangeError("token boundary segments must reconstruct the complete input");

  return windows.map(({ start, end }) => {
    const chunk = config.decode(tokens.slice(start, end));
    if (chunk !== text.slice(offsets.get(start)!, offsets.get(end)!)) {
      throw new RangeError("token window must decode to its exact source span");
    }
    return chunk;
  });
}

/**
 * Split into fixed original-token windows of chunkSize, advancing by
 * chunkSize - chunkOverlap. Include a shorter final window, but stop as soon as
 * a window reaches the end (no redundant overlap-only tail). Preserve whitespace;
 * empty text returns []. Counts refer to the original encoding, not re-encoding
 * isolated chunks, which can differ for context-sensitive custom tokenizers.
 *
 * Invalid sizes throw RangeError, even for empty input. Invalid data, adapters or
 * full-input round trips throw TypeError. Requested boundaries must decode into
 * composable exact source spans, and cannot split an existing surrogate pair;
 * otherwise throw RangeError rather than enlarge windows, lose text or introduce
 * replacement characters. Byte tokenizers may therefore reject small windows or
 * overlaps; choose aligned sizes or another adapter. Existing lone surrogates are
 * preserved, not repaired. Adapter exceptions propagate. No input is mutated.
 *
 * @example
 * splitTextByTokens("abcdefghij", { chunkSize: 2 }); // ["abcdefgh", "ij"]
 * splitTextByTokens("abc", { chunkSize: 2, chunkOverlap: 1,
 *   tokenizer: { encode: (text) => Array.from(text), decode: (tokens) => tokens.join("") }
 * }); // ["ab", "bc"]
 */
export function splitTextByTokens<T extends number | string = number | string>(
  text: string,
  options: TokenSplitterOptions<T>
): string[] {
  return split(text, settings(options));
}

function cloneMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const clone = structuredClone(metadata);
  // Inspect only the clone: caller prototypes/getters must not be traversed.
  const pending: unknown[] = [clone];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== "object" || value === null || seen.has(value)) continue;
    seen.add(value);
    if (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer) {
      throw new TypeError("metadata must not contain SharedArrayBuffer or shared-memory views");
    }
    if (ArrayBuffer.isView(value)) {
      pending.push(value.buffer);
      continue;
    }
    if (value instanceof Map) {
      for (const [key, entry] of value) pending.push(key, entry);
    } else if (value instanceof Set) {
      for (const entry of value) pending.push(entry);
    }
    // Include non-enumerable cloned edges, such as Error.cause.
    for (const key of Object.getOwnPropertyNames(value)) {
      pending.push((value as Record<string, unknown>)[key]);
    }
  }
  return clone;
}

/**
 * Apply splitTextByTokens independently to each document in a dense array, copying
 * metadata with structuredClone for every output chunk. Only own pageContent and
 * metadata fields are read; pageContent must be a string and supplied metadata a
 * non-null, non-array object. Missing metadata becomes {}. Own enumerable fields,
 * nested values and cycles are cloned; inherited fields are omitted, non-cloneable
 * values throw the native clone error. SharedArrayBuffer and views backed by it
 * anywhere in cloned metadata throw TypeError, ensuring independent chunk storage.
 * Empty contents emit no documents; whitespace is retained. Invalid arrays,
 * entries or metadata throw TypeError. Options are
 * validated even for empty input. Neither documents nor metadata are mutated.
 */
export function splitDocumentsByTokens<T extends number | string = number | string>(
  docs: readonly TextSplitterDocument[],
  options: TokenSplitterOptions<T>
): Required<TextSplitterDocument>[] {
  const config = settings(options);
  if (!Array.isArray(docs)) throw new TypeError("docs must be an array");
  const result: Required<TextSplitterDocument>[] = [];
  for (let index = 0; index < docs.length; index++) {
    if (!Object.hasOwn(docs, index)) throw new TypeError("docs must contain own document entries");
    const doc = record(docs[index], "document");
    const text = textValue(own(doc, "pageContent"));
    const suppliedMetadata = own(doc, "metadata");
    const metadata = suppliedMetadata === undefined ? {} : record(suppliedMetadata, "metadata");
    for (const pageContent of split(text, config)) {
      result.push({ pageContent, metadata: cloneMetadata(metadata) });
    }
  }
  return result;
}

/** Options shared by the deterministic recursive and character text splitters. */
export interface TextSplitterOptions {
  /** Positive integer maximum measured chunk length (except an indivisible atom). */
  readonly chunkSize: number;
  /** Whole-atom overlap target; defaults to Math.min(200, chunkSize - 1). */
  readonly chunkOverlap?: number;
  /** Separators, in fallback order for recursive splitting: literal text, or patterns with `isSeparatorRegex`. */
  readonly separators?: readonly string[];
  /**
   * Read every entry of `separators` as a JavaScript regular expression source (flags: none), so lookarounds such as
   * `(?<=[.!?])\s+` work. A match never cuts a surrogate pair, and an empty entry still splits by code point.
   * The expression has no `u` flag, so an astral character inside a class and `\u{...}` or `\p{...}` escapes are not read
   * as Unicode. Defaults to false (literal text). With `keepSeparator: false`, atoms in one chunk are rejoined with the
   * first non-empty text the pattern matched in the text being split.
   */
  readonly isSeparatorRegex?: boolean;
  /** Keep delimiters at the next atom's start (true/start), its end, or discard them. */
  readonly keepSeparator?: boolean | "start" | "end";
  /** Pure, deterministic length measure returning a finite nonnegative number; defaults to code points. */
  readonly lengthFunction?: (text: string) => number;
  /** Trim emitted chunks and omit empty results; defaults to true. */
  readonly stripWhitespace?: boolean;
}

/** A source document; only its own pageContent and metadata properties are read. */
export interface TextSplitterDocument {
  /** Text to split. */
  readonly pageContent: string;
  /** Own enumerable string-keyed metadata is copied with structuredClone per chunk. */
  readonly metadata?: Record<string, unknown>;
}

/** Recursive document splitting options. */
export interface SplitDocumentsOptions extends TextSplitterOptions {
  /** Set metadata.startIndex to a UTF-16 source offset, adjusted for leading trimming. */
  readonly addStartIndex?: boolean;
}

interface Span {
  text: string;
  start: number;
}

/** A separator: its literal text, or its source and the global expression compiled from it. */
interface Separator {
  readonly text: string;
  readonly pattern: RegExp | undefined;
}

interface Settings {
  chunkSize: number;
  chunkOverlap: number;
  separators: Separator[];
  keepSeparator: false | "start" | "end";
  stripWhitespace: boolean;
  measure: (text: string) => number;
  codePointMeasure: boolean;
}

function own<T extends object, K extends keyof T>(object: T, key: K): T[K] | undefined {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

function settings(options: TextSplitterOptions, recursive: boolean): Settings {
  const chunkSize = own(options, "chunkSize");
  if (typeof chunkSize !== "number" || !Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new RangeError("chunkSize must be a positive integer");
  }
  const overlap = own(options, "chunkOverlap");
  const chunkOverlap = overlap === undefined ? Math.min(200, chunkSize - 1) : overlap;
  if (!Number.isInteger(chunkOverlap) || chunkOverlap < 0 || chunkOverlap >= chunkSize) {
    throw new RangeError("chunkOverlap must be an integer in [0, chunkSize)");
  }
  const configured = own(options, "separators");
  const isRegex = own(options, "isSeparatorRegex") ?? false;
  if (typeof isRegex !== "boolean") throw new TypeError("isSeparatorRegex must be a boolean");
  const separators: Separator[] = [];
  if (configured === undefined) {
    // The defaults are literal text, whatever isSeparatorRegex says for the entries a caller gives.
    separators.push(...(recursive ? ["\n\n", "\n", " ", ""] : ["\n\n"]).map((text) => ({ text, pattern: undefined })));
  } else {
    if (!Array.isArray(configured)) throw new TypeError("separators must be an array of strings");
    for (let index = 0; index < configured.length; index++) {
      const separator = Object.hasOwn(configured, index) ? configured[index] : undefined;
      if (typeof separator !== "string") {
        throw new TypeError("separators must contain own string entries");
      }
      separators.push({ text: separator, pattern: isRegex && separator !== "" ? compile(separator, index) : undefined });
    }
  }
  const keep = own(options, "keepSeparator") ?? recursive;
  if (keep !== true && keep !== false && keep !== "start" && keep !== "end") {
    throw new TypeError("keepSeparator must be a boolean, start, or end");
  }
  const stripWhitespace = own(options, "stripWhitespace") ?? true;
  if (typeof stripWhitespace !== "boolean") throw new TypeError("stripWhitespace must be a boolean");
  const suppliedMeasure = own(options, "lengthFunction");
  const codePointMeasure = suppliedMeasure == null;
  const lengthFunction = suppliedMeasure ?? ((text: string) => Array.from(text).length);
  if (typeof lengthFunction !== "function") throw new TypeError("lengthFunction must be a function");
  const measure = (text: string): number => {
    const length = lengthFunction(text);
    if (!Number.isFinite(length) || length < 0) {
      throw new RangeError("lengthFunction must return a finite nonnegative number");
    }
    return length;
  };
  return { chunkSize, chunkOverlap, separators, keepSeparator: keep === true ? "start" : keep, stripWhitespace, measure, codePointMeasure };
}

function compile(source: string, index: number): RegExp {
  try {
    return new RegExp(source, "g");
  } catch (cause) {
    throw new SyntaxError(`separators[${index}] is not a valid regular expression: ${(cause as Error).message}`, { cause });
  }
}

// An explicit separator must not create a boundary inside a surrogate pair.
function isBoundary(text: string, index: number): boolean {
  if (index === 0 || index === text.length) return true;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}

function findLiteral(text: string, separator: string, from = 0): number {
  let index = text.indexOf(separator, from);
  while (index !== -1) {
    if (isBoundary(text, index) && isBoundary(text, index + separator.length)) return index;
    index = text.indexOf(separator, index + 1);
  }
  return -1;
}

interface Match {
  readonly index: number;
  readonly length: number;
}

/** The first match at or after `from` that starts and ends between code points; "" separators are handled by the caller. */
function findSeparator(text: string, separator: Separator, from = 0): Match | undefined {
  const pattern = separator.pattern;
  if (pattern === undefined) {
    const index = findLiteral(text, separator.text, from);
    return index === -1 ? undefined : { index, length: separator.text.length };
  }
  pattern.lastIndex = from;
  for (let found = pattern.exec(text); found !== null; found = pattern.exec(text)) {
    const index = found.index, length = found[0].length;
    if (isBoundary(text, index) && isBoundary(text, index + length)) return { index, length };
    pattern.lastIndex = index + 1;
  }
  return undefined;
}

/** What rejoins atoms when delimiters are discarded: the literal separator, or the first non-empty text a pattern matched. */
function joinerFor(text: string, separator: Separator): string {
  if (separator.pattern === undefined) return separator.text;
  // An empty match (a lookaround at the start, say) cuts nothing and says nothing about what separated the atoms.
  let match = findSeparator(text, separator);
  while (match !== undefined && match.length === 0) match = findSeparator(text, separator, match.index + 1);
  return match === undefined ? "" : text.slice(match.index, match.index + match.length);
}

function splitSpan(span: Span, separator: Separator, keep: Settings["keepSeparator"]): Span[] {
  const parts: Span[] = [];
  if (separator.text === "") {
    let start = span.start;
    for (const text of span.text) {
      parts.push({ text, start });
      start += text.length;
    }
    return parts;
  }
  const append = (start: number, end: number): void => {
    if (end > start) parts.push({ text: span.text.slice(start, end), start: span.start + start });
  };
  let start = 0;
  let match = findSeparator(span.text, separator);
  while (match !== undefined) {
    const index = match.index, end = index + match.length;
    append(start, keep === "end" ? end : index);
    start = keep === "start" ? index : end;
    // An empty match must not be found again at the same place.
    match = findSeparator(span.text, separator, match.length === 0 ? end + 1 : end);
  }
  append(start, span.text.length);
  return parts;
}

function joined(parts: readonly Span[], separator: string): string {
  return parts.map((part) => part.text).join(separator);
}

function measured(text: string, config: Settings): number {
  const length = config.measure(text);
  // A non-additive measure can even grow after trimming. Bound both forms.
  return config.stripWhitespace && !config.codePointMeasure ? Math.max(length, config.measure(text.trim())) : length;
}

function render(parts: readonly Span[], separator: string, config: Settings): Span | undefined {
  const raw = joined(parts, separator);
  const text = config.stripWhitespace ? raw.trim() : raw;
  if (text.length === 0) return undefined;
  let skipped = config.stripWhitespace ? raw.length - raw.trimStart().length : 0;
  // Map trimming through the original atoms rather than searching repeated text.
  // This also handles discarded adjacent separators, which shrink the joined text.
  for (const part of parts) {
    if (skipped < part.text.length) return { text, start: part.start + skipped };
    skipped -= part.text.length;
    if (skipped < separator.length) return { text, start: part.start + part.text.length + skipped };
    skipped -= separator.length;
  }
  return undefined;
}

// The default measure is additive, and trimming cannot increase it. Keep a
// sliding window of atom lengths; only materialize text when emitting a chunk.
function mergeCodePoints(parts: readonly Span[], separator: string, config: Settings): Span[] {
  const chunks: Span[] = [];
  const lengths = parts.map((part) => config.measure(part.text));
  const separatorLength = config.measure(separator);
  let start = 0;
  let total = 0;
  const emit = (end: number): void => {
    if (start === end) return;
    const chunk = render(parts.slice(start, end), separator, config);
    if (chunk) chunks.push(chunk);
  };
  for (let end = 0; end < parts.length; end++) {
    const length = lengths[end]!;
    if (start < end && total + separatorLength + length > config.chunkSize) {
      emit(end);
      while (start < end && (total > config.chunkOverlap ||
        total + separatorLength + length > config.chunkSize)) {
        total -= lengths[start]! + (end - start > 1 ? separatorLength : 0);
        start++;
      }
    }
    total += length + (start < end ? separatorLength : 0);
    if (start === end && length > config.chunkSize) {
      emit(end + 1);
      start = end + 1;
      total = 0;
    }
  }
  emit(parts.length);
  return chunks;
}

function merge(parts: readonly Span[], separator: string, config: Settings): Span[] {
  if (config.codePointMeasure) return mergeCodePoints(parts, separator, config);
  const chunks: Span[] = [];
  let current: Span[] = [];
  const emit = (): void => {
    const chunk = render(current, separator, config);
    if (chunk) chunks.push(chunk);
  };
  for (const part of parts) {
    if (current.length > 0 && measured(joined([...current, part], separator), config) > config.chunkSize) {
      emit();
      // Measure actual suffixes and candidates: custom measures need not be additive.
      while (current.length > 0 && (
        measured(joined(current, separator), config) > config.chunkOverlap ||
        measured(joined([...current, part], separator), config) > config.chunkSize
      )) {
        current.shift();
      }
    }
    current.push(part);
    // Oversize atoms must be emitted alone, never bundled with another atom.
    if (current.length === 1 && measured(part.text, config) > config.chunkSize) {
      emit();
      current = [];
    }
  }
  emit();
  return chunks;
}

function recursiveSpans(span: Span, separators: readonly Separator[], config: Settings): Span[] {
  if (span.text.length === 0) return [];
  let selected = separators.length - 1;
  for (let index = 0; index < separators.length; index++) {
    const separator = separators[index]!;
    if (separator.text === "" || findSeparator(span.text, separator) !== undefined) {
      selected = index;
      break;
    }
  }
  if (selected < 0) return merge([span], "", config);
  const separator = separators[selected]!;
  const remaining = separators.slice(selected + 1);
  const joiner = config.keepSeparator === false ? joinerFor(span.text, separator) : "";
  const chunks: Span[] = [];
  let pending: Span[] = [];
  for (const part of splitSpan(span, separator, config.keepSeparator)) {
    if (measured(part.text, config) < config.chunkSize) {
      pending.push(part);
    } else {
      for (const chunk of merge(pending, joiner, config)) chunks.push(chunk);
      pending = [];
      const nested = remaining.length > 0
        ? recursiveSpans(part, remaining, config)
        : merge([part], "", config);
      for (const chunk of nested) chunks.push(chunk);
    }
  }
  for (const chunk of merge(pending, joiner, config)) chunks.push(chunk);
  return chunks;
}

/**
 * Split using the first matching separator (literal text, or a pattern with isSeparatorRegex), recursively falling back for
 * large atoms. Defaults: ["\n\n", "\n", " ", ""], keepSeparator=true ("start"),
 * stripWhitespace=true, and Unicode code-point length. Overlap retains whole
 * atoms and can be smaller than requested, especially across fallback boundaries.
 * Chunks are bounded except a single atom with no remaining separator (a code
 * point itself may exceed the budget under a custom lengthFunction). Only own
 * option properties are used; custom measures must be pure and deterministic.
 */
export function splitTextRecursive(text: string, options: TextSplitterOptions): string[] {
  const config = settings(options, true);
  return recursiveSpans({ text, start: 0 }, config.separators, config).map((chunk) => chunk.text);
}

/**
 * Split on only separators[0], defaulting to "\n\n" (also for an empty list).
 * Unlike recursive splitting, subsequent separators are ignored and oversized
 * indivisible atoms are returned intact. Use [""] to split by Unicode code point.
 * Defaults to keepSeparator=false: delimiters are removed from atoms and rejoined
 * between atoms in a chunk; empty atoms are omitted. True means "start"; "end"
 * attaches delimiters to the preceding atom. Other defaults match the recursive
 * splitter. A separator, literal or a pattern, does not cut a surrogate pair.
 */
export function splitTextByCharacter(text: string, options: TextSplitterOptions): string[] {
  const config = settings(options, false);
  const separator = Object.hasOwn(config.separators, 0) ? config.separators[0]! : { text: "\n\n", pattern: undefined };
  const parts = splitSpan({ text, start: 0 }, separator, config.keepSeparator);
  return merge(parts, config.keepSeparator === false ? joinerFor(text, separator) : "", config).map((chunk) => chunk.text);
}

/**
 * Recursively split documents, independently structuredCloning their metadata for
 * every output chunk. Only own enumerable string-keyed metadata fields are copied;
 * non-cloneable values throw the native structuredClone error. Inherited document
 * and option fields are ignored; pageContent must be an own string property.
 * addStartIndex overwrites metadata.startIndex with the original UTF-16 offset of
 * the first emitted character, accounting for trimming and repeated/overlapping
 * text. Discarded adjacent delimiters can make a chunk noncontiguous in the source;
 * its startIndex still identifies its first character. No input is mutated.
 */
export function splitDocuments(
  docs: readonly TextSplitterDocument[],
  options: SplitDocumentsOptions
): Required<TextSplitterDocument>[] {
  const config = settings(options, true);
  const addStartIndex = own(options, "addStartIndex") ?? false;
  const result: Required<TextSplitterDocument>[] = [];
  for (let index = 0; index < docs.length; index++) {
    if (!Object.hasOwn(docs, index)) continue;
    const doc = docs[index]!;
    const text = own(doc, "pageContent");
    if (typeof text !== "string") throw new TypeError("pageContent must be an own string property");
    const sourceMetadata = own(doc, "metadata");
    for (const chunk of recursiveSpans({ text, start: 0 }, config.separators, config)) {
      // structuredClone copies own enumerable fields itself, preserving cycles
      // and shared references back to the root instead of cloning a shallow copy.
      const metadata = structuredClone(sourceMetadata === undefined ? {} : sourceMetadata);
      if (addStartIndex) {
        Object.defineProperty(metadata, "startIndex", {
          value: chunk.start, enumerable: true, writable: true, configurable: true
        });
      }
      result.push({ pageContent: chunk.text, metadata });
    }
  }
  return result;
}

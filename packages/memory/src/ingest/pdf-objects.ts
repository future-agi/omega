/**
 * The PDF OBJECT LAYER: enough of the file format to find the pages, in order, with no dependency.
 *
 * ## Why this is here at all
 *
 * PDF is the format enterprise knowledge actually lives in — the contract, the policy, the runbook,
 * the filing. cognee reads it through `pypdf_loader.py`, `advanced_pdf_loader.py`,
 * `docling_loader.py` and `unstructured_loader.py`, every one of them under `loaders/external/` and
 * every one an optional install: a cognee deployment without them cannot read a PDF at all.
 *
 * The only decompressor a PDF actually needs for text is DEFLATE, and Node ships it (`node:zlib`).
 * So the capability is reachable with zero dependencies, and this module plus `connector-pdf.ts` is
 * what that costs.
 *
 * ## Scope, stated honestly, because a half-working connector is a dead affordance
 *
 * SUPPORTED: unencrypted PDFs, `FlateDecode`, `ASCII85Decode`, `ASCIIHexDecode` and uncompressed streams, the page tree
 * including PDF 1.5+ cross-reference/object streams, and multi-part `/Contents` arrays.
 *
 * NOT SUPPORTED, and REFUSED rather than approximated: encrypted documents, LZW/JBIG2/CCITT
 * streams, and scanned images (a page of pixels has no text and no amount of parsing invents one).
 * `connector-pdf.ts` additionally refuses a document whose extracted text fails a legibility check,
 * because a PDF using a CID font with no `/ToUnicode` map yields confident mojibake — bytes that
 * look like text, index like text, rank like text, and mean nothing. Storing that is worse than
 * storing nothing: it is unrecallable junk that still dilutes lexical statistics for every other
 * tenant in the shard.
 *
 * ## No xref table is read, deliberately
 *
 * The cross-reference table is an INDEX, and a damaged or incrementally-updated one is the single
 * most common form of PDF corruption. Scanning for `N G obj` directly finds every object the file
 * physically contains, which is strictly more robust, and the page TREE (not the xref) is what
 * establishes order.
 */

import { inflateSync } from "node:zlib";

import { memIngFail } from "./types.js";

/** Hard ceiling for encoded PDF source bytes, checked before any full-file string allocation. */
export const PDF_DOCUMENT_MAX_SOURCE_BYTES = 8 * 1024 * 1024;
/** Hard ceiling for one decoded content/object stream. Enforced inside zlib, before output allocation. */
export const PDF_STREAM_MAX_DECOMPRESSED_BYTES = 4 * 1024 * 1024;
/** Hard ceiling for all unique decoded streams in one document. */
export const PDF_DOCUMENT_MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
/** Structural bounds prevent tiny dictionaries from declaring unbounded parser work. */
export const PDF_DOCUMENT_MAX_OBJECTS = 50_000;
export const PDF_DOCUMENT_MAX_OBJECT_MARKERS = 50_000;
export const PDF_OBJECT_STREAM_MAX_OBJECTS = 50_000;
export const PDF_DOCUMENT_MAX_PAGES = 10_000;
export const PDF_PAGE_MAX_CONTENT_STREAMS = 4_096;
/** Maximum number of font resources accepted for a PDF page: 4,096. */
export const PDF_PAGE_MAX_FONT_RESOURCES = 4_096;

export interface PdfDecodeContext {
  readonly maxDecompressedBytes: number;
  decompressedBytes: number;
  /** `null` is a cached unsupported/corrupt stream; it must not be retried for every page reference. */
  readonly cache: WeakMap<PdfObject, Uint8Array | null>;
}

/** A caller may lower the document budget for a stricter surface, never raise the hard ceiling. */
export function createPdfDecodeContext(
  maxDecompressedBytes: number = PDF_DOCUMENT_MAX_DECOMPRESSED_BYTES
): PdfDecodeContext {
  const requested = Number.isFinite(maxDecompressedBytes) ? Math.floor(maxDecompressedBytes) : 0;
  return {
    maxDecompressedBytes: Math.max(1, Math.min(PDF_DOCUMENT_MAX_DECOMPRESSED_BYTES, requested)),
    decompressedBytes: 0,
    cache: new WeakMap()
  };
}

/** One indirect object: its dictionary text and its raw (still encoded) stream bytes. */
export interface PdfObject {
  readonly num: number;
  readonly dict: string;
  readonly stream?: Uint8Array;
}

/** Latin-1 view of the bytes, so string index === byte offset. */
export function latin1(bytes: Uint8Array): string {
  let out = "";
  const CHUNK = 0x8000;
  for (let index = 0; index < bytes.length; index += CHUNK) {
    out += String.fromCharCode(...bytes.subarray(index, Math.min(index + CHUNK, bytes.length)));
  }
  return out;
}

const PDF_LITERAL_STRING_TOKEN = "\u0000pdf-literal-string";
const PDF_HEX_STRING_TOKEN = "\u0000pdf-hex-string";

interface PdfSourceSpan {
  readonly start: number;
  readonly end: number;
}

interface PdfObjectScanResult {
  readonly objects: Map<number, PdfObject>;
  readonly spans: readonly PdfSourceSpan[];
}

interface PdfObjectScanPassResult extends PdfObjectScanResult {
  readonly streamSpans: readonly PdfSourceSpan[];
  readonly topLevelObjectStarts: ReadonlySet<number>;
  readonly chosenScalarCandidateStarts: ReadonlySet<number>;
}

/** Source spans stay associated with scanner-produced maps without widening the public PdfObject shape. */
const PDF_OBJECT_SOURCE_SPANS = new WeakMap<ReadonlyMap<number, PdfObject>, readonly PdfSourceSpan[]>();

function isPdfWhitespace(char: string): boolean {
  return char === "\u0000" || char === "\t" || char === "\n" || char === "\f" || char === "\r" || char === " ";
}

function isPdfDelimiter(char: string): boolean {
  return char === "(" || char === ")" || char === "<" || char === ">" ||
    char === "[" || char === "]" || char === "{" || char === "}" ||
    char === "/" || char === "%";
}

/** PDF names encode arbitrary bytes as `#xx`; structural names must be compared after decoding. */
function decodePdfName(name: string): string {
  return name.replace(/#([0-9a-f]{2})/gi, (_match, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16))
  );
}

/** Tokenize dictionary syntax while replacing strings and discarding comments. */
function pdfDictionaryTokens(source: string): string[] {
  const tokens: string[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    const char = source[cursor] ?? "";
    const next = source[cursor + 1] ?? "";
    if (isPdfWhitespace(char)) {
      cursor += 1;
      continue;
    }
    if (char === "%") {
      cursor += 1;
      while (cursor < source.length && source[cursor] !== "\n" && source[cursor] !== "\r") cursor += 1;
      continue;
    }
    if (char === "(") {
      let depth = 1;
      cursor += 1;
      while (cursor < source.length && depth > 0) {
        const stringChar = source[cursor] ?? "";
        if (stringChar === "\\") {
          cursor += 2;
          continue;
        }
        if (stringChar === "(") depth += 1;
        if (stringChar === ")") depth -= 1;
        cursor += 1;
      }
      tokens.push(PDF_LITERAL_STRING_TOKEN);
      continue;
    }
    if (char === "<" && next !== "<") {
      cursor += 1;
      while (cursor < source.length && source[cursor] !== ">") cursor += 1;
      if (cursor < source.length) cursor += 1;
      tokens.push(PDF_HEX_STRING_TOKEN);
      continue;
    }
    if ((char === "<" && next === "<") || (char === ">" && next === ">")) {
      tokens.push(`${char}${next}`);
      cursor += 2;
      continue;
    }
    if (char === "[" || char === "]") {
      tokens.push(char);
      cursor += 1;
      continue;
    }
    if (char === "/") {
      const start = cursor;
      cursor += 1;
      while (
        cursor < source.length &&
        !isPdfWhitespace(source[cursor] ?? "") &&
        !isPdfDelimiter(source[cursor] ?? "")
      ) cursor += 1;
      tokens.push(decodePdfName(source.slice(start, cursor)));
      continue;
    }
    if (isPdfDelimiter(char)) {
      cursor += 1;
      continue;
    }
    const start = cursor;
    while (
      cursor < source.length &&
      !isPdfWhitespace(source[cursor] ?? "") &&
      !isPdfDelimiter(source[cursor] ?? "")
    ) cursor += 1;
    if (cursor > start) tokens.push(source.slice(start, cursor));
  }
  return tokens;
}

function pdfValueEnd(tokens: readonly string[], start: number): number {
  const first = tokens[start];
  if (first === "<<") {
    let depth = 1;
    for (let index = start + 1; index < tokens.length; index += 1) {
      if (tokens[index] === "<<") depth += 1;
      if (tokens[index] === ">>") depth -= 1;
      if (depth === 0) return index + 1;
    }
    return tokens.length;
  }
  if (first === "[") {
    let depth = 1;
    for (let index = start + 1; index < tokens.length; index += 1) {
      if (tokens[index] === "[") depth += 1;
      if (tokens[index] === "]") depth -= 1;
      if (depth === 0) return index + 1;
    }
    return tokens.length;
  }
  if (
    /^\d+$/.test(first ?? "") &&
    /^\d+$/.test(tokens[start + 1] ?? "") &&
    tokens[start + 2] === "R"
  ) return start + 3;
  return Math.min(tokens.length, start + 1);
}

type PdfDictionaryEntry = {
  readonly key: string;
  readonly value: readonly string[];
};

function topLevelPdfDictionaryEntriesFromTokens(tokens: readonly string[]): readonly PdfDictionaryEntry[] {
  const outer = tokens.indexOf("<<");
  if (outer < 0) return [];
  const entries: PdfDictionaryEntry[] = [];
  let cursor = outer + 1;
  while (cursor < tokens.length && tokens[cursor] !== ">>") {
    const key = tokens[cursor] ?? "";
    if (!key.startsWith("/")) {
      cursor += 1;
      continue;
    }
    const valueStart = cursor + 1;
    const valueEnd = pdfValueEnd(tokens, valueStart);
    entries.push({ key, value: tokens.slice(valueStart, valueEnd) });
    cursor = Math.max(valueStart + 1, valueEnd);
  }
  return entries;
}

function topLevelPdfDictionaryEntries(source: string): readonly PdfDictionaryEntry[] {
  return topLevelPdfDictionaryEntriesFromTokens(pdfDictionaryTokens(source));
}

function pdfDictionaryNameFromEntries(
  entries: readonly PdfDictionaryEntry[],
  key: string
): string | undefined {
  const value = entries.find((entry) => entry.key === key)?.value;
  return value?.length === 1 && value[0]?.startsWith("/") ? value[0].slice(1) : undefined;
}

function pdfDictionaryIntegerFromEntries(
  entries: readonly PdfDictionaryEntry[],
  key: string
): number | undefined {
  const value = entries.find((entry) => entry.key === key)?.value;
  if (value?.length !== 1 || !/^\d+$/u.test(value[0] ?? "")) return undefined;
  const integer = Number(value[0]);
  return Number.isSafeInteger(integer) && integer >= 0 ? integer : undefined;
}

function declaresEncryption(entries: ReturnType<typeof topLevelPdfDictionaryEntries>): boolean {
  const entry = entries.find((candidate) => candidate.key === "/Encrypt");
  if (entry === undefined) return false;
  return entry.value[0] === "<<" || (
    entry.value.length === 3 &&
    /^\d+$/.test(entry.value[0] ?? "") &&
    /^\d+$/.test(entry.value[1] ?? "") &&
    entry.value[2] === "R"
  );
}

function skipPdfComment(source: string, start: number): number {
  let cursor = start + 1;
  while (cursor < source.length && source[cursor] !== "\n" && source[cursor] !== "\r") cursor += 1;
  return cursor;
}

function skipPdfLiteralString(source: string, start: number): number {
  let cursor = start + 1;
  let depth = 1;
  while (cursor < source.length && depth > 0) {
    const char = source[cursor] ?? "";
    if (char === "\\") {
      cursor = Math.min(source.length, cursor + 2);
      continue;
    }
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    cursor += 1;
  }
  return cursor;
}

function skipPdfHexString(source: string, start: number): number {
  let cursor = start + 1;
  while (cursor < source.length && source[cursor] !== ">") cursor += 1;
  return cursor < source.length ? cursor + 1 : cursor;
}

function skipPdfName(source: string, start: number): number {
  let cursor = start + 1;
  while (
    cursor < source.length &&
    !isPdfWhitespace(source[cursor] ?? "") &&
    !isPdfDelimiter(source[cursor] ?? "")
  ) cursor += 1;
  return cursor;
}

function skipPdfWhitespaceAndComments(source: string, start: number): number {
  let cursor = start;
  for (;;) {
    while (cursor < source.length && isPdfWhitespace(source[cursor] ?? "")) cursor += 1;
    if (source[cursor] !== "%") return cursor;
    cursor = skipPdfComment(source, cursor);
  }
}

interface PdfBareToken {
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

function pdfBareTokenAt(source: string, start: number): PdfBareToken | undefined {
  const first = source[start] ?? "";
  if (first === "" || isPdfWhitespace(first) || isPdfDelimiter(first)) return undefined;
  let end = start + 1;
  while (
    end < source.length &&
    !isPdfWhitespace(source[end] ?? "") &&
    !isPdfDelimiter(source[end] ?? "")
  ) end += 1;
  return { value: source.slice(start, end), start, end };
}

/** Find structural bare keywords while ignoring bytes with lexical value semantics. */
function findFirstPdfBareKeyword(
  source: string,
  start: number,
  keywords: readonly string[]
): PdfBareToken | undefined {
  let cursor = start;
  while (cursor < source.length) {
    const char = source[cursor] ?? "";
    const next = source[cursor + 1] ?? "";
    if (isPdfWhitespace(char)) {
      cursor += 1;
      continue;
    }
    if (char === "%") {
      cursor = skipPdfComment(source, cursor);
      continue;
    }
    if (char === "(") {
      cursor = skipPdfLiteralString(source, cursor);
      continue;
    }
    if (char === "<" && next !== "<") {
      cursor = skipPdfHexString(source, cursor);
      continue;
    }
    if (char === "/") {
      cursor = skipPdfName(source, cursor);
      continue;
    }
    if (isPdfDelimiter(char)) {
      cursor += char === next && (char === "<" || char === ">") ? 2 : 1;
      continue;
    }
    const token = pdfBareTokenAt(source, cursor);
    if (token === undefined) {
      cursor += 1;
      continue;
    }
    if (keywords.includes(token.value)) return token;
    cursor = token.end;
  }
  return undefined;
}

interface PdfObjectHeader {
  readonly num: number;
  readonly generation: number;
  readonly start: number;
  readonly end: number;
}

/** Locate `N G obj` only in file-level syntax, never inside comments, strings, hex, or names. */
function findNextPdfObjectHeader(source: string, start: number): PdfObjectHeader | undefined {
  let cursor = start;
  while (cursor < source.length) {
    const char = source[cursor] ?? "";
    const next = source[cursor + 1] ?? "";
    if (isPdfWhitespace(char)) {
      cursor += 1;
      continue;
    }
    if (char === "%") {
      cursor = skipPdfComment(source, cursor);
      continue;
    }
    if (char === "(") {
      cursor = skipPdfLiteralString(source, cursor);
      continue;
    }
    if (char === "<" && next !== "<") {
      cursor = skipPdfHexString(source, cursor);
      continue;
    }
    if (char === "/") {
      cursor = skipPdfName(source, cursor);
      continue;
    }
    if (isPdfDelimiter(char)) {
      cursor += char === next && (char === "<" || char === ">") ? 2 : 1;
      continue;
    }

    const number = pdfBareTokenAt(source, cursor);
    if (number === undefined) {
      cursor += 1;
      continue;
    }
    if (/^\d+$/.test(number.value)) {
      const generationStart = skipPdfWhitespaceAndComments(source, number.end);
      const generation = pdfBareTokenAt(source, generationStart);
      if (generation !== undefined && /^\d+$/.test(generation.value)) {
        const keywordStart = skipPdfWhitespaceAndComments(source, generation.end);
        const keyword = pdfBareTokenAt(source, keywordStart);
        if (keyword?.value === "obj") {
          return {
            num: Number(number.value),
            generation: Number(generation.value),
            start: number.start,
            end: keyword.end,
          };
        }
      }
    }
    cursor = number.end;
  }
  return undefined;
}

type PdfStreamLengthDeclaration =
  | { readonly kind: "direct"; readonly length: number }
  | { readonly kind: "indirect"; readonly num: number; readonly generation: number };

function pdfStreamLengthDeclaration(dict: string): PdfStreamLengthDeclaration | undefined {
  const length = topLevelPdfDictionaryEntries(dict).find((entry) => entry.key === "/Length")?.value;
  if (length?.length === 1 && /^\d+$/.test(length[0] ?? "")) {
    return { kind: "direct", length: Number(length[0]) };
  }
  if (
    length?.length === 3 &&
    /^\d+$/.test(length[0] ?? "") &&
    /^\d+$/.test(length[1] ?? "") &&
    length[2] === "R"
  ) {
    return { kind: "indirect", num: Number(length[0]), generation: Number(length[1]) };
  }
  return undefined;
}

function pdfObjectKey(num: number, generation: number): string {
  return `${num}:${generation}`;
}

interface PdfScalarObjectCandidate {
  readonly value: number;
  readonly start: number;
}

interface PdfScalarResolutionBudget {
  checks: number;
}

/**
 * Index bounded scalar-object candidates once so indirect stream lengths do not trigger an
 * O(objects * source-bytes) search. Object headers in comments, strings, hex strings, and names are
 * excluded lexically. A remaining candidate found in arbitrary stream bytes is rejected later when
 * its source position falls inside the stream span its value claims to delimit.
 */
function indexPdfScalarObjectCandidates(
  raw: string
): ReadonlyMap<string, readonly PdfScalarObjectCandidate[]> {
  const candidates = new Map<string, PdfScalarObjectCandidate[]>();
  const seen = new Set<string>();
  let searchStart = 0;
  for (
    let header = findNextPdfObjectHeader(raw, searchStart);
    header !== undefined;
    header = findNextPdfObjectHeader(raw, searchStart)
  ) {
    searchStart = header.end;
    const valueStart = skipPdfWhitespaceAndComments(raw, header.end);
    const value = pdfBareTokenAt(raw, valueStart);
    if (value === undefined || !/^\d+$/.test(value.value)) continue;
    const endObjStart = skipPdfWhitespaceAndComments(raw, value.end);
    const endObj = pdfBareTokenAt(raw, endObjStart);
    if (endObj?.value !== "endobj") continue;

    const key = pdfObjectKey(header.num, header.generation);
    const candidateKey = `${key}:${value.value}:${header.start}`;
    if (seen.has(candidateKey)) continue;
    if (seen.size >= PDF_DOCUMENT_MAX_OBJECT_MARKERS) {
      memIngFail(
        "MEMING_UNREADABLE_SOURCE",
        `PDF contains more than ${PDF_DOCUMENT_MAX_OBJECT_MARKERS} scalar object candidates; ` +
          "refused before unbounded indirect-length indexing.",
        { maxObjectMarkers: PDF_DOCUMENT_MAX_OBJECT_MARKERS }
      );
    }
    seen.add(candidateKey);
    const candidate = { value: Number(value.value), start: header.start };
    const values = candidates.get(key);
    if (values === undefined) candidates.set(key, [candidate]);
    else values.push(candidate);
  }
  return candidates;
}

function findPdfEndStreamAfter(raw: string, declaredEnd: number): number | undefined {
  if (!Number.isSafeInteger(declaredEnd) || declaredEnd < 0 || declaredEnd > raw.length) {
    return undefined;
  }
  let cursor = declaredEnd;
  while (cursor < raw.length && isPdfWhitespace(raw[cursor] ?? "")) {
    cursor += 1;
    if (cursor - declaredEnd > 12) return undefined;
  }
  if (raw.slice(cursor, cursor + "endstream".length) !== "endstream") return undefined;
  const after = raw[cursor + "endstream".length] ?? "";
  if (after !== "" && !isPdfWhitespace(after) && !isPdfDelimiter(after)) return undefined;
  return cursor;
}

function sourcePositionInSpans(position: number, spans: readonly PdfSourceSpan[]): boolean {
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const span = spans[middle];
    if (span === undefined) return false;
    if (position < span.start) high = middle - 1;
    else if (position >= span.end) low = middle + 1;
    else return true;
  }
  return false;
}

function resolvePdfStreamEnd(
  raw: string,
  streamStart: number,
  declaration: PdfStreamLengthDeclaration | undefined,
  scalarObjects: ReadonlyMap<string, readonly PdfScalarObjectCandidate[]>,
  knownStreamSpans: readonly PdfSourceSpan[],
  excludedScalarCandidates: ReadonlySet<number>,
  budget: PdfScalarResolutionBudget
): { readonly end: number; readonly endStream: number; readonly scalarCandidateStart?: number } | undefined {
  if (declaration?.kind === "direct") {
    const end = streamStart + declaration.length;
    const endStream = findPdfEndStreamAfter(raw, end);
    return endStream === undefined ? undefined : { end, endStream };
  }
  const candidates = declaration?.kind === "indirect"
    ? scalarObjects.get(pdfObjectKey(declaration.num, declaration.generation)) ?? []
    : [];
  let best: {
    readonly end: number;
    readonly endStream: number;
    readonly scalarCandidateStart: number;
  } | undefined;
  for (const candidate of candidates) {
    budget.checks += 1;
    if (budget.checks > PDF_DOCUMENT_MAX_OBJECT_MARKERS) {
      memIngFail(
        "MEMING_UNREADABLE_SOURCE",
        `PDF requires more than ${PDF_DOCUMENT_MAX_OBJECT_MARKERS} indirect-length candidate checks; ` +
          "refused before repeated references could amplify parser work.",
        { maxCandidateChecks: PDF_DOCUMENT_MAX_OBJECT_MARKERS }
      );
    }
    if (excludedScalarCandidates.has(candidate.start)) continue;
    if (sourcePositionInSpans(candidate.start, knownStreamSpans)) continue;
    const length = candidate.value;
    if (!Number.isSafeInteger(length) || length < 0) continue;
    const end = streamStart + length;
    const endStream = findPdfEndStreamAfter(raw, end);
    if (endStream === undefined) continue;
    const claimedSpanEnd = endStream + "endstream".length;
    if (candidate.start >= streamStart && candidate.start < claimedSpanEnd) continue;
    // Incremental PDFs may redefine an object number; physical later-object-wins matches the main scan.
    if (best === undefined || candidate.start > best.scalarCandidateStart) {
      best = { end, endStream, scalarCandidateStart: candidate.start };
    }
  }
  return best === undefined
    ? undefined
    : { end: best.end, endStream: best.endStream, scalarCandidateStart: best.scalarCandidateStart };
}

function orderedSourceSpans(spans: readonly PdfSourceSpan[]): readonly PdfSourceSpan[] {
  return [...spans]
    .filter((span) => span.start >= 0 && span.end > span.start)
    .sort((left, right) => left.start - right.start || left.end - right.end);
}

/**
 * Find the end of one balanced dictionary while ignoring delimiter-like bytes in lexical values.
 * A structural trailer dictionary cannot cross into an indirect object; encountering such a span
 * makes the candidate non-structural instead of letting object/stream bytes impersonate file syntax.
 */
function balancedPdfDictionaryEnd(
  source: string,
  start: number,
  spans: readonly PdfSourceSpan[],
  initialSpanIndex: number
): number | undefined {
  let cursor = start;
  let depth = 0;
  let spanIndex = initialSpanIndex;
  while (cursor < source.length) {
    while (spanIndex < spans.length && (spans[spanIndex]?.end ?? 0) <= cursor) spanIndex += 1;
    const span = spans[spanIndex];
    const char = source[cursor] ?? "";
    const next = source[cursor + 1] ?? "";
    // Lexical constructs take precedence over a scanner span whose marker text was inside them.
    if (char === "%") {
      cursor = skipPdfComment(source, cursor);
      continue;
    }
    if (char === "(") {
      cursor = skipPdfLiteralString(source, cursor);
      continue;
    }
    if (char === "<" && next !== "<") {
      cursor = skipPdfHexString(source, cursor);
      continue;
    }
    if (span !== undefined && cursor >= span.start && cursor < span.end) return undefined;
    if (char === "<" && next === "<") {
      depth += 1;
      cursor += 2;
      continue;
    }
    if (char === ">" && next === ">") {
      depth -= 1;
      cursor += 2;
      if (depth === 0) return cursor;
      continue;
    }
    cursor += 1;
  }
  return undefined;
}

/** Locate classic trailer dictionaries only in file-level syntax, never inside indirect objects. */
function classicTrailerDeclaresEncryption(raw: string, objectSpans: readonly PdfSourceSpan[]): boolean {
  const spans = orderedSourceSpans(objectSpans);
  let spanIndex = 0;
  let cursor = 0;
  while (cursor < raw.length) {
    while (spanIndex < spans.length && (spans[spanIndex]?.end ?? 0) <= cursor) spanIndex += 1;
    const span = spans[spanIndex];
    const char = raw[cursor] ?? "";
    const next = raw[cursor + 1] ?? "";

    // Skip lexical values before consulting spans so fake object markers inside them cannot hide a
    // later real trailer. Real indirect objects begin on an ordinary numeric token and are skipped.
    if (char === "%") {
      cursor = skipPdfComment(raw, cursor);
      continue;
    }
    if (char === "(") {
      cursor = skipPdfLiteralString(raw, cursor);
      continue;
    }
    if (char === "<" && next !== "<") {
      cursor = skipPdfHexString(raw, cursor);
      continue;
    }
    if (span !== undefined && cursor >= span.start && cursor < span.end) {
      cursor = span.end;
      spanIndex += 1;
      continue;
    }
    if (isPdfWhitespace(char)) {
      cursor += 1;
      continue;
    }
    if (char === "/") {
      cursor = skipPdfName(raw, cursor);
      continue;
    }
    if (isPdfDelimiter(char)) {
      cursor += char === next && (char === "<" || char === ">") ? 2 : 1;
      continue;
    }

    const tokenStart = cursor;
    while (
      cursor < raw.length &&
      !isPdfWhitespace(raw[cursor] ?? "") &&
      !isPdfDelimiter(raw[cursor] ?? "")
    ) cursor += 1;
    if (raw.slice(tokenStart, cursor) !== "trailer") continue;

    const dictionaryStart = skipPdfWhitespaceAndComments(raw, cursor);
    while (spanIndex < spans.length && (spans[spanIndex]?.end ?? 0) <= dictionaryStart) spanIndex += 1;
    const candidateSpan = spans[spanIndex];
    if (
      candidateSpan !== undefined &&
      dictionaryStart >= candidateSpan.start &&
      dictionaryStart < candidateSpan.end
    ) {
      cursor = candidateSpan.end;
      spanIndex += 1;
      continue;
    }
    if (raw.slice(dictionaryStart, dictionaryStart + 2) !== "<<") {
      cursor = Math.max(cursor, dictionaryStart);
      continue;
    }
    const dictionaryEnd = balancedPdfDictionaryEnd(raw, dictionaryStart, spans, spanIndex);
    if (dictionaryEnd === undefined) {
      cursor = dictionaryStart + 2;
      continue;
    }
    if (declaresEncryption(topLevelPdfDictionaryEntries(raw.slice(dictionaryStart, dictionaryEnd)))) {
      return true;
    }
    cursor = dictionaryEnd;
  }
  return false;
}

/**
 * True when a structural trailer/xref dictionary declares encryption.
 *
 * Content streams are arbitrary bytes and may legitimately display the literal word `/Encrypt`.
 * Scanning the complete file therefore rejects valid PDFs. Object dictionaries cover xref streams;
 * the small balanced scanner below covers ordinary trailer dictionaries without a fixed lookahead.
 */
export function isEncryptedPdf(raw: string, objects: ReadonlyMap<number, PdfObject>): boolean {
  for (const object of objects.values()) {
    const entries = topLevelPdfDictionaryEntries(object.dict);
    const isCrossReferenceStream = entries.some((entry) =>
      entry.key === "/Type" && entry.value.length === 1 && entry.value[0] === "/XRef"
    );
    if (isCrossReferenceStream && declaresEncryption(entries)) return true;
  }
  return classicTrailerDeclaresEncryption(raw, PDF_OBJECT_SOURCE_SPANS.get(objects) ?? []);
}

/** Scan every `N G obj` in the file. Later generations of the same number overwrite earlier ones. */
export function scanPdfObjects(bytes: Uint8Array): Map<number, PdfObject> {
  assertPdfSourceSize(bytes, PDF_DOCUMENT_MAX_SOURCE_BYTES);
  return scanPdfObjectsFromRaw(bytes, latin1(bytes)).objects;
}

const PDF_STREAM_RESOLUTION_MAX_PASSES = 16;

function scanPdfObjectsFromRaw(bytes: Uint8Array, raw: string): PdfObjectScanResult {
  const scalarObjects = indexPdfScalarObjectCandidates(raw);
  const excludedScalarCandidates = new Set<number>();
  for (let pass = 1; pass <= PDF_STREAM_RESOLUTION_MAX_PASSES; pass += 1) {
    const result = scanPdfObjectsPass(bytes, raw, scalarObjects, excludedScalarCandidates);
    const invalidCandidates = [...result.chosenScalarCandidateStarts].filter(
      (start) => !result.topLevelObjectStarts.has(start)
    );
    if (invalidCandidates.length === 0) {
      PDF_OBJECT_SOURCE_SPANS.set(result.objects, result.spans);
      return { objects: result.objects, spans: result.spans };
    }
    // Unwind one dependency at a time, from the furthest-future provisional definition. Excluding
    // every miss together can discard a real forward length merely swallowed by another bad choice.
    excludedScalarCandidates.add(Math.max(...invalidCandidates));
  }
  memIngFail(
    "MEMING_UNREADABLE_SOURCE",
    `PDF indirect stream lengths remain ambiguous after ${PDF_STREAM_RESOLUTION_MAX_PASSES} bounded passes; ` +
      "refused instead of trusting object-like bytes inside a stream.",
    { maxResolutionPasses: PDF_STREAM_RESOLUTION_MAX_PASSES }
  );
}

function scanPdfObjectsPass(
  bytes: Uint8Array,
  raw: string,
  scalarObjects: ReadonlyMap<string, readonly PdfScalarObjectCandidate[]>,
  excludedScalarCandidates: ReadonlySet<number>
): PdfObjectScanPassResult {
  const objects = new Map<number, PdfObject>();
  const spans: PdfSourceSpan[] = [];
  const streamSpans: PdfSourceSpan[] = [];
  const topLevelObjectStarts = new Set<number>();
  const chosenScalarCandidateStarts = new Set<number>();
  const scalarResolutionBudget: PdfScalarResolutionBudget = { checks: 0 };
  let markers = 0;
  let searchStart = 0;
  for (
    let header = findNextPdfObjectHeader(raw, searchStart);
    header !== undefined;
    header = findNextPdfObjectHeader(raw, searchStart)
  ) {
    topLevelObjectStarts.add(header.start);
    markers += 1;
    if (markers > PDF_DOCUMENT_MAX_OBJECT_MARKERS) {
      memIngFail(
        "MEMING_UNREADABLE_SOURCE",
        `PDF contains more than ${PDF_DOCUMENT_MAX_OBJECT_MARKERS} object markers; refused before unbounded scanning.`,
        { maxObjectMarkers: PDF_DOCUMENT_MAX_OBJECT_MARKERS }
      );
    }
    const num = header.num;
    if (!objects.has(num) && objects.size >= PDF_DOCUMENT_MAX_OBJECTS) {
      memIngFail(
        "MEMING_UNREADABLE_SOURCE",
        `PDF declares more than ${PDF_DOCUMENT_MAX_OBJECTS} indirect objects; refused before unbounded parser growth.`,
        { maxObjects: PDF_DOCUMENT_MAX_OBJECTS }
      );
    }
    const bodyStart = header.end;
    const boundary = findFirstPdfBareKeyword(raw, bodyStart, ["stream", "endobj"]);
    const endObj = boundary?.value === "endobj" ? boundary.start : -1;
    const streamKeyword = boundary?.value === "stream" ? boundary.start : -1;
    const hasStream = streamKeyword >= 0;
    if (!hasStream) {
      objects.set(num, { num, dict: raw.slice(bodyStart, endObj < 0 ? raw.length : endObj) });
      // Do not re-scan fake `N G obj` tokens inside this object's dictionary/body.
      const objectEnd = endObj < 0 ? raw.length : endObj + "endobj".length;
      spans.push({ start: header.start, end: objectEnd });
      searchStart = objectEnd;
      continue;
    }
    const dict = raw.slice(bodyStart, streamKeyword);
    let start = streamKeyword + "stream".length;
    if (raw[start] === "\r") {
      start += 1;
    }
    if (raw[start] === "\n") {
      start += 1;
    }
    const resolved = resolvePdfStreamEnd(
      raw,
      start,
      pdfStreamLengthDeclaration(dict),
      scalarObjects,
      streamSpans,
      excludedScalarCandidates,
      scalarResolutionBudget
    );
    if (resolved?.scalarCandidateStart !== undefined) {
      chosenScalarCandidateStarts.add(resolved.scalarCandidateStart);
    }
    let end = resolved?.end ?? -1;
    let endStream = resolved?.endStream ?? -1;
    // Missing or unusable length metadata falls back to the marker for compatibility with damaged PDFs.
    if (end < 0 || endStream < 0) {
      endStream = raw.indexOf("endstream", start);
      end = endStream;
    }
    if (end < 0 || endStream < 0) {
      spans.push({ start: header.start, end: raw.length });
      searchStart = raw.length;
      continue;
    }
    objects.set(num, { num, dict, stream: bytes.subarray(start, end) });
    streamSpans.push({ start, end });
    const closingEndObj = findFirstPdfBareKeyword(
      raw,
      endStream + "endstream".length,
      ["endobj"]
    )?.start ?? -1;
    const objectEnd = closingEndObj < 0
      ? endStream + "endstream".length
      : closingEndObj + "endobj".length;
    spans.push({ start: header.start, end: objectEnd });
    searchStart = objectEnd;
  }
  return { objects, spans, streamSpans, topLevelObjectStarts, chosenScalarCandidateStarts };
}

/** Decode one object's stream. Returns `undefined` when the filter chain is not supported. */
export function decodePdfStream(object: PdfObject, context?: PdfDecodeContext): Uint8Array | undefined {
  if (context?.cache.has(object)) {
    return context.cache.get(object) ?? undefined;
  }
  if (object.stream === undefined) {
    context?.cache.set(object, null);
    return undefined;
  }
  const filters = pdfStreamFilterChain(object.dict);
  let decoded: Uint8Array | undefined = filters === undefined || filters.length > PDF_STREAM_MAX_FILTERS ? undefined : object.stream;
  for (const [index, filter] of (filters ?? []).entries()) {
    if (decoded === undefined) break;
    decoded = decodePdfFilter(object, filter, decoded, context);
    // What one filter hands to the next costs memory and time too, so it counts for the document's budget.
    if (decoded !== undefined && context !== undefined && index < filters!.length - 1) context.decompressedBytes += decoded.byteLength;
  }
  if (decoded === undefined) {
    context?.cache.set(object, null);
    return undefined;
  }
  return accountDecodedStream(object, decoded, context);
}

/** The most filters of one stream that are followed; a producer writes one or two. */
const PDF_STREAM_MAX_FILTERS = 4;

/** Undo one filter within the document's budget. `undefined` for an unsupported filter and for a damaged stream. */
function decodePdfFilter(object: PdfObject, filter: string, bytes: Uint8Array, context: PdfDecodeContext | undefined): Uint8Array | undefined {
  if (filter !== "/FlateDecode" && filter !== "/ASCII85Decode" && filter !== "/ASCIIHexDecode") return undefined;
  const remaining = context === undefined
    ? PDF_STREAM_MAX_DECOMPRESSED_BYTES
    : context.maxDecompressedBytes - context.decompressedBytes;
  if (remaining <= 0) {
    refuseDecompressionBudget(object, context?.maxDecompressedBytes ?? PDF_STREAM_MAX_DECOMPRESSED_BYTES);
  }
  const maxOutputLength = Math.min(PDF_STREAM_MAX_DECOMPRESSED_BYTES, remaining);
  if (filter !== "/FlateDecode") {
    const decoded = filter === "/ASCII85Decode" ? decodeAscii85(bytes, maxOutputLength) : decodeAsciiHex(bytes, maxOutputLength);
    return decoded === "too long" ? refuseDecompressionBudget(object, maxOutputLength) : decoded;
  }
  try {
    return new Uint8Array(inflateSync(Buffer.from(bytes), { maxOutputLength }));
  } catch (error) {
    if (isOutputLimitError(error)) {
      refuseDecompressionBudget(object, maxOutputLength);
    }
    // A truncated or mis-lengthed stream. Skipping it loses one page; guessing corrupts all of them.
    return undefined;
  }
}

/** The six characters PDF calls white space: both ASCII filters skip them. */
function isPdfWhiteSpace(byte: number): boolean {
  return byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09 || byte === 0x0c || byte === 0x00;
}

/**
 * `ASCII85Decode`: each five characters from `!` to `u` are four bytes, `z` is four zero bytes, and `~>` ends the data.
 * A last group of n characters is n - 1 bytes. `undefined` when the text is not that.
 */
function decodeAscii85(text: Uint8Array, maxOutputLength: number): Uint8Array | "too long" | undefined {
  const out = Buffer.alloc(Math.min(maxOutputLength, text.byteLength * 4));
  let length = 0;
  let group = 0;
  let digits = 0;
  // Some producers write the `<~` that begins the text elsewhere.
  let at = 0;
  while (at < text.byteLength && isPdfWhiteSpace(text[at]!)) at += 1;
  if (text[at] === 0x3c && text[at + 1] === 0x7e) at += 2;
  for (; at < text.byteLength; at += 1) {
    const byte = text[at]!;
    if (isPdfWhiteSpace(byte)) continue;
    if (byte === 0x7e) {
      // Only `~>` ends the text, or a `~` that is its last character: one in the middle is damage, not the end of a page.
      let next = at + 1;
      while (next < text.byteLength && isPdfWhiteSpace(text[next]!)) next += 1;
      if (next < text.byteLength && text[next] !== 0x3e) return undefined;
      break;
    }
    if (byte === 0x7a && digits === 0) {
      if (length + 4 > maxOutputLength) return "too long";
      length += 4;
      continue;
    }
    if (byte < 0x21 || byte > 0x75) return undefined;
    group = group * 85 + (byte - 0x21);
    digits += 1;
    if (digits === 5) {
      if (group > 0xffff_ffff) return undefined;
      if (length + 4 > maxOutputLength) return "too long";
      out.writeUInt32BE(group, length);
      length += 4;
      group = 0;
      digits = 0;
    }
  }
  if (digits === 1) return undefined;
  if (digits > 1) {
    for (let missing = digits; missing < 5; missing += 1) group = group * 85 + 84;
    if (group > 0xffff_ffff) return undefined;
    if (length + digits - 1 > maxOutputLength) return "too long";
    for (let i = 0; i < digits - 1; i += 1) out[length + i] = Math.floor(group / 256 ** (3 - i)) % 256;
    length += digits - 1;
  }
  return new Uint8Array(out.subarray(0, length));
}

/** `ASCIIHexDecode`: two hexadecimal digits are one byte, `>` ends the data, and a last digit alone is followed by a 0. */
function decodeAsciiHex(text: Uint8Array, maxOutputLength: number): Uint8Array | "too long" | undefined {
  const out = Buffer.alloc(Math.min(maxOutputLength, Math.ceil(text.byteLength / 2)));
  let length = 0;
  let high = -1;
  for (const byte of text) {
    if (isPdfWhiteSpace(byte)) continue;
    if (byte === 0x3e) break;
    const lower = byte | 0x20;
    const digit = byte >= 0x30 && byte <= 0x39 ? byte - 0x30 : lower >= 0x61 && lower <= 0x66 ? lower - 0x57 : -1;
    if (digit < 0) return undefined;
    if (length >= maxOutputLength) return "too long";
    if (high < 0) {
      high = digit;
    } else {
      out[length] = high * 16 + digit;
      length += 1;
      high = -1;
    }
  }
  if (high >= 0) {
    out[length] = high * 16;
    length += 1;
  }
  return new Uint8Array(out.subarray(0, length));
}

/** `[]` means no `/Filter`; `undefined` means malformed, duplicated, or unsupported syntax. */
function pdfStreamFilterChain(dictionary: string): readonly string[] | undefined {
  const entries = topLevelPdfDictionaryEntries(dictionary).filter((entry) => entry.key === "/Filter");
  if (entries.length === 0) return [];
  if (entries.length !== 1) return undefined;
  const value = entries[0]?.value ?? [];
  if (value.length === 1 && value[0]?.startsWith("/")) return [value[0]];
  if (value[0] !== "[" || value[value.length - 1] !== "]") return undefined;
  const names = value.slice(1, -1);
  return names.length > 0 && names.every((name) => name.startsWith("/")) ? names : undefined;
}

function accountDecodedStream(
  object: PdfObject,
  decoded: Uint8Array,
  context: PdfDecodeContext | undefined
): Uint8Array {
  if (decoded.byteLength > PDF_STREAM_MAX_DECOMPRESSED_BYTES) {
    refuseDecompressionBudget(object, PDF_STREAM_MAX_DECOMPRESSED_BYTES);
  }
  if (
    context !== undefined &&
    decoded.byteLength > context.maxDecompressedBytes - context.decompressedBytes
  ) {
    refuseDecompressionBudget(object, context.maxDecompressedBytes);
  }
  if (context !== undefined) {
    context.decompressedBytes += decoded.byteLength;
    context.cache.set(object, decoded);
  }
  return decoded;
}

function isOutputLimitError(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    "code" in error && (error as { readonly code?: unknown }).code === "ERR_BUFFER_TOO_LARGE";
}

function refuseDecompressionBudget(object: PdfObject, maxBytes: number): never {
  memIngFail(
    "MEMING_UNREADABLE_SOURCE",
    `PDF object ${object.num} exceeds the bounded decompression budget (${maxBytes} bytes). ` +
      "Refused before a compressed stream could expand without limit.",
    { object: object.num, maxDecompressedBytes: maxBytes }
  );
}

/**
 * Expand PDF 1.5+ object streams (`/Type /ObjStm`) into ordinary objects.
 *
 * Without this the page tree of any modern PDF is invisible: producers routinely pack the catalog,
 * the `/Pages` node and every page dictionary into a compressed object stream, leaving only the
 * content streams as free-standing objects. A parser that skips this step finds no pages and then
 * "recovers" by concatenating streams in file order — which is how PDF text extractors silently
 * report pages out of order.
 */
export function expandObjectStreams(
  objects: Map<number, PdfObject>,
  context: PdfDecodeContext = createPdfDecodeContext()
): void {
  for (const object of [...objects.values()]) {
    const entries = topLevelPdfDictionaryEntries(object.dict);
    if (pdfDictionaryNameFromEntries(entries, "/Type") !== "ObjStm") {
      continue;
    }
    const decoded = decodePdfStream(object, context);
    if (decoded === undefined) {
      continue;
    }
    const count = pdfDictionaryIntegerFromEntries(entries, "/N") ?? 0;
    const first = pdfDictionaryIntegerFromEntries(entries, "/First") ?? 0;
    if (count <= 0 || first <= 0) {
      continue;
    }
    if (count > PDF_OBJECT_STREAM_MAX_OBJECTS) {
      memIngFail(
        "MEMING_UNREADABLE_SOURCE",
        `PDF object stream ${object.num} declares ${count} objects, above the ${PDF_OBJECT_STREAM_MAX_OBJECTS} limit.`,
        { object: object.num, count, maxObjects: PDF_OBJECT_STREAM_MAX_OBJECTS }
      );
    }
    const text = latin1(decoded);
    if (first > text.length) {
      continue;
    }
    const pairs = objectStreamHeaderNumbers(text, first, count);
    const available = Math.floor(pairs.length / 2);
    for (let index = 0; index < Math.min(count, available); index += 1) {
      const num = pairs[index * 2];
      const offset = pairs[index * 2 + 1];
      if (num === undefined || offset === undefined || !Number.isFinite(num) || !Number.isFinite(offset)) {
        continue;
      }
      const nextOffset = pairs[index * 2 + 3];
      const end = nextOffset === undefined ? text.length : first + nextOffset;
      // A free-standing object of the same number is a later incremental update; do not overwrite it.
      if (!objects.has(num)) {
        if (objects.size >= PDF_DOCUMENT_MAX_OBJECTS) {
          memIngFail(
            "MEMING_UNREADABLE_SOURCE",
            `PDF expands beyond ${PDF_DOCUMENT_MAX_OBJECTS} indirect objects; refused before unbounded parser growth.`,
            { maxObjects: PDF_DOCUMENT_MAX_OBJECTS }
          );
        }
        objects.set(num, { num, dict: text.slice(first + offset, end) });
      }
    }
  }
}

/** Parse at most `2 * count` header integers without materializing millions of split substrings. */
function objectStreamHeaderNumbers(text: string, first: number, count: number): number[] {
  const values: number[] = [];
  const number = /\d+/g;
  const maxValues = count * 2;
  for (let match = number.exec(text); match !== null && values.length < maxValues; match = number.exec(text)) {
    if (match.index >= first) break;
    values.push(Number(match[0]));
  }
  return values;
}

/** Direct indirect-reference elements from a tokenized PDF array, in declared order. */
function indirectReferencesFromArrayTokens(
  tokens: readonly string[],
  maxRefs: number = PDF_DOCUMENT_MAX_OBJECTS
): number[] | undefined {
  if (tokens[0] !== "[" || tokens[tokens.length - 1] !== "]") return undefined;
  const refs: number[] = [];
  for (let cursor = 1; cursor < tokens.length - 1; cursor += 3) {
    const reference = indirectReferenceFromTokens(tokens.slice(cursor, cursor + 3));
    if (reference === undefined) return undefined;
    if (refs.length >= maxRefs) {
      memIngFail(
        "MEMING_UNREADABLE_SOURCE",
        `PDF dictionary contains more than ${maxRefs} indirect references; refused before unbounded expansion.`,
        { maxReferences: maxRefs }
      );
    }
    refs.push(reference);
  }
  return refs;
}

function indirectReferencesFromDictionaryValue(
  tokens: readonly string[],
  maxRefs: number
): number[] | undefined {
  const reference = indirectReferenceFromTokens(tokens);
  return reference === undefined
    ? indirectReferencesFromArrayTokens(tokens, maxRefs)
    : [reference];
}

function indirectReferenceFromTokens(tokens: readonly string[]): number | undefined {
  if (
    tokens.length !== 3 ||
    !/^\d+$/u.test(tokens[0] ?? "") ||
    !/^\d+$/u.test(tokens[1] ?? "") ||
    tokens[2] !== "R"
  ) return undefined;
  const value = Number(tokens[0]);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Resolve one top-level dictionary name value after PDF `#xx` name decoding. */
export function pdfDictionaryNameValue(dictionary: string, key: string): string | undefined {
  const normalizedKey = key.startsWith("/") ? key : `/${key}`;
  return pdfDictionaryNameFromEntries(topLevelPdfDictionaryEntries(dictionary), normalizedKey);
}

/** Resolve one top-level indirect reference without matching nested dictionaries or string contents. */
export function pdfDictionaryIndirectReference(
  dictionary: string,
  key: string
): number | undefined {
  const normalizedKey = key.startsWith("/") ? key : `/${key}`;
  const entry = topLevelPdfDictionaryEntries(dictionary).find(
    (candidate) => candidate.key === normalizedKey
  );
  return entry === undefined ? undefined : indirectReferenceFromTokens(entry.value);
}

function dictionaryTokensForValue(
  value: readonly string[],
  objects: ReadonlyMap<number, PdfObject>
): readonly string[] | undefined {
  if (value[0] === "<<") return value;
  const reference = indirectReferenceFromTokens(value);
  const dictionary = reference === undefined ? undefined : objects.get(reference)?.dict;
  return dictionary === undefined ? undefined : pdfDictionaryTokens(dictionary);
}

/** Resolve the inheritable page `/Resources /Font` dictionary without interpreting page content. */
function pageFontResources(
  dictionary: string,
  objects: ReadonlyMap<number, PdfObject>
): ReadonlyMap<string, number> | undefined {
  const resources = topLevelPdfDictionaryEntries(dictionary).find((entry) => entry.key === "/Resources");
  if (resources === undefined) return undefined;
  const resourceTokens = dictionaryTokensForValue(resources.value, objects);
  if (resourceTokens === undefined) return new Map();
  const fonts = topLevelPdfDictionaryEntriesFromTokens(resourceTokens).find((entry) => entry.key === "/Font");
  if (fonts === undefined) return new Map();
  const fontTokens = dictionaryTokensForValue(fonts.value, objects);
  if (fontTokens === undefined) return new Map();

  const resolved = new Map<string, number>();
  for (const entry of topLevelPdfDictionaryEntriesFromTokens(fontTokens)) {
    const reference = indirectReferenceFromTokens(entry.value);
    if (!entry.key.startsWith("/") || reference === undefined) continue;
    if (!resolved.has(entry.key) && resolved.size >= PDF_PAGE_MAX_FONT_RESOURCES) {
      memIngFail(
        "MEMING_UNREADABLE_SOURCE",
        `PDF page resources declare more than ${PDF_PAGE_MAX_FONT_RESOURCES} fonts; refused before unbounded font-map growth.`,
        { maxFontResources: PDF_PAGE_MAX_FONT_RESOURCES }
      );
    }
    resolved.set(entry.key.slice(1), reference);
  }
  return resolved;
}

/** Ordered content-stream object numbers and a map from font resource names to indirect object numbers. */
export interface PdfPageDescriptor {
  readonly contents: readonly number[];
  readonly fonts: ReadonlyMap<string, number>;
}

/**
 * Content-stream object numbers and inherited font resources for every page, in READING order.
 *
 * Walks `/Root -> /Pages -> /Kids`, which is the only structure in a PDF that defines page order.
 * A cycle in the tree (malformed, or hostile) is bounded by a visited set rather than recursing
 * until the stack dies.
 */
export function pdfPageDescriptors(objects: Map<number, PdfObject>): PdfPageDescriptor[] {
  const catalog = [...objects.values()].find(
    (object) => pdfDictionaryNameValue(object.dict, "Type") === "Catalog"
  );
  const rootRef = catalog === undefined
    ? undefined
    : pdfDictionaryIndirectReference(catalog.dict, "Pages");
  if (rootRef === undefined) {
    return [];
  }
  const pages: PdfPageDescriptor[] = [];
  const visited = new Set<number>();
  const pending: Array<{ readonly num: number; readonly inheritedFonts: ReadonlyMap<string, number> }> = [
    { num: rootRef, inheritedFonts: new Map() }
  ];
  while (pending.length > 0) {
    const current = pending.pop() as { readonly num: number; readonly inheritedFonts: ReadonlyMap<string, number> };
    const num = current.num;
    if (visited.has(num)) continue;
    visited.add(num);
    const node = objects.get(num);
    if (node === undefined) continue;
    const fonts = pageFontResources(node.dict, objects) ?? current.inheritedFonts;
    const entries = topLevelPdfDictionaryEntries(node.dict);
    const typeName = pdfDictionaryNameFromEntries(entries, "/Type");
    if (typeName === "Pages") {
      const kids = entries.find((entry) => entry.key === "/Kids");
      const refs = kids === undefined ? undefined : indirectReferencesFromArrayTokens(kids.value);
      if (refs === undefined) continue;
      // LIFO traversal: reverse insertion preserves the source's declared left-to-right page order.
      for (let index = refs.length - 1; index >= 0; index -= 1) {
        const ref = refs[index];
        if (ref !== undefined) pending.push({ num: ref, inheritedFonts: fonts });
      }
      continue;
    }
    if (typeName !== "Page") continue;
    if (pages.length >= PDF_DOCUMENT_MAX_PAGES) {
      memIngFail(
        "MEMING_UNREADABLE_SOURCE",
        `PDF contains more than ${PDF_DOCUMENT_MAX_PAGES} pages; refused before unbounded page traversal.`,
        { maxPages: PDF_DOCUMENT_MAX_PAGES }
      );
    }
    const contents = entries.find((entry) => entry.key === "/Contents");
    pages.push({
      contents: contents === undefined
        ? []
        : indirectReferencesFromDictionaryValue(contents.value, PDF_PAGE_MAX_CONTENT_STREAMS) ?? [],
      fonts
    });
  }
  return pages;
}

/** Backward-compatible content-only view of {@link pdfPageDescriptors}. */
export function pdfPageContents(objects: Map<number, PdfObject>): number[][] {
  return pdfPageDescriptors(objects).map((page) => [...page.contents]);
}

/** Read a PDF's bytes, refusing anything this layer cannot honestly decode. */
export function readPdfObjects(
  bytes: Uint8Array,
  context: PdfDecodeContext = createPdfDecodeContext(),
  maxSourceBytes: number = PDF_DOCUMENT_MAX_SOURCE_BYTES
): { objects: Map<number, PdfObject>; pages: number[][]; pageFonts: Array<ReadonlyMap<string, number>> } {
  const sourceLimit = boundedPdfSourceLimit(maxSourceBytes);
  assertPdfSourceSize(bytes, sourceLimit);
  const raw = latin1(bytes);
  if (!raw.startsWith("%PDF-")) {
    memIngFail("MEMING_UNREADABLE_SOURCE", "Not a PDF: the file does not start with %PDF-.", {});
  }
  const { objects } = scanPdfObjectsFromRaw(bytes, raw);
  if (isEncryptedPdf(raw, objects)) {
    memIngFail(
      "MEMING_UNREADABLE_SOURCE",
      "This PDF is encrypted. Decryption is out of scope for a dependency-free extractor, and " +
        "guessing would store noise under a valid provenance chain.",
      {}
    );
  }
  expandObjectStreams(objects, context);
  const descriptors = pdfPageDescriptors(objects);
  return {
    objects,
    pages: descriptors.map((page) => [...page.contents]),
    pageFonts: descriptors.map((page) => page.fonts)
  };
}

function boundedPdfSourceLimit(requested: number): number {
  const finite = Number.isFinite(requested) ? Math.floor(requested) : 0;
  return Math.max(1, Math.min(PDF_DOCUMENT_MAX_SOURCE_BYTES, finite));
}

function assertPdfSourceSize(bytes: Uint8Array, maxSourceBytes: number): void {
  if (bytes.byteLength <= maxSourceBytes) return;
  memIngFail(
    "MEMING_UNREADABLE_SOURCE",
    `PDF source is ${bytes.byteLength} bytes, above the ${maxSourceBytes}-byte parser limit. ` +
      "Refused before allocating a full-file text view.",
    { sourceBytes: bytes.byteLength, maxSourceBytes }
  );
}

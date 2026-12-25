/**
 * ELEMENT-AWARE chunking for JSON and JSONL. A chunk is never a fragment of an object.
 *
 * ## The defect this fixes
 *
 * JSON run through a prose chunker splits on blank lines and sentences — neither of which exists in
 * JSON — so it falls straight to the character cut, and the cut lands wherever the budget runs out:
 * mid-key, mid-string, mid-array. The resulting chunk is not parseable, not readable and not
 * retrievable as the thing it describes. Worse, it is *plausible*: it looks like JSON, so a model
 * reading it will try to use it, and a truncated `"amount": 41` is a wrong number rather than a
 * missing one.
 *
 * ## What this does instead
 *
 * The document is PARSED first, so the split points are real. Then:
 *
 *  - **Root array** → one element per unit, packed up to `targetTokens`, never split across elements.
 *    Each element is emitted from its exact source span, so the chunk text is byte-identical to the
 *    file and stays parseable on its own.
 *  - **Root object** → one top-level KEY per unit, rendered `"key": <value>`, packed the same way.
 *    A breadcrumb of the key names is carried so the chunk says which part of the object it is.
 *  - **JSONL** → one line per element, packed the same way, with the line number carried.
 *  - **An element larger than `maxTokens`** is DESCENDED into: its own children become the units, with
 *    the parent path in the breadcrumb. Only when a leaf scalar alone is too large does a character
 *    cut happen, and it is labelled `hard-cut` like everywhere else.
 *
 * Element boundaries come from a real scanner over the source (`scanTopLevel`), not from
 * `JSON.stringify` of the parsed value, because re-serialising would discard the author's formatting
 * and make `charStart`/`charEnd` meaningless.
 */

import { assembleChunks, type ChunkPiece } from "./chunk-assemble.js";
import { CHARS_PER_TOKEN, estimateTokens } from "./chunk-text.js";
import { memIngFail, type MemoryChunk, type MemoryDocument } from "./types.js";

/** Target packing size and maximum chunk size in estimated tokens for structural JSON chunking. */
export interface JsonChunkConfig {
  /** Token count a chunk is packed toward. */
  readonly targetTokens: number;
  /** Hard maximum tokens per chunk; a longer piece is split. */
  readonly maxTokens: number;
}

/** One structural element and the exact source span it occupies. */
export interface JsonElement {
  /** Verbatim source slice. Parseable on its own for an array element; `"key": value` for an object. */
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** Key name for an object member, or the index for an array element. */
  readonly label: string;
}

/** Split a JSON document (single root value) into element-aware chunks. */
export function chunkJsonDocument(document: MemoryDocument, config: JsonChunkConfig): MemoryChunk[] {
  const text = typeof document.text === "string" ? document.text : "";
  const trimmed = text.trim();
  const offset = text.indexOf(trimmed);
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    memIngFail("MEMING_MALFORMED_STRUCTURE", `Document "${document.id}" was detected as JSON but does not parse${jsonFaultPlace(text.slice(0, offset).replace(/[^\n]/gu, " ") + trimmed)}`, {
      documentId: document.id
    });
  }
  const root = document.title?.trim();
  const breadcrumb = root !== undefined && root.length > 0 ? [root] : [];
  if (typeof parsed !== "object" || parsed === null) {
    // A bare scalar document. There is one element and it is the whole file.
    return assembleChunks(
      document,
      [{ text: trimmed, start: offset, end: offset + trimmed.length, headingPath: breadcrumb, boundary: "element" }],
      "json"
    );
  }
  const elements = scanTopLevel(trimmed, offset);
  const pieces = packElements(elements, breadcrumb, config, trimmed, offset);
  return assembleChunks(document, pieces, "json");
}

/** Split a JSONL document: one JSON value per line, packed without ever splitting a line. */
export function chunkJsonLinesDocument(document: MemoryDocument, config: JsonChunkConfig): MemoryChunk[] {
  const text = typeof document.text === "string" ? document.text : "";
  const root = document.title?.trim();
  const breadcrumb = root !== undefined && root.length > 0 ? [root] : [];
  const elements: JsonElement[] = [];
  let cursor = 0;
  let lineNumber = 0;
  for (const line of text.split("\n")) {
    const start = cursor;
    cursor += line.length + 1;
    lineNumber += 1;
    const body = line.trim();
    if (body.length === 0) {
      continue;
    }
    try {
      JSON.parse(body);
    } catch {
      memIngFail(
        "MEMING_MALFORMED_STRUCTURE",
        `Document "${document.id}" was detected as JSONL but line ${lineNumber} does not parse`,
        { documentId: document.id, line: lineNumber }
      );
    }
    const leading = line.indexOf(body);
    elements.push({ text: body, start: start + leading, end: start + leading + body.length, label: `line ${lineNumber}` });
  }
  if (elements.length === 0) {
    memIngFail("MEMING_MALFORMED_STRUCTURE", `Document "${document.id}" was detected as JSONL but has no parseable lines.`, {
      documentId: document.id
    });
  }
  const pieces = packElements(elements, breadcrumb, config, text, 0);
  return assembleChunks(document, pieces, "jsonl");
}

/**
 * Pack whole elements up to `targetTokens`. An element over `maxTokens` is descended into; a leaf
 * that is still too large is character-cut and labelled `hard-cut`.
 */
function packElements(
  elements: readonly JsonElement[],
  breadcrumb: readonly string[],
  config: JsonChunkConfig,
  source: string,
  sourceOffset: number
): ChunkPiece[] {
  const pieces: ChunkPiece[] = [];
  let buffer: JsonElement[] = [];
  let bufferTokens = 0;

  const flush = (): void => {
    if (buffer.length === 0) {
      return;
    }
    const first = buffer[0] as JsonElement;
    const last = buffer[buffer.length - 1] as JsonElement;
    pieces.push({
      text: buffer.map((element) => element.text).join("\n"),
      start: first.start,
      end: last.end,
      headingPath: breadcrumb,
      boundary: "element",
      tags: buffer.map((element) => element.label)
    });
    buffer = [];
    bufferTokens = 0;
  };

  for (const element of elements) {
    const tokens = estimateTokens(element.text);
    if (tokens > config.maxTokens) {
      flush();
      pieces.push(...descend(element, breadcrumb, config, source, sourceOffset));
      continue;
    }
    if (buffer.length > 0 && bufferTokens + tokens > config.targetTokens) {
      flush();
    }
    buffer.push(element);
    bufferTokens += tokens;
  }
  flush();
  return pieces;
}

/** One oversized element: use ITS children as units, or character-cut a leaf that has none. */
function descend(
  element: JsonElement,
  breadcrumb: readonly string[],
  config: JsonChunkConfig,
  source: string,
  sourceOffset: number
): ChunkPiece[] {
  const path = [...breadcrumb, element.label];
  const body = valueBodyOf(element, source, sourceOffset);
  const children = body === undefined ? [] : scanTopLevel(body.text, body.start);
  if (children.length > 1) {
    return packElements(children, path, config, source, sourceOffset);
  }
  // A leaf — a single huge string or a flat value. There is no structural boundary left, so the cut
  // is a character cut and it is REPORTED as one rather than dressed up as an element.
  const width = config.maxTokens * CHARS_PER_TOKEN;
  const pieces: ChunkPiece[] = [];
  for (let cut = 0; cut < element.text.length; cut += width) {
    const slice = element.text.slice(cut, cut + width);
    pieces.push({
      text: slice,
      start: element.start + cut,
      end: element.start + cut + slice.length,
      headingPath: path,
      boundary: "hard-cut",
      tags: [element.label]
    });
  }
  return pieces;
}

/** For `"key": {...}`, the span of the VALUE, so descending recurses into the object not the label. */
function valueBodyOf(element: JsonElement, source: string, sourceOffset: number): { text: string; start: number } | undefined {
  const relative = element.start - sourceOffset;
  const raw = source.slice(relative, element.end - sourceOffset);
  const colon = raw.indexOf(":");
  const quoteEnd = raw.startsWith('"') ? raw.indexOf('"', 1) : -1;
  if (colon > 0 && quoteEnd > 0 && colon > quoteEnd) {
    return { text: raw.slice(colon + 1), start: element.start + colon + 1 };
  }
  return { text: raw, start: element.start };
}

/**
 * Scan a JSON array or object body and return its TOP-LEVEL members with exact source spans.
 *
 * A depth counter over a string-aware scanner, not a regex: `{"a": "}, {"}` must not be split at the
 * brace inside the string, and a regex cannot know that. Returns an empty list for a scalar.
 */
export function scanTopLevel(source: string, sourceOffset: number): JsonElement[] {
  const open = source.search(/[[{]/);
  if (open === -1) {
    return [];
  }
  const opener = source[open];
  const closer = opener === "[" ? "]" : "}";
  const isArray = opener === "[";
  const elements: JsonElement[] = [];
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let memberStart = -1;
  let index = open;

  for (; index < source.length; index += 1) {
    const ch = source[index] as string;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quoted) {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quoted = false;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
      if (depth === 1 && memberStart === -1) {
        memberStart = index;
      }
      continue;
    }
    if (ch === "[" || ch === "{") {
      depth += 1;
      if (depth === 2 && memberStart === -1) {
        memberStart = index;
      }
      continue;
    }
    if (ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0) {
        pushMember(elements, source, sourceOffset, memberStart, index, isArray);
        break;
      }
      continue;
    }
    if (ch === "," && depth === 1) {
      pushMember(elements, source, sourceOffset, memberStart, index, isArray);
      memberStart = -1;
      continue;
    }
    if (depth === 1 && memberStart === -1 && !/\s/.test(ch)) {
      memberStart = index;
    }
  }
  void closer;
  return elements;
}

/** Record one member span, deriving its label from the key when the container is an object. */
function pushMember(
  elements: JsonElement[],
  source: string,
  sourceOffset: number,
  memberStart: number,
  end: number,
  isArray: boolean
): void {
  if (memberStart === -1) {
    return;
  }
  const raw = source.slice(memberStart, end);
  const text = raw.trim();
  if (text.length === 0) {
    return;
  }
  const leading = raw.indexOf(text);
  const keyMatch = /^"((?:[^"\\]|\\.)*)"\s*:/.exec(text);
  const label = isArray || keyMatch === null ? String(elements.length) : (keyMatch[1] ?? String(elements.length));
  elements.push({
    text,
    start: sourceOffset + memberStart + leading,
    end: sourceOffset + memberStart + leading + text.length,
    label
  });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { jsonFaultPlace } from "../json-fault.js";

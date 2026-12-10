import type { JsonObject, JsonValue } from "./types.js";

/** Configuration for deterministic, path-preserving JSON splitting. Only own fields are read. */
export interface JsonSplitterOptions {
  /** Positive integer limit on compact serialized JSON length (UTF-16 code units); defaults to 2000. */
  readonly maxChunkSize?: number;
  /**
   * Soft flush threshold in [0, maxChunkSize]. When a subtree does not fit, a
   * chunk at this size is flushed before descending. Defaults to
   * Math.min(maxChunkSize, Math.max(50, maxChunkSize - 200)); never weakens the maximum.
   */
  readonly minChunkSize?: number;
  /** Recursively replace arrays with index-keyed objects before splitting; defaults to false. */
  readonly convertLists?: boolean;
}

/** Header-based HTML splitting configuration. Only own fields and own array entries are read. */
export interface HtmlHeaderSplitterOptions {
  /** Unique h1..h6 tags mapped to unique, nonempty metadata keys; tags are case-insensitive. */
  readonly headers: readonly (readonly [string, string])[];
  /** Emit each block-delimited text run separately instead of grouping a section; defaults to false. */
  readonly returnEachElement?: boolean;
}

/** A normalized HTML text chunk with an independent snapshot of its active configured headings. */
export interface HtmlHeaderDocument {
  /** Entity-decoded text, with whitespace collapsed; grouped block runs are separated by two newlines. */
  pageContent: string;
  /** Heading text by configured metadata key, including prototype-sensitive keys as ordinary data. */
  metadata: Record<string, string>;
}

function own<T extends object, K extends keyof T>(object: T, key: K): T[K] | undefined {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

function data<T>(object: Record<string, T>, key: string, value: T): void {
  const descriptor: PropertyDescriptor = Object.create(null) as PropertyDescriptor;
  descriptor.value = value;
  descriptor.enumerable = true;
  descriptor.configurable = true;
  descriptor.writable = true;
  Object.defineProperty(object, key, descriptor);
}

function isObject(value: JsonValue): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Copy only JSON data, never inherited toJSON hooks or inherited array slots.
function copyJson(value: JsonValue, convertLists: boolean, ancestors = new Set<object>()): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object") throw new TypeError("value must contain only finite JSON data");
  if (ancestors.has(value)) throw new TypeError("value must not contain cycles");
  ancestors.add(value);
  let result: JsonValue;
  if (Array.isArray(value)) {
    const array: JsonValue[] = [];
    const object: JsonObject = {};
    for (let index = 0; index < value.length; index++) {
      const item = Object.hasOwn(value, index) ? copyJson(value[index]!, convertLists, ancestors) : null;
      if (convertLists) data(object, String(index), item);
      else array.push(item);
    }
    result = convertLists ? object : array;
  } else {
    const object: JsonObject = {};
    for (const key of Object.keys(value)) data(object, key, copyJson(value[key]!, convertLists, ancestors));
    result = object;
  }
  ancestors.delete(value);
  return result;
}

// Serialize our validated JSON snapshots without consulting inherited toJSON hooks.
// Native stringify is used only for primitives and keys, preserving its escaping rules.
function jsonText(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const entries: string[] = [];
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) entries.push(jsonText(value[index]!));
    return `[${entries.join(",")}]`;
  }
  for (const key of Object.keys(value)) entries.push(`${JSON.stringify(key)}:${jsonText(value[key]!)}`);
  return `{${entries.join(",")}}`;
}

// Persistent insertion copies only the ancestors being changed. Neither source
// subtrees nor already emitted chunks are mutated, even for __proto__ paths.
function withPath(object: JsonObject, path: readonly string[], value: JsonValue, index = 0): JsonObject {
  const result = { ...object };
  const key = path[index]!;
  if (index === path.length - 1) {
    data(result, key, value);
  } else {
    const existing = own(object, key);
    data(result, key, withPath(existing !== undefined && isObject(existing) ? existing : {}, path, value, index + 1));
  }
  return result;
}

/**
 * Split JSON in Object.keys depth-first order, retaining full key paths in every chunk.
 * The bound counts compact JSON output with JSON.stringify escaping, including repeated
 * ancestor keys, punctuation and UTF-16 surrogate pairs (not code points or UTF-8 bytes).
 * Inherited toJSON hooks are ignored during both sizing and splitJsonText serialization.
 * Only one indivisible leaf plus its path may exceed the bound, isolated in its own
 * chunk. Scalars, unconverted arrays and empty containers are indivisible leaves.
 * minChunkSize is a soft subtree-packing preference, not a minimum output size.
 *
 * Scalar and unconverted array roots are represented as { value: input }; converted
 * root arrays become index-keyed objects. An empty object produces [{}]. Inputs are
 * copied without mutation; own enumerable object keys are used, sparse array slots
 * become null, and cycles/nonfinite/non-JSON values are rejected. This is a recursive
 * in-memory splitter for JSON data, not a streaming parser for arbitrary JS objects.
 */
export function splitJson(value: JsonValue, options: JsonSplitterOptions = {}): JsonObject[] {
  const max = own(options, "maxChunkSize") ?? 2000;
  if (!Number.isInteger(max) || max <= 0) throw new RangeError("maxChunkSize must be a positive integer");
  const min = own(options, "minChunkSize") ?? Math.min(max, Math.max(50, max - 200));
  if (!Number.isInteger(min) || min < 0 || min > max) throw new RangeError("minChunkSize must be an integer in [0, maxChunkSize]");
  const convertLists = own(options, "convertLists") ?? false;
  if (typeof convertLists !== "boolean") throw new TypeError("convertLists must be a boolean");
  const copied = copyJson(value, convertLists);
  const root = isObject(copied) ? copied : { value: copied };
  const chunks: JsonObject[] = [];
  let current: JsonObject = {};
  const size = (chunk: JsonObject): number => jsonText(chunk).length;
  const flush = (): void => {
    if (Object.keys(current).length > 0) chunks.push(current);
    current = {};
  };
  const visit = (node: JsonValue, path: string[]): void => {
    let candidate = withPath(current, path, node);
    if (size(candidate) <= max) {
      current = candidate;
      return;
    }
    if (Object.keys(current).length > 0 && size(current) >= min) {
      flush();
      candidate = withPath(current, path, node);
      if (size(candidate) <= max) {
        current = candidate;
        return;
      }
    }
    if (isObject(node) && Object.keys(node).length > 0) {
      for (const key of Object.keys(node)) visit(node[key]!, [...path, key]);
    } else {
      flush();
      current = withPath({}, path, node);
      if (size(current) > max) flush();
    }
  };
  for (const key of Object.keys(root)) visit(root[key]!, [key]);
  flush();
  return chunks.length > 0 ? chunks : [{}];
}

/** Return compact JSON strings for splitJson, with exactly the same sizing, options and root rules. */
export function splitJsonText(value: JsonValue, options: JsonSplitterOptions = {}): string[] {
  return splitJson(value, options).map((chunk) => jsonText(chunk));
}

interface TagToken {
  tag: string;
  closing: boolean;
  selfClosing: boolean;
}

// A deliberately small tokenizer, not an HTML5 tree builder. Attribute quotes
// protect '>'; comments/declarations are skipped, tag names are case-insensitive,
// and raw script/style contents are skipped to their closing tag (or EOF).
function* tokens(html: string): Generator<string | TagToken> {
  let position = 0;
  while (position < html.length) {
    const start = html.indexOf("<", position);
    if (start === -1) {
      yield html.slice(position);
      return;
    }
    if (start > position) yield html.slice(position, start);
    if (html.startsWith("<!--", start)) {
      const end = html.indexOf("-->", start + 4);
      position = end === -1 ? html.length : end + 3;
      continue;
    }
    const prefix = /^<\/?([a-z][a-z0-9:-]*)(?=[\s/>])/iu.exec(html.slice(start));
    const declaration = html.startsWith("<!", start) || html.startsWith("<?", start);
    if (!prefix && !declaration) {
      yield "<";
      position = start + 1;
      continue;
    }
    let end = start + 1;
    let quote = "";
    for (; end < html.length; end++) {
      const char = html[end]!;
      if (quote) {
        if (char === quote) quote = "";
      } else if (char === "\"" || char === "'") {
        quote = char;
      } else if (char === ">") {
        break;
      }
    }
    if (end === html.length) {
      // A recognized but unfinished tag is discarded, rather than rendered as text.
      return;
    }
    position = end + 1;
    if (!prefix) continue;
    const tag = prefix[1]!.toLowerCase();
    const closing = html[start + 1] === "/";
    const selfClosing = !/^h[1-6]$/u.test(tag) && /\/\s*$/u.test(html.slice(start, end));
    if (tag === "script" || tag === "style") {
      if (!closing) {
        const close = new RegExp(`</${tag}(?=[\\s/>])`, "giu");
        close.lastIndex = position;
        const match = close.exec(html);
        // Let the quote-aware scanner consume the entire closing tag on the next iteration.
        position = match ? match.index : html.length;
      }
      continue;
    }
    yield { tag, closing, selfClosing };
  }
}

function decodeEntities(text: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
  return text.replace(/&(#(?:[xX][0-9a-fA-F]+|[0-9]+)|[a-zA-Z]+);/gu, (entity: string, name: string) => {
    if (!name.startsWith("#")) return own(named, name) ?? entity;
    const hex = name[1]?.toLowerCase() === "x";
    const point = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
      ? String.fromCodePoint(point) : "�";
  });
}

const blocks = new Set([
  "html", "body", "address", "article", "aside", "blockquote", "div", "dl", "dt", "dd", "fieldset",
  "figure", "figcaption", "footer", "form", "header", "hr", "h1", "h2", "h3", "h4", "h5", "h6",
  "li", "main", "nav", "ol", "p", "pre", "section", "table", "thead", "tbody", "tfoot", "tr", "td", "th",
  "ul", "details", "summary"
]);

function headerSettings(options: HtmlHeaderSplitterOptions): { labels: Map<string, string>; each: boolean } {
  const headers = own(options, "headers");
  if (!Array.isArray(headers)) throw new TypeError("headers must be an own array of header tuples");
  const labels = new Map<string, string>();
  const keys = new Set<string>();
  for (let index = 0; index < headers.length; index++) {
    const tuple: unknown = Object.hasOwn(headers, index) ? headers[index] : undefined;
    if (!Array.isArray(tuple) || tuple.length !== 2) throw new TypeError("headers must contain own [tag, key] tuples");
    const tag: unknown = Object.hasOwn(tuple, 0) ? tuple[0] : undefined;
    const key: unknown = Object.hasOwn(tuple, 1) ? tuple[1] : undefined;
    if (typeof tag !== "string" || !/^h[1-6]$/iu.test(tag) || typeof key !== "string" || key.length === 0) {
      throw new TypeError("header tuples require an h1..h6 tag and nonempty metadata key");
    }
    const normalized = tag.toLowerCase();
    if (labels.has(normalized) || keys.has(key)) throw new TypeError("header tags and metadata keys must be unique");
    labels.set(normalized, key);
    keys.add(key);
  }
  const each = own(options, "returnEachElement") ?? false;
  if (typeof each !== "boolean") throw new TypeError("returnEachElement must be a boolean");
  return { labels, each };
}

/**
 * Split tolerant HTML text into sections under the active configured h1..h6 chain.
 * A configured heading replaces its level and clears deeper levels; headings are
 * metadata only. Unconfigured headings are ordinary block text. Text before the
 * first heading has empty metadata. Heading-only sections emit nothing.
 *
 * This dependency-free tokenizer is not an HTML5 DOM parser or sanitizer. It handles
 * quoted attributes, comments, case-insensitive tags, missing closing tags and inline
 * markup; a block boundary implicitly ends an unclosed heading. Recognized unfinished
 * tags are discarded. It ignores script/style through their closing tag or EOF, but
 * does not apply CSS visibility, HTML5 tree repair or a full named-entity table.
 * Supported semicolon-terminated entities: amp, lt, gt, quot, apos, nbsp, decimal and
 * hexadecimal numeric references. Unknown entities remain literal; invalid Unicode
 * references become U+FFFD. Decoding happens once per text token, never recursively.
 *
 * Block boundaries delimit text runs; inline markup preserves adjacency and br adds
 * whitespace. returnEachElement emits these runs, not every ancestor's textContent,
 * so nested text is never duplicated. Otherwise runs within a heading section join
 * with two newlines. Whitespace is collapsed, including in headings. Inputs are not
 * mutated, mappings are validated using own entries, and metadata snapshots are independent.
 */
export function splitHtmlByHeaders(html: string, options: HtmlHeaderSplitterOptions): HtmlHeaderDocument[] {
  const { labels, each } = headerSettings(options);
  const result: HtmlHeaderDocument[] = [];
  const active = new Map<number, { key: string; text: string }>();
  let heading: { tag: string; level: number; key: string; text: string } | undefined;
  let text = "";
  let group: HtmlHeaderDocument | undefined;
  const normalize = (value: string): string => value.replace(/\s+/gu, " ").trim();
  const finishHeading = (): void => {
    if (!heading) return;
    active.set(heading.level, { key: heading.key, text: normalize(heading.text) });
    heading = undefined;
  };
  const flush = (): void => {
    const pageContent = normalize(text);
    text = "";
    if (!pageContent) return;
    if (!each && group) {
      group.pageContent += `\n\n${pageContent}`;
    } else {
      const metadata: Record<string, string> = {};
      for (const level of [...active.keys()].sort((a, b) => a - b)) {
        const entry = active.get(level)!;
        data(metadata, entry.key, entry.text);
      }
      group = { pageContent, metadata };
      result.push(group);
    }
  };
  for (const token of tokens(html)) {
    if (typeof token === "string") {
      if (heading) heading.text += decodeEntities(token);
      else text += decodeEntities(token);
      continue;
    }
    const key = labels.get(token.tag);
    if (!token.closing && key !== undefined) {
      finishHeading();
      flush();
      group = undefined;
      const level = Number(token.tag[1]);
      for (const existing of active.keys()) if (existing >= level) active.delete(existing);
      heading = { tag: token.tag, level, key, text: "" };
      if (token.selfClosing) finishHeading();
    } else if (blocks.has(token.tag)) {
      finishHeading();
      flush();
    } else if (token.tag === "br" && !token.closing) {
      if (heading) heading.text += " ";
      else text += " ";
    }
  }
  finishHeading();
  flush();
  return result;
}

/**
 * @module harness-os/deliverables/doc/normalize
 *
 * Turn a loosely-shaped object (a model's JSON, or a caller-supplied draft) into a valid, well-formed,
 * deterministic {@link DocSpec}. The model is capable but not schema-perfect, so this layer is the contract
 * boundary: it coerces types, drops junk, clamps sizes, fills required fields, and guarantees the invariants
 * the renderer relies on — a real title, a non-empty body, well-typed blocks, rectangular tables.
 *
 * The output is deterministic given the same input object (no timestamps, no randomness), so a normalized spec
 * is stable to hash and content-address.
 */

import { capped, factsTitle, normalizeFacts } from "../facts.js";
import type {
  DocBlock,
  DocCalloutTone,
  DocGenerationInput,
  DocListItem,
  DocSpec,
  DocSpecMetadata
} from "./types.js";
import { DOC_SPEC_VERSION } from "./types.js";

/** Clamp bounds — enough to be a real document, capped so a runaway model output stays presentable. */
export const MAX_DOC_BLOCKS = 240;
export const MAX_TABLE_COLS = 20;
export const MAX_TABLE_ROWS = 500;
export const MAX_LIST_ITEMS = 500;
const MAX_LIST_DEPTH = 3;

const CALLOUT_TONES: readonly DocCalloutTone[] = ["info", "note", "success", "warn"];

/** Options for {@link normalizeDocSpec}: the originating input steers carried metadata + title fallback. */
export interface NormalizeDocOptions {
  readonly input?: DocGenerationInput;
  /** Generator identity to stamp into `metadata.generator` when the raw spec carries none. */
  readonly generator?: string;
}

/**
 * Normalize any object into a valid {@link DocSpec}. Never throws for merely-messy input — it repairs. It
 * always produces a spec with a non-empty title and at least one renderable block (synthesizing a lede
 * paragraph from the prompt when the model returned nothing usable), so the renderer always has a real
 * document to typeset.
 */
export function normalizeDocSpec(raw: unknown, options: NormalizeDocOptions = {}): DocSpec {
  const obj = isRecord(raw) ? raw : {};
  const input = options.input;

  const title: string =
    firstNonEmpty(str(obj.title), str(obj.heading), input?.prompt !== undefined ? titleFromPrompt(input.prompt) : undefined) ??
    "Untitled document";
  const subtitle = str(obj.subtitle) ?? str(obj.standfirst) ?? str(obj.tagline);

  const rawBlocks = Array.isArray(obj.blocks) ? obj.blocks : Array.isArray(obj.content) ? obj.content : Array.isArray(obj.sections) ? obj.sections : [];
  const cut: string[] = [];
  const normalized = rawBlocks.map((entry) => normalizeBlock(entry, cut)).filter((block): block is DocBlock => block !== undefined);
  let blocks: DocBlock[] = capped(normalized, MAX_DOC_BLOCKS, "parts of the document", cut);
  if (blocks.length === 0) {
    blocks = [
      { kind: "paragraph", text: subtitle ?? (input?.prompt !== undefined ? `This document covers: ${input.prompt.trim()}.` : "This document has no content yet.") }
    ];
  }

  const metadata = buildMetadata(obj.metadata, input, options.generator);
  // Rows that the reply neither gives nor calls missing got lost on the way. An own draft may hold an empty table.
  if (input !== undefined && normalizeFacts(obj, input).missing === undefined) {
    for (const block of blocks) {
      if (block.kind === "table" && block.rows.length === 0) {
        cut.push(`the rows of ${block.caption !== undefined ? `the table "${block.caption}"` : "a table"} (it came without rows)`);
      }
    }
  }
  const facts = normalizeFacts(obj, input, cut);

  return {
    version: DOC_SPEC_VERSION,
    title: factsTitle(title, facts),
    ...(subtitle !== undefined ? { subtitle } : {}),
    blocks,
    ...(metadata !== undefined ? { metadata } : {}),
    ...facts
  };
}

/** Coerce one loose entry into a well-typed {@link DocBlock}, or drop it (returns undefined) when empty. */
function normalizeBlock(raw: unknown, cut: string[]): DocBlock | undefined {
  // A bare string is a paragraph.
  if (typeof raw === "string") {
    const text = raw.trim();
    return text.length > 0 ? { kind: "paragraph", text } : undefined;
  }
  if (!isRecord(raw)) {
    return undefined;
  }
  const kind = coerceKind(raw);
  switch (kind) {
    case "heading": {
      const text = firstNonEmpty(str(raw.text), str(raw.title), str(raw.heading));
      if (text === undefined) {
        return undefined;
      }
      return { kind: "heading", level: coerceLevel(raw.level ?? raw.depth), text };
    }
    case "list": {
      const items = normalizeListItems(raw.items ?? raw.bullets ?? raw.points, 1, cut);
      if (items.length === 0) {
        return undefined;
      }
      const ordered = raw.ordered === true || str(raw.style) === "ordered" || str(raw.listType) === "ordered";
      return { kind: "list", ...(ordered ? { ordered: true } : {}), items };
    }
    case "table": {
      const table = normalizeTable(raw, cut);
      return table;
    }
    case "quote": {
      const text = firstNonEmpty(str(raw.text), str(raw.quote));
      if (text === undefined) {
        return undefined;
      }
      const attribution = str(raw.attribution ?? raw.cite ?? raw.author);
      return { kind: "quote", text, ...(attribution !== undefined ? { attribution } : {}) };
    }
    case "code": {
      const code = typeof raw.code === "string" ? raw.code : typeof raw.text === "string" ? raw.text : undefined;
      if (code === undefined || code.trim().length === 0) {
        return undefined;
      }
      const language = str(raw.language ?? raw.lang);
      return { kind: "code", ...(language !== undefined ? { language } : {}), code: stripTrailingBlankLines(code) };
    }
    case "callout": {
      const text = firstNonEmpty(str(raw.text), str(raw.body));
      if (text === undefined) {
        return undefined;
      }
      const tone = coerceTone(raw.tone ?? raw.variant);
      const calloutTitle = str(raw.title ?? raw.label);
      return {
        kind: "callout",
        ...(tone !== undefined ? { tone } : {}),
        ...(calloutTitle !== undefined ? { title: calloutTitle } : {}),
        text
      };
    }
    case "paragraph":
    default: {
      const text = firstNonEmpty(str(raw.text), str(raw.body), str(raw.content));
      return text !== undefined ? { kind: "paragraph", text } : undefined;
    }
  }
}

/** Recursively normalize list items, capping depth + count so a deep/wide list can't blow up the render. */
function normalizeListItems(raw: unknown, depth: number, cut: string[]): DocListItem[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const items: DocListItem[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      const text = entry.trim();
      if (text.length > 0) {
        items.push({ text });
      }
      continue;
    }
    if (isRecord(entry)) {
      const text = firstNonEmpty(str(entry.text), str(entry.label), str(entry.content));
      if (text === undefined) {
        continue;
      }
      const nested = entry.items ?? entry.children ?? entry.bullets;
      const children = depth < MAX_LIST_DEPTH ? normalizeListItems(nested, depth + 1, cut) : [];
      if (depth >= MAX_LIST_DEPTH && Array.isArray(nested) && nested.length > 0) {
        cut.push(`the list under "${text}"`);
      }
      items.push({ text, ...(children.length > 0 ? { items: children } : {}) });
    }
  }
  return capped(items, MAX_LIST_ITEMS, "list items", cut);
}

/** Build a rectangular table: derive columns, coerce every cell to a string, pad/truncate ragged rows. */
function normalizeTable(raw: Record<string, unknown>, cut: string[]): DocBlock | undefined {
  const caption = str(raw.caption);
  const where = caption !== undefined ? ` of the table "${caption}"` : " of a table";
  const rawColumns = raw.columns ?? raw.headers ?? raw.header;
  let columns = strArray(rawColumns);
  const rawRows = Array.isArray(raw.rows) ? raw.rows : Array.isArray(raw.data) ? raw.data : [];
  const rows: string[][] = [];
  const cells: unknown[][] = [];
  for (const row of rawRows) {
    if (Array.isArray(row)) {
      cells.push(row);
      rows.push(row.map(cellToString));
    } else if (isRecord(row)) {
      // A row given as an object → order its values by the (derived) column keys.
      if (columns.length === 0) {
        columns = Object.keys(row);
      }
      cells.push(columns.map((col) => row[col]));
      rows.push(columns.map((col) => cellToString(row[col])));
    }
  }
  nameUnreadable(Array.isArray(rawColumns) ? rawColumns : [], `column headings${where}`, cut);
  nameUnreadable(cells.flat(), `cells${where}`, cut);
  if (rows.length === 0 && columns.length === 0) {
    return undefined;
  }
  const given = rows.reduce((most, row) => Math.max(most, row.length), columns.length);
  const width = Math.min(MAX_TABLE_COLS, given);
  if (columns.length === 0) {
    columns = Array.from({ length: width }, (_, i) => `Column ${i + 1}`);
  }
  columns = padRow(columns, width);
  if (given > width) {
    cut.push(`${given - width} of ${given} columns${where}`);
  }
  return {
    kind: "table",
    columns,
    rows: capped(rows, MAX_TABLE_ROWS, `rows${where}`, cut).map((r) => padRow(r, width)),
    ...(caption !== undefined ? { caption } : {})
  };
}

/** Map a loose `kind`/`type` field (with common aliases) onto a {@link DocBlock} discriminant. */
function coerceKind(raw: Record<string, unknown>): DocBlock["kind"] {
  const value = str(raw.kind ?? raw.type ?? raw.block);
  if (value !== undefined) {
    const normalized = value.trim().toLowerCase();
    const alias: Record<string, DocBlock["kind"]> = {
      heading: "heading",
      header: "heading",
      title: "heading",
      section: "heading",
      h1: "heading",
      h2: "heading",
      h3: "heading",
      paragraph: "paragraph",
      text: "paragraph",
      prose: "paragraph",
      body: "paragraph",
      p: "paragraph",
      list: "list",
      bullets: "list",
      "bullet-list": "list",
      ul: "list",
      ol: "list",
      ordered: "list",
      table: "table",
      grid: "table",
      quote: "quote",
      blockquote: "quote",
      callout: "callout",
      note: "callout",
      admonition: "callout",
      aside: "callout",
      code: "code",
      codeblock: "code",
      pre: "code"
    };
    if (normalized in alias) {
      return alias[normalized]!;
    }
  }
  // Structural inference when no usable kind was given.
  if (Array.isArray(raw.items) || Array.isArray(raw.bullets)) return "list";
  if (Array.isArray(raw.rows) || Array.isArray(raw.columns)) return "table";
  if (typeof raw.code === "string") return "code";
  if (typeof raw.level === "number" || typeof raw.depth === "number") return "heading";
  return "paragraph";
}

function coerceLevel(raw: unknown): 1 | 2 | 3 {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number.parseInt(raw.replace(/\D/g, ""), 10) : NaN;
  if (n <= 1) return 1;
  if (n >= 3) return 3;
  return 2;
}

function coerceTone(raw: unknown): DocCalloutTone | undefined {
  const value = str(raw)?.toLowerCase();
  if (value === undefined) {
    return undefined;
  }
  if (CALLOUT_TONES.includes(value as DocCalloutTone)) {
    return value as DocCalloutTone;
  }
  const alias: Record<string, DocCalloutTone> = {
    information: "info",
    tip: "info",
    important: "note",
    warning: "warn",
    caution: "warn",
    danger: "warn",
    risk: "warn",
    ok: "success",
    done: "success"
  };
  return alias[value];
}

function buildMetadata(
  rawMeta: unknown,
  input: DocGenerationInput | undefined,
  generator: string | undefined
): DocSpecMetadata | undefined {
  const meta = isRecord(rawMeta) ? rawMeta : {};
  const prompt = str(meta.prompt) ?? input?.prompt;
  const docType = str(meta.docType ?? meta.type) ?? input?.docType;
  const audience = str(meta.audience) ?? input?.audience;
  const gen = str(meta.generator) ?? generator;
  const result: DocSpecMetadata = {
    ...(prompt !== undefined ? { prompt } : {}),
    ...(docType !== undefined ? { docType } : {}),
    ...(audience !== undefined ? { audience } : {}),
    ...(gen !== undefined ? { generator: gen } : {})
  };
  return Object.keys(result).length > 0 ? result : undefined;
}

function cellToString(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null || value === undefined) return "";
  return "";
}

/** Name the cells that {@link cellToString} leaves empty although they hold something: `{ "text": "Milk" }`, `[1, 2]`. */
function nameUnreadable(cells: readonly unknown[], what: string, cut: string[]): void {
  // What is nested deeper than anybody writes counts as filled, so that a reply cannot use up the stack.
  const holds = (value: unknown, depth = 0): boolean =>
    typeof value === "object" && value !== null ? depth > 50 || Object.values(value).some((entry) => holds(entry, depth + 1)) : value !== undefined && value !== null && value !== "";
  const lost = cells.filter((cell) => typeof cell === "object" && holds(cell)).length;
  if (lost > 0) cut.push(`${lost} of ${cells.length} ${what} (not written as text or a number)`);
}

function padRow(row: readonly string[], width: number): string[] {
  const out = row.slice(0, width);
  while (out.length < width) {
    out.push("");
  }
  return out;
}

function stripTrailingBlankLines(code: string): string {
  return code.replace(/^\n+/, "").replace(/\s+$/, "");
}

function titleFromPrompt(prompt: string): string {
  const cleaned = prompt
    .trim()
    .replace(/^(write|create|draft|produce|generate|compose)\s+(a|an|the)?\s*/i, "")
    .replace(/^(document|doc|report|brief|memo|spec|paper)\s+(about|on|for|covering)?\s*/i, "");
  const firstLine = cleaned.split("\n")[0]!.trim();
  const capped = firstLine.length > 90 ? `${textStart(firstLine, 87)}…` : firstLine;
  return capped.length > 0 ? capped.charAt(0).toUpperCase() + capped.slice(1) : "Untitled document";
}

function strArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map(cellToString).filter((s) => s.length > 0);
}

function str(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function firstNonEmpty(...values: (string | undefined)[]): string | undefined {
  for (const value of values) {
    if (value !== undefined && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
import { textStart } from "../../../society-text-cut.js";

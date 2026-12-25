/**
 * Pure, synchronous, zero-dependency Office Open XML (`.docx`, `.pptx`, `.xlsx`) connector.
 *
 * Uses only Node's built-in `node:zlib` (`inflateRawSync`) with strict zip-bomb caps:
 * - maximum encoded archive bytes
 * - maximum entry count
 * - maximum per-entry uncompressed bytes
 * - maximum total uncompressed bytes
 * - maximum decompression expansion ratio for non-trivial entries
 * - path-traversal rejection on archive entry names
 *
 * Fails closed on generic `.zip` archives, spoofed `PK  ` headers, encrypted/corrupt ZIPs,
 * or empty Office documents.
 */

import { inflateRawSync } from "node:zlib";
import { detectMediaMagic, type DetectedMediaFormat } from "../multimodal/magic-bytes.js";
import { sourceExtensionOf, sourceStemOf } from "./connector-tabular.js";
import type {
  MemoryConnectorDrop,
  MemoryConnectorParse,
  MemoryConnectorSource,
  MemorySourceConnector,
  MemorySourceSegment
} from "./connector-types.js";
import { memIngFail } from "./types.js";

/** Default maximum encoded OOXML source size (64 MiB). */
export const OOXML_MAX_SOURCE_BYTES = 64 * 1024 * 1024;
/** Default maximum ZIP entry count per archive. */
export const OOXML_MAX_ZIP_ENTRIES = 2_048;
/** Default maximum uncompressed bytes for any single ZIP entry (16 MiB). */
export const OOXML_MAX_ENTRY_UNCOMPRESSED_BYTES = 16 * 1024 * 1024;
/** Default maximum total uncompressed bytes extracted across one archive (64 MiB). */
export const OOXML_MAX_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
/** Maximum allowed uncompressed/compressed expansion ratio for entries exceeding 64 KiB uncompressed. */
export const OOXML_MAX_COMPRESSION_RATIO = 100;
const RATIO_CHECK_MIN_UNCOMPRESSED = 64 * 1024;

const OOXML_EXTENSIONS = ["docx", "pptx", "xlsx"] as const;
const OOXML_MEDIA_TYPES = [
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
] as const;

/** Hardened options for {@link ooxmlConnector}, {@link readZipEntries}, and {@link extractOoxmlEmbeddedMedia}. */
export interface OoxmlConnectorOptions {
  readonly maxSourceBytes?: number;
  readonly maxEntries?: number;
  readonly maxEntryUncompressedBytes?: number;
  readonly maxTotalUncompressedBytes?: number;
  readonly maxCompressionRatio?: number;
}

/** One validated, decompressed ZIP archive entry. */
export interface ZipEntry {
  readonly name: string;
  readonly compressionMethod: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly bytes: Uint8Array;
}

/** One embedded binary media item discovered inside `word/media/*`, `ppt/media/*`, or `xl/media/*`. */
export interface OoxmlEmbeddedMedia {
  readonly entryPath: string;
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly detected: DetectedMediaFormat;
}

function boundedPositive(requested: number | undefined, ceiling: number): number {
  if (requested === undefined) return ceiling;
  const finite = Number.isFinite(requested) ? Math.floor(requested) : 0;
  return Math.max(1, Math.min(ceiling, finite));
}

function readUInt16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function readUInt32LE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

function validateZipEntryName(name: string): string {
  if (name.length === 0 || name.includes("\0")) {
    memIngFail("MEMING_UNREADABLE_SOURCE", "ZIP archive contains an empty or NUL-containing entry path.");
  }
  const normalized = name.replace(/\\/g, "/");
  if (normalized.startsWith("/") || normalized.split("/").some((segment) => segment === "..")) {
    memIngFail("MEMING_UNREADABLE_SOURCE", `ZIP archive contains a path-traversal entry "${name}".`, { entry: name });
  }
  return normalized;
}

function findEocdOffset(bytes: Uint8Array): number {
  const minOffset = Math.max(0, bytes.length - 65_557);
  for (let i = bytes.length - 22; i >= minOffset; i -= 1) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      return i;
    }
  }
  return -1;
}

/**
 * Pure, synchronous, zip-bomb-protected ZIP reader built strictly on `node:zlib`.
 * Parses the Central Directory to handle data descriptors safely and validates every
 * entry against size and compression-ratio ceilings BEFORE allocating full buffers.
 */
export function readZipEntries(bytes: Uint8Array, options: OoxmlConnectorOptions = {}): Map<string, ZipEntry> {
  const maxSourceBytes = boundedPositive(options.maxSourceBytes, OOXML_MAX_SOURCE_BYTES);
  const maxEntries = boundedPositive(options.maxEntries, OOXML_MAX_ZIP_ENTRIES);
  const maxEntryBytes = boundedPositive(options.maxEntryUncompressedBytes, OOXML_MAX_ENTRY_UNCOMPRESSED_BYTES);
  const maxTotalBytes = boundedPositive(options.maxTotalUncompressedBytes, OOXML_MAX_TOTAL_UNCOMPRESSED_BYTES);
  const maxRatio = boundedPositive(options.maxCompressionRatio, OOXML_MAX_COMPRESSION_RATIO);

  if (bytes.length > maxSourceBytes) {
    memIngFail(
      "MEMING_UNREADABLE_SOURCE",
      `OOXML archive size (${bytes.length} bytes) exceeds limit (${maxSourceBytes} bytes).`,
      { byteLength: bytes.length, maxSourceBytes }
    );
  }
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    memIngFail("MEMING_UNREADABLE_SOURCE", "Source bytes are not a valid ZIP/OOXML container (missing PK\\x03\\x04 header).");
  }

  const eocdOffset = findEocdOffset(bytes);
  if (eocdOffset < 0) {
    memIngFail("MEMING_UNREADABLE_SOURCE", "Corrupt ZIP/OOXML archive: missing End of Central Directory record.");
  }

  const totalEntries = readUInt16LE(bytes, eocdOffset + 10);
  const cdSize = readUInt32LE(bytes, eocdOffset + 12);
  const cdOffset = readUInt32LE(bytes, eocdOffset + 16);

  if (totalEntries === 0 || totalEntries > maxEntries) {
    memIngFail(
      "MEMING_UNREADABLE_SOURCE",
      `ZIP/OOXML entry count (${totalEntries}) is invalid or exceeds limit (${maxEntries}).`,
      { totalEntries, maxEntries }
    );
  }
  if (cdOffset + cdSize > bytes.length) {
    memIngFail("MEMING_UNREADABLE_SOURCE", "Corrupt ZIP/OOXML archive: Central Directory extends past end of file.");
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const entries = new Map<string, ZipEntry>();
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > bytes.length || readUInt32LE(bytes, cursor) !== 0x02014b50) {
      memIngFail("MEMING_UNREADABLE_SOURCE", "Corrupt ZIP/OOXML archive: invalid Central Directory header signature.");
    }
    const flags = readUInt16LE(bytes, cursor + 8);
    if ((flags & 0x0001) !== 0) {
      memIngFail("MEMING_UNREADABLE_SOURCE", "Encrypted OOXML/ZIP archives are refused.");
    }
    const compressionMethod = readUInt16LE(bytes, cursor + 10);
    const compressedSize = readUInt32LE(bytes, cursor + 20);
    const declaredUncompressed = readUInt32LE(bytes, cursor + 24);
    const nameLen = readUInt16LE(bytes, cursor + 28);
    const extraLen = readUInt16LE(bytes, cursor + 30);
    const commentLen = readUInt16LE(bytes, cursor + 32);
    const localHeaderOffset = readUInt32LE(bytes, cursor + 42);

    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd + extraLen + commentLen > bytes.length) {
      memIngFail("MEMING_UNREADABLE_SOURCE", "Corrupt ZIP/OOXML archive: Central Directory entry truncated.");
    }
    const name = validateZipEntryName(decoder.decode(bytes.subarray(cursor + 46, nameEnd)));
    cursor = nameEnd + extraLen + commentLen;

    if (name.endsWith("/")) {
      continue;
    }

    if (declaredUncompressed > maxEntryBytes) {
      memIngFail(
        "MEMING_UNREADABLE_SOURCE",
        `ZIP bomb guard: entry "${name}" declares ${declaredUncompressed} uncompressed bytes (limit ${maxEntryBytes}).`,
        { entry: name, declaredUncompressed, maxEntryBytes }
      );
    }
    if (declaredUncompressed >= RATIO_CHECK_MIN_UNCOMPRESSED && compressedSize > 0) {
      if (declaredUncompressed / compressedSize > maxRatio) {
        memIngFail(
          "MEMING_UNREADABLE_SOURCE",
          `ZIP bomb guard: entry "${name}" exceeds max compression ratio (${maxRatio}:1).`,
          { entry: name, compressedSize, declaredUncompressed, maxRatio }
        );
      }
    }

    if (localHeaderOffset + 30 > bytes.length || readUInt32LE(bytes, localHeaderOffset) !== 0x04034b50) {
      memIngFail("MEMING_UNREADABLE_SOURCE", `Corrupt ZIP/OOXML archive: invalid local header for "${name}".`);
    }
    const localNameLen = readUInt16LE(bytes, localHeaderOffset + 26);
    const localExtraLen = readUInt16LE(bytes, localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.length) {
      memIngFail("MEMING_UNREADABLE_SOURCE", `Corrupt ZIP/OOXML archive: compressed payload truncated for "${name}".`);
    }
    const rawSlice = bytes.subarray(dataStart, dataEnd);

    let outBytes: Uint8Array;
    const remainingBudget = maxTotalBytes - totalUncompressed;
    const entryBudget = Math.min(maxEntryBytes, remainingBudget);
    if (entryBudget < 0) {
      memIngFail(
        "MEMING_UNREADABLE_SOURCE",
        `ZIP bomb guard: archive total uncompressed size exceeds limit (${maxTotalBytes} bytes).`,
        { maxTotalBytes }
      );
    }

    if (compressionMethod === 0) {
      if (rawSlice.length > entryBudget) {
        memIngFail(
          "MEMING_UNREADABLE_SOURCE",
          `ZIP bomb guard: stored entry "${name}" exceeds decompression budget.`,
          { entry: name, size: rawSlice.length, entryBudget }
        );
      }
      outBytes = new Uint8Array(rawSlice);
    } else if (compressionMethod === 8) {
      try {
        const inflated = inflateRawSync(rawSlice, { maxOutputLength: entryBudget });
        outBytes = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
      } catch (error) {
        memIngFail(
          "MEMING_UNREADABLE_SOURCE",
          `ZIP bomb guard or corrupt deflate stream on entry "${name}": ${(error as Error).message}`,
          { entry: name }
        );
      }
      if (outBytes.length >= RATIO_CHECK_MIN_UNCOMPRESSED && compressedSize > 0 && outBytes.length / compressedSize > maxRatio) {
        memIngFail(
          "MEMING_UNREADABLE_SOURCE",
          `ZIP bomb guard: inflated entry "${name}" (${outBytes.length} bytes from ${compressedSize} bytes) exceeds ${maxRatio}:1 ratio.`,
          { entry: name, compressedSize, uncompressedSize: outBytes.length, maxRatio }
        );
      }
    } else {
      memIngFail(
        "MEMING_UNREADABLE_SOURCE",
        `Unsupported ZIP compression method ${compressionMethod} on entry "${name}".`,
        { entry: name, compressionMethod }
      );
    }

    totalUncompressed += outBytes.length;
    if (totalUncompressed > maxTotalBytes) {
      memIngFail(
        "MEMING_UNREADABLE_SOURCE",
        `ZIP bomb guard: total uncompressed size (${totalUncompressed} bytes) exceeds limit (${maxTotalBytes} bytes).`,
        { totalUncompressed, maxTotalBytes }
      );
    }

    entries.set(name, {
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize: outBytes.length,
      bytes: outBytes
    });
  }

  return entries;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

function entryUtf8(entries: ReadonlyMap<string, ZipEntry>, path: string): string | undefined {
  const entry = entries.get(path);
  return entry !== undefined ? utf8Decoder.decode(entry.bytes) : undefined;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&amp;/g, "&");
}

function extractCoreTitle(entries: ReadonlyMap<string, ZipEntry>): string | undefined {
  const coreXml = entryUtf8(entries, "docProps/core.xml");
  if (coreXml === undefined) return undefined;
  const match = /<dc:title[^>]*(?:>([\s\S]*?)<\/dc:title>|)/i.exec(coreXml);
  const title = match?.[1] !== undefined ? decodeXmlEntities(match[1]).trim() : "";
  return title.length > 0 ? title : undefined;
}

/*
 * The patterns below end in an empty alternative, `(?:>...</name>|)`: a start tag whose closing tag is missing matches
 * without a body. No later start tag of that name can have a body then, so the reader stops looking for one.
 */
function extractWordParagraphText(pXml: string): string {
  const tokens: string[] = [];
  let tokenRe = /<w:t\b[^>]*(?:>([\s\S]*?)<\/w:t>|)|<w:(?:tab|br)\b/g;
  let tagEnd = -1;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(pXml)) !== null) {
    if (match[1] !== undefined) {
      tokens.push(decodeXmlEntities(match[1]));
    } else if (match[0] === "<w:tab" || match[0] === "<w:br") {
      const from = tokenRe.lastIndex;
      if (tagEnd < from) tagEnd = pXml.indexOf(">", from);
      if (tagEnd < 0) break;
      if (pXml[tagEnd - 1] !== "/") continue;
      tokenRe.lastIndex = tagEnd + 1;
      tokens.push(match[0] === "<w:tab" ? "\t" : "\n");
    } else {
      // No closing tag is left: from here on only tabs and breaks can match.
      tokenRe = /<w:(?:tab|br)\b/g;
      tokenRe.lastIndex = match.index + 4;
    }
  }
  return tokens.join("").replace(/(?<![ \t])[ \t]+\n/g, "\n").trim();
}

function extractWordHeadingLevel(pXml: string): number | undefined {
  // The second alternative passes over a tag that has no such value.
  const styleRe = /<w:pStyle\b(?:[^>]*\bw:val="([^"]+)"|[^>]*)/gi;
  let styleMatch = styleRe.exec(pXml);
  while (styleMatch !== null && styleMatch[1] === undefined) styleMatch = styleRe.exec(pXml);
  if (styleMatch?.[1] === undefined) return undefined;
  const style = styleMatch[1].trim().toLowerCase();
  if (style === "title") return 1;
  const headingMatch = /^heading\s*([1-6])$/.exec(style);
  if (headingMatch?.[1] !== undefined) {
    return Number.parseInt(headingMatch[1], 10);
  }
  return undefined;
}

function renderWordTableMarkdown(tblXml: string): string {
  const rows: string[][] = [];
  const rowRe = /<w:tr\b[^>]*(?:>([\s\S]*?)<\/w:tr>|)/g;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRe.exec(tblXml)) !== null && rowMatch[1] !== undefined) {
    const cells: string[] = [];
    const cellRe = /<w:tc\b[^>]*(?:>([\s\S]*?)<\/w:tc>|)/g;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRe.exec(rowMatch[1] ?? "")) !== null && cellMatch[1] !== undefined) {
      const paras: string[] = [];
      const pRe = /<w:p\b[^>]*(?:>([\s\S]*?)<\/w:p>|)/g;
      let pMatch: RegExpExecArray | null;
      while ((pMatch = pRe.exec(cellMatch[1] ?? "")) !== null && pMatch[1] !== undefined) {
        const text = extractWordParagraphText(pMatch[1] ?? "");
        if (text.length > 0) paras.push(text.replace(/\s+/g, " "));
      }
      cells.push(paras.join(" ").replace(/\|/g, "\\|"));
    }
    if (cells.some((c) => c.length > 0)) {
      rows.push(cells);
    }
  }
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((r) => r.length));
  const normalize = (row: readonly string[]) =>
    `| ${Array.from({ length: width }, (_, idx) => row[idx] ?? "").join(" | ")} |`;
  const lines = [normalize(rows[0]!)];
  lines.push(`| ${Array.from({ length: width }, () => "---").join(" | ")} |`);
  for (let i = 1; i < rows.length; i += 1) {
    lines.push(normalize(rows[i]!));
  }
  return lines.join("\n");
}

function parseDocx(entries: ReadonlyMap<string, ZipEntry>, fallbackTitle: string | undefined): {
  readonly title?: string;
  readonly segments: MemorySourceSegment[];
  readonly dropped: MemoryConnectorDrop[];
  readonly warnings: string[];
} {
  const docXml = entryUtf8(entries, "word/document.xml");
  if (docXml === undefined) {
    memIngFail("MEMING_UNREADABLE_SOURCE", "DOCX archive is missing word/document.xml.");
  }
  const title = extractCoreTitle(entries) ?? fallbackTitle;
  const bodyMatch = /<w:body\b[^>]*(?:>([\s\S]*?)<\/w:body>|)/i.exec(docXml);
  const body = bodyMatch?.[1] ?? docXml;

  // Walk top-level <w:p> and <w:tbl> blocks in document order without letting paragraphs inside tables double-emit.
  const blocks: Array<{ readonly kind: "heading" | "paragraph" | "table"; readonly text: string; readonly level?: number }> = [];
  let blockRe = /<w:tbl\b[^>]*(?:>[\s\S]*?<\/w:tbl>|)|<w:p\b[^>]*(?:>[\s\S]*?<\/w:p>|)/g;
  let namesLeft = 2;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(body)) !== null) {
    const raw = match[0];
    const isTable = raw.startsWith("<w:tbl");
    if (!raw.endsWith(isTable ? "</w:tbl>" : "</w:p>")) {
      // No closing tag of this name is left: from here on only the other name can match.
      namesLeft -= 1;
      if (namesLeft === 0) break;
      blockRe = isTable ? /<w:p\b[^>]*(?:>[\s\S]*?<\/w:p>|)/g : /<w:tbl\b[^>]*(?:>[\s\S]*?<\/w:tbl>|)/g;
      blockRe.lastIndex = match.index + 4;
      continue;
    }
    if (isTable) {
      const tableMd = renderWordTableMarkdown(raw);
      if (tableMd.length > 0) {
        blocks.push({ kind: "table", text: tableMd });
      }
    } else {
      const text = extractWordParagraphText(raw);
      if (text.length === 0) continue;
      const level = extractWordHeadingLevel(raw);
      if (level !== undefined) {
        blocks.push({ kind: "heading", text, level });
      } else {
        blocks.push({ kind: "paragraph", text });
      }
    }
  }

  const segments: MemorySourceSegment[] = [];
  const dropped: MemoryConnectorDrop[] = [];
  const headingStack: string[] = [];
  let currentLabel: string | undefined;
  let currentPath: string[] = title !== undefined ? [title] : [];
  let currentLines: string[] = [];
  let sectionOrdinal = 0;

  const flushSection = () => {
    const joined = currentLines.join("\n\n").trim();
    if (joined.length === 0) {
      currentLines = [];
      return;
    }
    sectionOrdinal += 1;
    segments.push({
      text: joined,
      headingPath: [...currentPath],
      unit: {
        type: "section",
        ordinal: sectionOrdinal,
        label: currentLabel ?? `Section ${sectionOrdinal}`,
        mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        modality: "document"
      },
      tags: ["docx"]
    });
    currentLines = [];
  };

  for (const block of blocks) {
    if (block.kind === "heading") {
      flushSection();
      const depth = Math.max(1, block.level ?? 1);
      headingStack.length = depth - 1;
      headingStack[depth - 1] = block.text;
      currentLabel = block.text;
      currentPath = title !== undefined ? [title, ...headingStack] : [...headingStack];
      currentLines.push(block.text);
    } else {
      currentLines.push(block.text);
    }
  }
  flushSection();

  return {
    ...(title !== undefined ? { title } : {}),
    segments,
    dropped,
    warnings: []
  };
}

function extractDrawingTextLines(xml: string): string[] {
  const lines: string[] = [];
  const pRe = /<a:p\b[^>]*(?:>([\s\S]*?)<\/a:p>|)/g;
  let pMatch: RegExpExecArray | null;
  while ((pMatch = pRe.exec(xml)) !== null && pMatch[1] !== undefined) {
    const parts: string[] = [];
    const tRe = /<a:t\b[^>]*(?:>([\s\S]*?)<\/a:t>|)/g;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRe.exec(pMatch[1] ?? "")) !== null && tMatch[1] !== undefined) {
      if (tMatch[1] !== undefined) parts.push(decodeXmlEntities(tMatch[1]));
    }
    const line = parts.join("").trim();
    if (line.length > 0) {
      lines.push(line);
    }
  }
  return lines;
}

function extractSlideTitle(slideXml: string): string | undefined {
  const spRe = /<p:sp\b[^>]*(?:>([\s\S]*?)<\/p:sp>|)/g;
  let spMatch: RegExpExecArray | null;
  while ((spMatch = spRe.exec(slideXml)) !== null && spMatch[1] !== undefined) {
    const body = spMatch[1] ?? "";
    if (/type="(?:title|ctrTitle)"/i.test(body)) {
      const lines = extractDrawingTextLines(body);
      if (lines.length > 0) {
        return lines.join(" ").trim();
      }
    }
  }
  return undefined;
}

function extractSlideTablesMarkdown(slideXml: string): string[] {
  const out: string[] = [];
  const tblRe = /<a:tbl\b[^>]*(?:>([\s\S]*?)<\/a:tbl>|)/g;
  let tblMatch: RegExpExecArray | null;
  while ((tblMatch = tblRe.exec(slideXml)) !== null && tblMatch[1] !== undefined) {
    const rows: string[][] = [];
    const trRe = /<a:tr\b[^>]*(?:>([\s\S]*?)<\/a:tr>|)/g;
    let trMatch: RegExpExecArray | null;
    while ((trMatch = trRe.exec(tblMatch[1] ?? "")) !== null && trMatch[1] !== undefined) {
      const cells: string[] = [];
      const tcRe = /<a:tc\b[^>]*(?:>([\s\S]*?)<\/a:tc>|)/g;
      let tcMatch: RegExpExecArray | null;
      while ((tcMatch = tcRe.exec(trMatch[1] ?? "")) !== null && tcMatch[1] !== undefined) {
        cells.push(extractDrawingTextLines(tcMatch[1] ?? "").join(" ").replace(/\|/g, "\\|"));
      }
      if (cells.some((c) => c.length > 0)) rows.push(cells);
    }
    if (rows.length > 0) {
      const width = Math.max(...rows.map((r) => r.length));
      const fmt = (row: readonly string[]) =>
        `| ${Array.from({ length: width }, (_, idx) => row[idx] ?? "").join(" | ")} |`;
      const md = [fmt(rows[0]!), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`, ...rows.slice(1).map(fmt)];
      out.push(md.join("\n"));
    }
  }
  return out;
}

function orderedPptxSlidePaths(entries: ReadonlyMap<string, ZipEntry>): string[] {
  const presXml = entryUtf8(entries, "ppt/presentation.xml");
  const relsXml = entryUtf8(entries, "ppt/_rels/presentation.xml.rels");
  if (presXml !== undefined && relsXml !== undefined) {
    const relTargets = new Map<string, string>();
    const relRe = /<Relationship\b[^>]*\bId="([^"]+)"[^>]*\bTarget="([^"]+)"/g;
    let rm: RegExpExecArray | null;
    while ((rm = relRe.exec(relsXml)) !== null) {
      const id = rm[1];
      const target = rm[2];
      if (id !== undefined && target !== undefined) {
        const cleaned = target.replace(/^\/+/, "").replace(/^\.\.\//, "");
        relTargets.set(id, cleaned.startsWith("ppt/") ? cleaned : `ppt/${cleaned}`);
      }
    }
    const ordered: string[] = [];
    // The second alternative passes over a tag that has no such value.
    const sldRe = /<p:sldId\b(?:[^>]*\br:id="([^"]+)"|[^>]*)/g;
    let sm: RegExpExecArray | null;
    while ((sm = sldRe.exec(presXml)) !== null) {
      const target = sm[1] !== undefined ? relTargets.get(sm[1]) : undefined;
      if (target !== undefined && entries.has(target)) {
        ordered.push(target);
      }
    }
    if (ordered.length > 0) return ordered;
  }

  return [...entries.keys()]
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const na = Number.parseInt(/slide(\d+)\.xml$/i.exec(a)?.[1] ?? "0", 10);
      const nb = Number.parseInt(/slide(\d+)\.xml$/i.exec(b)?.[1] ?? "0", 10);
      return na - nb;
    });
}

function parsePptx(entries: ReadonlyMap<string, ZipEntry>, fallbackTitle: string | undefined): {
  readonly title?: string;
  readonly segments: MemorySourceSegment[];
  readonly dropped: MemoryConnectorDrop[];
  readonly warnings: string[];
} {
  const slidePaths = orderedPptxSlidePaths(entries);
  if (slidePaths.length === 0) {
    memIngFail("MEMING_UNREADABLE_SOURCE", "PPTX archive contains no readable slides.");
  }
  const title = extractCoreTitle(entries) ?? fallbackTitle;
  const segments: MemorySourceSegment[] = [];
  const dropped: MemoryConnectorDrop[] = [];

  slidePaths.forEach((slidePath, idx) => {
    const slideNumber = idx + 1;
    const slideXml = entryUtf8(entries, slidePath) ?? "";
    const slideTitle = extractSlideTitle(slideXml);
    // After the last closing tag there is no table to take out.
    const lastTableClose = slideXml.lastIndexOf("</a:tbl>");
    const tablesEnd = lastTableClose < 0 ? 0 : lastTableClose + "</a:tbl>".length;
    const nonTableXml =
      slideXml
        .slice(0, tablesEnd)
        .replace(/<a:tbl\b[^>]*(?:>[\s\S]*?<\/a:tbl>|)/g, (table) => (table.endsWith("</a:tbl>") ? "" : table)) +
      slideXml.slice(tablesEnd);
    const textLines = extractDrawingTextLines(nonTableXml);
    const tables = extractSlideTablesMarkdown(slideXml);

    // Optional speaker notes slide (`ppt/notesSlides/notesSlideN.xml`)
    const slideNumMatch = /slide(\d+)\.xml$/i.exec(slidePath);
    const notesXml = slideNumMatch?.[1] !== undefined
      ? entryUtf8(entries, `ppt/notesSlides/notesSlide${slideNumMatch[1]}.xml`)
      : undefined;
    const notesLines = notesXml !== undefined ? extractDrawingTextLines(notesXml) : [];

    const parts: string[] = [];
    if (textLines.length > 0) parts.push(textLines.join("\n"));
    if (tables.length > 0) parts.push(tables.join("\n\n"));
    if (notesLines.length > 0) parts.push(`Speaker notes: ${notesLines.join(" ")}`);

    const combined = parts.join("\n\n").trim();
    if (combined.length === 0) {
      dropped.push({ reason: "slide yielded no text content (image-only slide)", sample: `slide ${slideNumber}` });
      return;
    }

    const label = slideTitle !== undefined ? `Slide ${slideNumber}: ${slideTitle}` : `Slide ${slideNumber}`;
    segments.push({
      text: combined,
      headingPath: title !== undefined ? [title, label] : [label],
      unit: {
        type: "slide",
        ordinal: slideNumber,
        label,
        key: `slide-${slideNumber}`,
        mediaType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        modality: "document"
      },
      tags: ["pptx", `slide-${slideNumber}`]
    });
  });

  return {
    ...(title !== undefined ? { title } : {}),
    segments,
    dropped,
    warnings: []
  };
}

function parseSharedStrings(xml: string | undefined): string[] {
  if (xml === undefined) return [];
  const out: string[] = [];
  const siRe = /<si\b[^>]*(?:>([\s\S]*?)<\/si>|)/g;
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siRe.exec(xml)) !== null && siMatch[1] !== undefined) {
    const pieces: string[] = [];
    const tRe = /<t\b[^>]*(?:>([\s\S]*?)<\/t>|)/g;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRe.exec(siMatch[1] ?? "")) !== null && tMatch[1] !== undefined) {
      if (tMatch[1] !== undefined) pieces.push(decodeXmlEntities(tMatch[1]));
    }
    out.push(pieces.join(""));
  }
  return out;
}

function columnLettersToIndex(letters: string): number {
  let index = 0;
  for (let i = 0; i < letters.length; i += 1) {
    index = index * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, index - 1);
}

function parseWorksheetRows(sheetXml: string, sharedStrings: readonly string[]): Array<{ readonly excelRow: number; readonly cells: string[] }> {
  const rows: Array<{ readonly excelRow: number; readonly cells: string[] }> = [];
  const rowRe = /<row\b([^>]*)(?:>([\s\S]*?)<\/row>|)/g;
  let rowMatch: RegExpExecArray | null;
  let implicitRow = 0;
  while ((rowMatch = rowRe.exec(sheetXml)) !== null && rowMatch[2] !== undefined) {
    implicitRow += 1;
    const attrs = rowMatch[1] ?? "";
    const rowNumMatch = /\br="(\d+)"/.exec(attrs);
    const excelRow = rowNumMatch?.[1] !== undefined ? Number.parseInt(rowNumMatch[1], 10) : implicitRow;
    const rowBody = rowMatch[2] ?? "";
    const cells: string[] = [];
    let cellRe = /<c\b([^>]*)(?:>([\s\S]*?)<\/c>|)/g;
    let tagEnd = -1;
    let cellMatch: RegExpExecArray | null;
    let fallbackCol = 0;
    while ((cellMatch = cellRe.exec(rowBody)) !== null) {
      let cAttrs = cellMatch[1] ?? "";
      if (cellMatch[2] === undefined) {
        // No closing tag is left: from here on only empty cells can match.
        const from = cellMatch.index + 2;
        cellRe = /<c\b/g;
        cellRe.lastIndex = from;
        if (tagEnd < from) tagEnd = rowBody.indexOf(">", from);
        if (tagEnd < 0) break;
        if (rowBody[tagEnd - 1] !== "/") continue;
        cAttrs = rowBody.slice(from, tagEnd - 1);
        cellRe.lastIndex = tagEnd + 1;
      }
      const cBody = cellMatch[2] ?? "";
      const refMatch = /\br="([A-Z]+)\d+"/.exec(cAttrs);
      const colIdx = refMatch?.[1] !== undefined ? columnLettersToIndex(refMatch[1]) : fallbackCol;
      fallbackCol = colIdx + 1;

      const typeMatch = /\bt="([^"]+)"/.exec(cAttrs);
      const cellType = typeMatch?.[1];
      let value = "";
      if (cellType === "inlineStr") {
        const parts: string[] = [];
        const tRe = /<t\b[^>]*(?:>([\s\S]*?)<\/t>|)/g;
        let tm: RegExpExecArray | null;
        while ((tm = tRe.exec(cBody)) !== null && tm[1] !== undefined) {
          if (tm[1] !== undefined) parts.push(decodeXmlEntities(tm[1]));
        }
        value = parts.join("");
      } else {
        const vMatch = /<v\b[^>]*(?:>([\s\S]*?)<\/v>|)/.exec(cBody);
        const rawV = vMatch?.[1] !== undefined ? decodeXmlEntities(vMatch[1]).trim() : "";
        if (cellType === "s") {
          const ssIndex = Number.parseInt(rawV, 10);
          value = Number.isFinite(ssIndex) && ssIndex >= 0 && ssIndex < sharedStrings.length ? sharedStrings[ssIndex]! : "";
        } else if (cellType === "b") {
          value = rawV === "1" ? "true" : "false";
        } else {
          value = rawV;
        }
      }
      while (cells.length <= colIdx) cells.push("");
      cells[colIdx] = value.trim();
    }
    if (cells.some((c) => c.length > 0)) {
      rows.push({ excelRow, cells });
    }
  }
  return rows;
}

function orderedXlsxSheets(entries: ReadonlyMap<string, ZipEntry>): Array<{ readonly name: string; readonly path: string }> {
  const wbXml = entryUtf8(entries, "xl/workbook.xml");
  const relsXml = entryUtf8(entries, "xl/_rels/workbook.xml.rels");
  if (wbXml !== undefined && relsXml !== undefined) {
    const relTargets = new Map<string, string>();
    const relRe = /<Relationship\b[^>]*\bId="([^"]+)"[^>]*\bTarget="([^"]+)"/g;
    let rm: RegExpExecArray | null;
    while ((rm = relRe.exec(relsXml)) !== null) {
      if (rm[1] !== undefined && rm[2] !== undefined) {
        const cleaned = rm[2].replace(/^\/+/, "").replace(/^\.\.\//, "");
        relTargets.set(rm[1], cleaned.startsWith("xl/") ? cleaned : `xl/${cleaned}`);
      }
    }
    const sheets: Array<{ readonly name: string; readonly path: string }> = [];
    const sheetTags = wbXml.slice(0, wbXml.lastIndexOf(">") + 1);
    const sheetRe = /<sheet\b([^>]*)\/?>/g;
    let sm: RegExpExecArray | null;
    while ((sm = sheetRe.exec(sheetTags)) !== null) {
      const attrs = sm[1] ?? "";
      const nameMatch = /\bname="([^"]+)"/.exec(attrs);
      const idMatch = /\br:id="([^"]+)"/.exec(attrs);
      const target = idMatch?.[1] !== undefined ? relTargets.get(idMatch[1]) : undefined;
      if (target !== undefined && entries.has(target)) {
        sheets.push({
          name: nameMatch?.[1] !== undefined ? decodeXmlEntities(nameMatch[1]) : `Sheet${sheets.length + 1}`,
          path: target
        });
      }
    }
    if (sheets.length > 0) return sheets;
  }

  return [...entries.keys()]
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
    .sort()
    .map((path, idx) => ({ name: `Sheet${idx + 1}`, path }));
}

function parseXlsx(entries: ReadonlyMap<string, ZipEntry>, fallbackTitle: string | undefined): {
  readonly title?: string;
  readonly segments: MemorySourceSegment[];
  readonly dropped: MemoryConnectorDrop[];
  readonly warnings: string[];
} {
  const sheets = orderedXlsxSheets(entries);
  if (sheets.length === 0) {
    memIngFail("MEMING_UNREADABLE_SOURCE", "XLSX archive contains no readable worksheets.");
  }
  const title = extractCoreTitle(entries) ?? fallbackTitle;
  const sharedStrings = parseSharedStrings(entryUtf8(entries, "xl/sharedStrings.xml"));
  const segments: MemorySourceSegment[] = [];
  const dropped: MemoryConnectorDrop[] = [];
  let globalRowOrdinal = 0;

  for (const sheet of sheets) {
    const sheetXml = entryUtf8(entries, sheet.path);
    if (sheetXml === undefined) continue;
    const rows = parseWorksheetRows(sheetXml, sharedStrings);
    if (rows.length === 0) {
      dropped.push({ reason: "empty worksheet", sample: sheet.name });
      continue;
    }
    const headerRow = rows[0]!.cells;
    const dataRows = rows.length > 1 ? rows.slice(1) : rows;
    const useHeaders = rows.length > 1;
    const headers = headerRow.map((h, i) => (h.length > 0 ? h : `column_${i + 1}`));

    for (const row of dataRows) {
      const renderedLines: string[] = [];
      const colCount = Math.max(headers.length, row.cells.length);
      for (let c = 0; c < colCount; c += 1) {
        const val = row.cells[c] ?? "";
        if (val.length === 0) continue;
        const colName = useHeaders ? (headers[c] ?? `column_${c + 1}`) : `column_${c + 1}`;
        renderedLines.push(`${colName}: ${val}`);
      }
      if (renderedLines.length === 0) {
        dropped.push({ reason: "empty row", sample: `${sheet.name}!R${row.excelRow}` });
        continue;
      }
      globalRowOrdinal += 1;
      segments.push({
        text: `Sheet: ${sheet.name}\n${renderedLines.join("\n")}`,
        headingPath: title !== undefined ? [title, sheet.name] : [sheet.name],
        unit: {
          type: "row",
          ordinal: globalRowOrdinal,
          label: sheet.name,
          key: `${sheet.name}!R${row.excelRow}`,
          mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          modality: "document"
        },
        tags: ["xlsx", sheet.name.toLowerCase(), ...headers.filter((h) => h.length > 0).map((h) => h.toLowerCase())]
      });
    }
  }

  return {
    ...(title !== undefined ? { title } : {}),
    segments,
    dropped,
    warnings: []
  };
}

/**
 * Extract valid embedded raster images/media from an OOXML document (`word/media/*`, `ppt/media/*`, `xl/media/*`)
 * so the multimodal pipeline can optionally vision-index embedded charts and diagrams.
 */
export function extractOoxmlEmbeddedMedia(
  bytes: Uint8Array,
  options: OoxmlConnectorOptions = {}
): OoxmlEmbeddedMedia[] {
  const entries = readZipEntries(bytes, options);
  const media: OoxmlEmbeddedMedia[] = [];
  for (const [entryPath, entry] of entries) {
    if (!/^(?:word|ppt|xl)\/media\/.+/i.test(entryPath)) {
      continue;
    }
    const filename = entryPath.slice(entryPath.lastIndexOf("/") + 1);
    const detected = detectMediaMagic(entry.bytes, { filename });
    if (detected === undefined) {
      continue;
    }
    media.push({
      entryPath,
      filename,
      bytes: entry.bytes,
      detected
    });
  }
  return media;
}

/** Pure, synchronous Office Open XML connector (`.docx`, `.pptx`, `.xlsx`). */
export function ooxmlConnector(options: OoxmlConnectorOptions = {}): MemorySourceConnector {
  return {
    id: "ooxml",
    extensions: [...OOXML_EXTENSIONS],
    mediaTypes: [...OOXML_MEDIA_TYPES],
    canHandle(source: MemoryConnectorSource): boolean {
      const ext = sourceExtensionOf(source);
      const mediaType = source.mediaType?.split(";")[0]?.trim().toLowerCase();
      const claimedOoxml =
        (ext !== undefined && (OOXML_EXTENSIONS as readonly string[]).includes(ext)) ||
        (mediaType !== undefined && (OOXML_MEDIA_TYPES as readonly string[]).includes(mediaType));

      if (source.bytes !== undefined) {
        // Require a real ZIP local file header AND verified OOXML structure so generic ZIPs or fake "PK  " bytes fail closed.
        const detected = detectMediaMagic(source.bytes, {
          ...(source.filename !== undefined ? { filename: source.filename } : {}),
          ...(source.mediaType !== undefined ? { mediaType: source.mediaType } : {})
        });
        if (detected !== undefined && (detected.format === "docx" || detected.format === "pptx" || detected.format === "xlsx")) {
          return true;
        }
        return false;
      }

      return claimedOoxml;
    },
    parse(source: MemoryConnectorSource): MemoryConnectorParse {
      if (source.bytes === undefined) {
        memIngFail(
          "MEMING_UNREADABLE_SOURCE",
          `OOXML source "${source.uri}" was offered as text. Office documents are binary ZIP archives and require raw bytes.`,
          { uri: source.uri }
        );
      }

      const entries = readZipEntries(source.bytes, options);
      const fallbackTitle = sourceStemOf(source);
      const hasDocx = entries.has("word/document.xml");
      const hasPptx = entries.has("ppt/presentation.xml") || [...entries.keys()].some((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k));
      const hasXlsx = entries.has("xl/workbook.xml") || [...entries.keys()].some((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k));

      let format: "docx" | "pptx" | "xlsx";
      let parsed: {
        readonly title?: string;
        readonly segments: MemorySourceSegment[];
        readonly dropped: MemoryConnectorDrop[];
        readonly warnings: string[];
      };

      if (hasDocx) {
        format = "docx";
        parsed = parseDocx(entries, fallbackTitle);
      } else if (hasPptx) {
        format = "pptx";
        parsed = parsePptx(entries, fallbackTitle);
      } else if (hasXlsx) {
        format = "xlsx";
        parsed = parseXlsx(entries, fallbackTitle);
      } else {
        memIngFail(
          "MEMING_UNREADABLE_SOURCE",
          `ZIP archive "${source.uri}" is not a valid OOXML (.docx/.pptx/.xlsx) document.`,
          { uri: source.uri }
        );
      }

      if (parsed.segments.length === 0) {
        memIngFail(
          "MEMING_EMPTY_SOURCE",
          `OOXML document "${source.uri}" (${format}) produced no extractable text segments.`,
          { uri: source.uri, sourceFormat: format }
        );
      }

      return {
        connectorId: "ooxml",
        sourceFormat: format,
        ...(parsed.title !== undefined ? { title: parsed.title } : {}),
        segments: parsed.segments,
        dropped: parsed.dropped,
        warnings: parsed.warnings
      };
    }
  };
}

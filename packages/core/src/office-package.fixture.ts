/**
 * Test fixtures: minimal, valid Office Open XML packages built in memory (Word, PowerPoint), so the document
 * readers are tested against exact XML rather than opaque binary files.
 */

import { deflateRawSync } from "node:zlib";

export const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
export const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
export const A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";
export const P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const WORD_DOCUMENT = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
const PRESENTATION = "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml";

export interface PackageEntry {
  readonly name: string;
  readonly data: string | Uint8Array;
  readonly deflate?: boolean;
}

/** A ZIP of the entries, each stored or deflated, with CRCs and sizes the reader cross-checks. */
export function zipPackage(entries: readonly PackageEntry[]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = typeof entry.data === "string" ? Buffer.from(entry.data, "utf8") : Buffer.from(entry.data);
    const body = entry.deflate === true ? deflateRawSync(data) : data;
    const method = entry.deflate === true ? 8 : 0;
    const checksum = crc32(data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    locals.push(local, body);
    centrals.push(central);
    offset += local.length + body.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBytes.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBytes, eocd]);
}

export interface DocxParts {
  /** The inner XML of `w:body`. */
  readonly body: string;
  readonly styles?: string;
  readonly numbering?: string;
  readonly footnotes?: string;
  readonly comments?: string;
  readonly header?: string;
  /** Extra package entries (media), with relationships of the main part if `relationship` is set. */
  readonly extra?: ReadonlyArray<PackageEntry & { readonly relationship?: { readonly id: string; readonly type: string } }>;
  /** Extra namespace declarations on the document root. */
  readonly namespaces?: string;
  /** The prefix WordprocessingML uses in document.xml (default `w`). */
  readonly prefix?: string;
  readonly deflate?: boolean;
}

/** A .docx package: document.xml with the given body, plus whichever optional parts are given. */
export function docxPackage(parts: DocxParts): Uint8Array {
  const prefix = parts.prefix ?? "w";
  const optional: Array<{ readonly file: string; readonly type: string; readonly content: string; readonly xml: string | undefined }> = [
    { file: "styles.xml", type: "styles", content: "wordprocessingml.styles+xml", xml: parts.styles },
    { file: "numbering.xml", type: "numbering", content: "wordprocessingml.numbering+xml", xml: parts.numbering },
    { file: "footnotes.xml", type: "footnotes", content: "wordprocessingml.footnotes+xml", xml: parts.footnotes },
    { file: "comments.xml", type: "comments", content: "wordprocessingml.comments+xml", xml: parts.comments },
    { file: "header1.xml", type: "header", content: "wordprocessingml.header+xml", xml: parts.header }
  ];
  const present = optional.filter((part) => part.xml !== undefined);
  const relationships = [
    ...present.map((part, index) => `<Relationship Id="rId${index + 1}" Type="${REL}/${part.type}" Target="${part.file}"/>`),
    ...(parts.extra ?? []).flatMap((entry) => entry.relationship === undefined
      ? []
      : [`<Relationship Id="${entry.relationship.id}" Type="${REL}/${entry.relationship.type}" Target="${entry.name.replace(/^word\//u, "")}"/>`])
  ];
  const overrides = [
    `<Override PartName="/word/document.xml" ContentType="${WORD_DOCUMENT}"/>`,
    ...present.map((part) => `<Override PartName="/word/${part.file}" ContentType="application/vnd.openxmlformats-officedocument.${part.content}"/>`)
  ];
  const deflate = parts.deflate === true;
  return zipPackage([
    {
      name: "[Content_Types].xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>${overrides.join("")}</Types>`,
      deflate
    },
    { name: "_rels/.rels", data: `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`, deflate },
    {
      name: "word/document.xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><${prefix}:document xmlns:${prefix}="${W_NS}" xmlns:r="${R_NS}" ${parts.namespaces ?? ""}><${prefix}:body>${parts.body}</${prefix}:body></${prefix}:document>`,
      deflate
    },
    { name: "word/_rels/document.xml.rels", data: `<Relationships xmlns="${PKG_REL}">${relationships.join("")}</Relationships>`, deflate },
    ...present.map((part) => ({ name: `word/${part.file}`, data: part.xml!, deflate })),
    ...(parts.extra ?? []).map(({ name, data, deflate: entryDeflate }) => ({ name, data, ...(entryDeflate === undefined ? {} : { deflate: entryDeflate }) }))
  ]);
}

/** A Word part root with the w and r namespaces declared. */
export function wordPart(root: string, inner: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:${root} xmlns:w="${W_NS}" xmlns:r="${R_NS}">${inner}</w:${root}>`;
}

/** `<w:p>` with one run of text; `properties` is the inner XML of `w:pPr`. */
export function paragraph(text: string, properties = ""): string {
  return `<w:p>${properties === "" ? "" : `<w:pPr>${properties}</w:pPr>`}<w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
}

export interface PptxSlide {
  /** Inner XML of `p:spTree`. */
  readonly shapes: string;
  readonly hidden?: boolean;
  /** Inner XML of the notes page's `p:spTree`. */
  readonly notes?: string;
}

/**
 * A .pptx package. Slides are stored as `slide<n>.xml` in reverse order of their position, so a reader that
 * orders by part name gets them backwards. A layout carries placeholder prompt text that must never be read.
 */
export function pptxPackage(slides: readonly PptxSlide[]): Uint8Array {
  const count = slides.length;
  const partNumber = (index: number) => count - index;
  const entries: PackageEntry[] = [];
  const presentationRels = slides.map((_, index) =>
    `<Relationship Id="rId${index + 10}" Type="${REL}/slide" Target="slides/slide${partNumber(index)}.xml"/>`
  );
  const overrides = [
    `<Override PartName="/ppt/presentation.xml" ContentType="${PRESENTATION}"/>`,
    `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>`
  ];
  slides.forEach((slide, index) => {
    const number = partNumber(index);
    overrides.push(`<Override PartName="/ppt/slides/slide${number}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`);
    entries.push({
      name: `ppt/slides/slide${number}.xml`,
      data: `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}"${slide.hidden === true ? ' show="0"' : ""}><p:cSld><p:spTree>${slide.shapes}</p:spTree></p:cSld></p:sld>`
    });
    const slideRels = [`<Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`];
    if (slide.notes !== undefined) {
      slideRels.push(`<Relationship Id="rId2" Type="${REL}/notesSlide" Target="../notesSlides/notesSlide${number}.xml"/>`);
      overrides.push(`<Override PartName="/ppt/notesSlides/notesSlide${number}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`);
      entries.push({
        name: `ppt/notesSlides/notesSlide${number}.xml`,
        data: `<?xml version="1.0" encoding="UTF-8"?><p:notes xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}"><p:cSld><p:spTree>${slide.notes}</p:spTree></p:cSld></p:notes>`
      });
    }
    entries.push({ name: `ppt/slides/_rels/slide${number}.xml.rels`, data: `<Relationships xmlns="${PKG_REL}">${slideRels.join("")}</Relationships>` });
  });
  return zipPackage([
    { name: "[Content_Types].xml", data: `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${overrides.join("")}</Types>` },
    { name: "_rels/.rels", data: `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="ppt/presentation.xml"/></Relationships>` },
    {
      name: "ppt/presentation.xml",
      data: `<p:presentation xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}"><p:sldIdLst>${slides.map((_, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 10}"/>`).join("")}</p:sldIdLst></p:presentation>`
    },
    { name: "ppt/_rels/presentation.xml.rels", data: `<Relationships xmlns="${PKG_REL}">${presentationRels.join("")}</Relationships>` },
    {
      name: "ppt/slideLayouts/slideLayout1.xml",
      data: `<p:sldLayout xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}"><p:cSld><p:spTree>${textShape("Click to add title", "title")}</p:spTree></p:cSld></p:sldLayout>`
    },
    ...entries
  ]);
}

/** A `p:sp` text shape: one `a:p` per paragraph; `[level, text]` pairs set `a:pPr lvl`. */
export function textShape(paragraphs: string | ReadonlyArray<string | readonly [number, string]>, placeholder?: string): string {
  const list = typeof paragraphs === "string" ? [paragraphs] : paragraphs;
  const ph = placeholder === undefined ? "" : placeholder === "" ? "<p:ph/>" : `<p:ph type="${placeholder}"/>`;
  const body = list.map((entry) => {
    const [level, text] = typeof entry === "string" ? [0, entry] : entry;
    return `<a:p>${level > 0 ? `<a:pPr lvl="${level}"/>` : ""}<a:r><a:t>${escapeXml(text)}</a:t></a:r></a:p>`;
  }).join("");
  return `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Shape"/><p:cNvSpPr/><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>${body}</p:txBody></p:sp>`;
}

export function escapeXml(text: string): string {
  return text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) === 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

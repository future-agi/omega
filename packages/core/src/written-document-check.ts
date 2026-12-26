/**
 * written-document-check — a notice on a tool result when a document that the tool just wrote will not open.
 *
 * Why: without a library for it, a model writes a slide deck, a Word file or a workbook part by part. "The XML parses
 * and there are 3 slides" was then the whole check, and the person got a file that no program opens, or white slides.
 *
 * The notice names only faults that are certain: a damaged ZIP, a part or a relation that is missing, XML that does
 * not parse, no slide, text without a place on its slide, a PDF that was cut off. Whatever this reader does not know
 * (an encrypted file, ZIP64, bytes behind the end, XML names that are not ASCII, a file over the limits) it leaves
 * without a word, and a right file changes no result.
 */
import path from "node:path";
import { regExpExec, regExpMatchAll, regExpReplace, regExpTest } from "./own-fields.js";
import { parseRelationships, relationshipPartName, type Relationship } from "./ooxml-package.js";
import { namespacedAttribute, scanNamespacedXml } from "./ooxml-xml.js";
import { SafeZipArchive, type OoxmlLabel } from "./ooxml-zip.js";
import type { JsonObject, Sandbox, SandboxDirectoryEntry } from "./types.js";

export interface BrokenDocumentNotice extends JsonObject {
  readonly status: "broken-document";
  readonly files: string[];
  readonly message: string;
}

const DOCUMENT_NAME = /\.(pptx|docx|xlsx|pdf|zip)$/iu;
/** A quoted path, or a run of characters without a blank or shell syntax, that ends like a document. */
const NAMED_DOCUMENT =
  /(["'`])([^"'`\n]{1,300}\.(?:pptx|docx|xlsx|pdf|zip))\1|([^\s"'`<>|;&()=]{1,300}\.(?:pptx|docx|xlsx|pdf|zip))\b/giu;
const FOLDER_CHANGE = /\bcd\s+(?:"([^"\n]{1,300})"|'([^'\n]{1,300})'|([^\s"'`<>|;&()]{1,300}))/gu;

const MAX_SCANNED_CHARS = 8_000;
const MAX_FOLDERS = 4;
const MAX_FILES = 4;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_PART_BYTES = 2 * 1024 * 1024;
const MAX_PROBLEMS = 6;
/** Faults that a file also has while a program is still writing it. */
const EMPTY = "the file is empty";
const ZIP_CUT_OFF = "the end of the ZIP package is missing, so it was cut off";
const PDF_CUT_OFF = "its end (startxref and %%EOF) is missing, so it was cut off";
/** `make-deck &`: the command goes on after its result. */
const GOES_ON = /(?:^|[^&>|])&(?=\s|$)/u;
/** For the listings and the reading of one tool call together. */
const BUDGET_MS = 1_000;
/** For a look at a folder's names, which every command pays: a folder too big for it is left out. */
const NAMES_BUDGET_MS = 100;
/** A file's change time can be a clock tick behind `Date.now()`. */
const CLOCK_TICK_MS = 100;

/** The documents in the command's folders that changed since it started and will not open. */
export async function checkWrittenDocuments(
  sandbox: Sandbox,
  run: {
    readonly command: string;
    readonly output: string;
    readonly cwd: string;
    readonly startedAtMs: number;
  },
): Promise<BrokenDocumentNotice | undefined> {
  // Only a sandbox whose folder is on this host tells the time of a change by this host's clock.
  if (
    sandbox.root === undefined ||
    sandbox.listEntriesBounded === undefined ||
    sandbox.readFileBytes === undefined
  )
    return undefined;
  const deadlineAtMs = Date.now() + BUDGET_MS;
  const found: Array<{ readonly file: string; readonly problems: readonly string[] }> = [];
  const goesOn = regExpTest(GOES_ON, run.command);
  let files = 0;
  for (const folder of documentFolders(run)) {
    let entries: readonly SandboxDirectoryEntry[];
    try {
      // The names first: only a folder that holds a document is asked for the times of its files.
      const names = await sandbox.listEntriesBounded(folder, {
        maxEntries: 2_000,
        maxFileMetadataEntries: 0,
        deadlineAtMs: Math.min(deadlineAtMs, Date.now() + NAMES_BUDGET_MS),
      });
      if (!names.entries.some(({ name }) => regExpTest(DOCUMENT_NAME, name))) continue;
      entries = (await sandbox.listEntriesBounded(folder, { maxEntries: 2_000, deadlineAtMs }))
        .entries;
    } catch {
      continue; // no such folder, or one that the sandbox does not show
    }
    for (const entry of entries) {
      if (
        entry.kind !== "file" ||
        !regExpTest(DOCUMENT_NAME, entry.name) ||
        entry.name.startsWith("~$") ||
        entry.name.startsWith(".")
      )
        continue;
      if (
        entry.modifiedAt === undefined ||
        Date.parse(entry.modifiedAt) < run.startedAtMs - CLOCK_TICK_MS
      )
        continue;
      if ((entry.size ?? 0) > MAX_FILE_BYTES) continue;
      if (files >= MAX_FILES || Date.now() >= deadlineAtMs) return brokenDocuments(found);
      files += 1;
      const file = path.posix.join(folder, entry.name);
      try {
        const problems = documentProblems(
          await sandbox.readFileBytes(file, MAX_FILE_BYTES + 1),
          entry.name,
          deadlineAtMs,
        );
        if (goesOn && [EMPTY, ZIP_CUT_OFF, PDF_CUT_OFF].includes(problems[0] ?? "")) continue;
        if (problems.length > 0) found.push({ file, problems });
      } catch {
        // A file that cannot be read now is not known to be broken.
      }
    }
  }
  return brokenDocuments(found);
}

/** The same notice for one document whose bytes a file tool just wrote. */
export function checkWrittenDocument(
  file: string,
  content: string | Uint8Array,
): BrokenDocumentNotice | undefined {
  if (!regExpTest(DOCUMENT_NAME, file) || content.length > MAX_FILE_BYTES) return undefined;
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const problems = documentProblems(bytes, file, Date.now() + BUDGET_MS);
  return brokenDocuments(problems.length > 0 ? [{ file, problems }] : []);
}

function brokenDocuments(
  found: ReadonlyArray<{ readonly file: string; readonly problems: readonly string[] }>,
): BrokenDocumentNotice | undefined {
  if (found.length === 0) return undefined;
  const lines = found.map(
    ({ file, problems }) =>
      `${JSON.stringify(file)}: ${problems.slice(0, MAX_PROBLEMS).join("; ")}.`,
  );
  return {
    status: "broken-document",
    files: found.map(({ file }) => file),
    message: `Omega opened what was just written and found a fault that keeps it from opening or from showing its content.\n${lines.join("\n")}\nRepair the file before you say that it is done.`,
  };
}

/** The folder the command ran in, the ones it changed to, and those of the documents that it or its output names. */
function documentFolders(run: {
  readonly command: string;
  readonly output: string;
  readonly cwd: string;
}): string[] {
  const folders = new Set<string>([run.cwd]);
  const add = (folder: string): void => {
    if (folders.size < MAX_FOLDERS)
      folders.add(
        path.posix.isAbsolute(folder)
          ? path.posix.normalize(folder)
          : path.posix.join(run.cwd, folder),
      );
  };
  const command = run.command.slice(0, MAX_SCANNED_CHARS);
  for (const match of regExpMatchAll(command, FOLDER_CHANGE))
    add((match[1] ?? match[2] ?? match[3])!);
  for (const match of regExpMatchAll(
    `${command}\n${run.output.slice(-MAX_SCANNED_CHARS)}`,
    NAMED_DOCUMENT,
  ))
    add(path.posix.dirname((match[2] ?? match[3])!));
  return [...folders];
}

/** What is wrong with a document, in words for the model; empty when nothing certain was found. */
export function documentProblems(
  bytes: Uint8Array,
  name: string,
  deadlineAtMs = Number.POSITIVE_INFINITY,
): string[] {
  const kind = regExpExec(DOCUMENT_NAME, name)?.[1]?.toLowerCase();
  if (kind === undefined || bytes.byteLength > MAX_FILE_BYTES) return [];
  if (bytes.byteLength === 0) return [EMPTY];
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (kind === "pdf") return pdfProblems(buffer);
  // An encrypted or old Office file is a compound file, which this reader does not open.
  if (buffer.subarray(0, 4).toString("hex") === "d0cf11e0") return [];
  // Bytes in front of the package or behind its end record: programs open such a file, this reader does not.
  const endRecord = buffer.includes("PK\u0005\u0006", 0, "latin1");
  if (buffer.subarray(0, 2).toString("latin1") !== "PK") {
    if (endRecord) return [];
    return [`it is not a ZIP package, which every .${kind} file is`];
  }
  const label: OoxmlLabel = { tool: "check", format: kind.toUpperCase(), mainPart: "document" };
  try {
    const archive = new SafeZipArchive(buffer, label, { entryLimits: "read" });
    return kind === "zip"
      ? zipProblems(archive, deadlineAtMs)
      : officeProblems(archive, kind as OfficeKind, label, deadlineAtMs);
  } catch (error) {
    return endRecord ? knownFault(error, kind !== "zip") : [ZIP_CUT_OFF];
  }
}

function pdfProblems(buffer: Buffer): string[] {
  // Anywhere in the file: programs open a PDF with other bytes in front of it or behind it.
  if (!buffer.includes("%PDF-")) return ["it does not begin like a PDF (%PDF-)"];
  return buffer.includes("%%EOF") || buffer.includes("startxref") ? [] : [PDF_CUT_OFF];
}

function zipProblems(archive: SafeZipArchive, deadlineAtMs: number): string[] {
  for (const part of archive.names()) {
    if (Date.now() >= deadlineAtMs) return [];
    if (!part.endsWith("/")) archive.readRequired(part, MAX_FILE_BYTES);
  }
  return [];
}

type OfficeKind = "pptx" | "docx" | "xlsx";
const MAIN_TYPES: Readonly<Record<OfficeKind, RegExp>> = {
  pptx: /(?:presentationml\.(?:presentation|slideshow|template)|ms-powerpoint\.\w+\.macroEnabled)\.main\+xml/u,
  docx: /(?:wordprocessingml\.(?:document|template)|ms-word\.\w+\.macroEnabled(?:Template)?)\.main\+xml/u,
  xlsx: /(?:spreadsheetml\.(?:sheet|template)|ms-excel\.\w+\.macroEnabled)\.main\+xml/u,
};
const RELATIONSHIPS_NAMESPACE = "http://schemas.openxmlformats.org/package/2006/relationships";
const RELATIONSHIP_ID_NAMESPACES = [
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  "http://purl.oclc.org/ooxml/officeDocument/relationships",
];

function officeProblems(
  archive: SafeZipArchive,
  kind: OfficeKind,
  label: OoxmlLabel,
  deadlineAtMs: number,
): string[] {
  const names = archive.names();
  // A relation may name a part in another case than the package does.
  const parts = new Map(names.map((name) => [name.toLowerCase(), name]));
  const problems = ["[Content_Types].xml", "_rels/.rels"]
    .filter((part) => !archive.has(part))
    .map((part) => `the package has no ${part}`);
  if (problems.length > 0) return problems;
  if (
    !regExpTest(
      MAIN_TYPES[kind],
      Buffer.from(archive.readRequired("[Content_Types].xml", MAX_PART_BYTES)).toString("utf8"),
    )
  ) {
    problems.push(`[Content_Types].xml does not declare the main part of a .${kind} file`);
  }

  const relations = new Map<string, readonly Relationship[]>();
  for (const name of names) {
    if (Date.now() >= deadlineAtMs) return problems;
    const relationsPart = name.endsWith(".rels");
    if (!relationsPart && !name.endsWith(".xml")) continue;
    try {
      const xml = archive.readRequired(name, MAX_PART_BYTES);
      let root: string | undefined;
      scanNamespacedXml(
        xml,
        {
          start: (element) => {
            root ??= element.namespace;
          },
        },
        label.tool,
      );
      if (!relationsPart) continue;
      if (root !== RELATIONSHIPS_NAMESPACE)
        problems.push(
          `the root of ${shown(name)} has the wrong namespace: it must be xmlns="${RELATIONSHIPS_NAMESPACE}"`,
        );
      const owner =
        name === "_rels/.rels"
          ? ""
          : regExpReplace(name, /_rels\/(?=[^/]*$)/u, "").slice(0, -".rels".length);
      const own = parseRelationships(xml, owner, label);
      relations.set(name.toLowerCase(), own);
      for (const { external, target, id } of own) {
        if (
          external ||
          target === undefined ||
          regExpTest(/(?:^|\/)NULL$/iu, target) ||
          parts.has(target.toLowerCase())
        )
          continue;
        problems.push(
          `${shown(name)} points to ${shown(target)} (${shown(id)}), which is not in the package`,
        );
      }
    } catch (error) {
      problems.push(...knownFault(error, true).map((problem) => `${shown(name)}: ${problem}`));
    }
  }

  const root = relations.get("_rels/.rels");
  const main = root?.find((relation) => relation.type.endsWith("/officeDocument"));
  if (root !== undefined && main === undefined)
    problems.push("_rels/.rels has no officeDocument relation to the main part");
  const mainPart = main?.target === undefined ? undefined : parts.get(main.target.toLowerCase());
  // The rest reads the parts through their relations, so it waits until those are right.
  if (problems.length > 0 || mainPart === undefined) return problems;
  // Undefined for a relations part that is there and was not read: then nothing is said about what it declares.
  const used = (part: string): readonly Relationship[] | undefined => {
    const name = relationshipPartName(part, label).toLowerCase();
    return relations.get(name) ?? (parts.has(name) ? undefined : []);
  };
  problems.push(
    ...undeclaredRelations(
      archive.readRequired(mainPart, MAX_PART_BYTES),
      mainPart,
      used(mainPart),
      label,
    ),
  );
  if (kind === "pptx" && problems.length === 0)
    problems.push(...deckProblems(archive, mainPart, used, parts, label));
  return problems;
}

/** `r:id="rId7"` in a part whose relations have no rId7. */
function undeclaredRelations(
  xml: Uint8Array,
  part: string,
  relations: readonly Relationship[] | undefined,
  label: OoxmlLabel,
): string[] {
  if (relations === undefined) return [];
  const missing = new Set<string>();
  scanNamespacedXml(
    xml,
    {
      start(_, attributes) {
        for (const namespace of RELATIONSHIP_ID_NAMESPACES) {
          for (const attribute of ["id", "embed"]) {
            const id = namespacedAttribute(attributes, namespace, attribute);
            if (id !== undefined && id !== "" && !relations.some((relation) => relation.id === id))
              missing.add(id);
          }
        }
      },
    },
    label.tool,
  );
  return missing.size === 0
    ? []
    : [
        `${shown(part)} uses ${[...missing].slice(0, 5).map(shown).join(", ")}, which ${shown(relationshipPartName(part, label))} does not declare`,
      ];
}

function deckProblems(
  archive: SafeZipArchive,
  mainPart: string,
  used: (part: string) => readonly Relationship[] | undefined,
  parts: ReadonlyMap<string, string>,
  label: OoxmlLabel,
): string[] {
  const relations = used(mainPart);
  if (relations === undefined) return [];
  const slides: string[] = [];
  scanNamespacedXml(
    archive.readRequired(mainPart, MAX_PART_BYTES),
    {
      start(element, attributes) {
        if (element.local !== "sldId") return;
        const id = RELATIONSHIP_ID_NAMESPACES.map((namespace) =>
          namespacedAttribute(attributes, namespace, "id"),
        ).find((value) => value !== undefined);
        const target = relations.find(
          (relation) => relation.id === id && relation.type.endsWith("/slide"),
        )?.target;
        const part = target === undefined ? undefined : parts.get(target.toLowerCase());
        if (part !== undefined) slides.push(part);
      },
    },
    label.tool,
  );
  if (slides.length === 0) return [`${shown(mainPart)} lists no slide (p:sldIdLst)`];
  const problems: string[] = [];
  if (!relations.some((relation) => relation.type.endsWith("/slideMaster")))
    problems.push(
      "the deck has no slide master and no slide layout, which PowerPoint needs to open it",
    );
  let blank = 0;
  slides.forEach((part, index) => {
    const xml = archive.readRequired(part, MAX_PART_BYTES);
    const slide = readSlideShapes(xml, label.tool);
    if (!slide.content && !textBehindSlide(archive, part, used, parts, label)) blank += 1;
    if (slide.unplaced > 0) {
      problems.push(
        `slide ${index + 1} has ${slide.unplaced} text ${slide.unplaced === 1 ? "box" : "boxes"} without a position and size (a:xfrm in p:spPr), so no program can place its text`,
      );
    }
    if (problems.length === 0) problems.push(...undeclaredRelations(xml, part, used(part), label));
  });
  if (blank === slides.length)
    problems.push(
      slides.length === 1 ? "its only slide is empty" : `all ${slides.length} slides are empty`,
    );
  return problems;
}

/** Whether the layout or the master of a slide has text of its own, which the slide shows too. */
function textBehindSlide(
  archive: SafeZipArchive,
  slide: string,
  used: (part: string) => readonly Relationship[] | undefined,
  parts: ReadonlyMap<string, string>,
  label: OoxmlLabel,
): boolean {
  let part: string | undefined = slide;
  for (const kind of ["/slideLayout", "/slideMaster"]) {
    const target: string | undefined = used(part)?.find(({ type }) => type.endsWith(kind))?.target;
    part = target === undefined ? undefined : parts.get(target.toLowerCase());
    if (part === undefined) return false;
    if (readSlideShapes(archive.readRequired(part, MAX_PART_BYTES), label.tool).ownText)
      return true;
  }
  return false;
}

/** Whether a slide shows anything of its own, whether that is text, and how many of its text boxes have no place. A placeholder takes its place from the layout. */
function readSlideShapes(
  xml: Uint8Array,
  tool: string,
): { readonly content: boolean; readonly ownText: boolean; readonly unplaced: number } {
  let content = false;
  let ownText = false;
  let unplaced = 0;
  let shape: { text: boolean; placed: boolean; placeholder: boolean } | undefined;
  scanNamespacedXml(
    xml,
    {
      start({ local }) {
        if (local === "sp") shape = { text: false, placed: false, placeholder: false };
        else if (
          local === "pic" ||
          local === "graphicFrame" ||
          local === "cxnSp" ||
          local === "bg" ||
          local === "contentPart"
        )
          content = true;
        else if (shape !== undefined && local === "xfrm") shape.placed = true;
        else if (shape !== undefined && local === "ph") shape.placeholder = true;
      },
      end({ local }) {
        if (local !== "sp" || shape === undefined) return;
        if (shape.text && !shape.placed && !shape.placeholder) unplaced += 1;
        // A shape without text may be a drawing; an empty placeholder shows nothing.
        if (shape.text || !shape.placeholder) content = true;
        if (shape.text && !shape.placeholder) ownText = true;
        shape = undefined;
      },
      text(text) {
        if (shape !== undefined && text.trim() !== "") shape.text = true;
      },
    },
    tool,
  );
  return { content, ownText, unplaced };
}

/** Faults of the file itself, among the reasons for which the readers stop. Any other reason is a limit of the reader. */
const FILE_FAULT =
  /CRC-32|could not be safely decompressed|decompressed to|malformed (?:XML|relationships|\[Content)|unterminated|mismatched|document root|invalid XML|missing '='|must be quoted|unsupported XML entity|duplicate XML attribute/u;
const READER_LIMIT = /not supported|limit|exceeds its|Unicode/u;
/** This reader knows XML names in ASCII only: `<Prüfung>` is right all the same. */
const FOREIGN_NAME = /^invalid XML (?:element|attribute) name .*[^\x00-\x7f]/u;

function knownFault(error: unknown, office: boolean): string[] {
  const text = regExpReplace(error instanceof Error ? error.message : "", /^check: |\.$/gu, "");
  if (office && text.startsWith("duplicate or case-colliding ZIP part")) return [shown(text)];
  return regExpTest(FILE_FAULT, text) &&
    !regExpTest(READER_LIMIT, text) &&
    !regExpTest(FOREIGN_NAME, text)
    ? [shown(text)]
    : [];
}

/** Names come from the file, so they are kept short and on one line. */
function shown(text: string): string {
  return regExpReplace(text, /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, " ").slice(0, 160);
}

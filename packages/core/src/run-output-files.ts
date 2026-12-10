import { createHash } from "node:crypto";
import { maskKnownCredentialValues } from "./provider-secret-mask.js";

/** At most this many files go out with one reply; each later one becomes a not-sent line. */
export const CHANNEL_FILES_MAX_COUNT = 10;
/** The largest file a reply sends, in bytes (20 MiB). */
export const CHANNEL_FILE_MAX_BYTES = 20 * 1024 * 1024;
/** The most file bytes one reply sends in all (25 MiB). */
export const CHANNEL_FILES_MAX_TOTAL_BYTES = 25 * 1024 * 1024;

/** A file of a channel reply: the structural shape of the gateway's outbound file. */
export interface OutputFile {
  readonly filename: string;
  readonly mimeType: string;
  readonly data: Uint8Array;
}
/** A file of a channel reply that did not go out: the structural shape of the gateway's not-sent file. */
export interface OutputFileNotSent {
  readonly filename: string;
  readonly mimeType?: string;
  readonly bytes?: number;
  readonly reason: "too_large" | "too_many" | "total_too_large" | "platform_type" | "platform_size" | "platform_total" | "permission" | "upload_refused" | "damaged" | "no_file_support";
  readonly platform?: string;
  readonly limitBytes?: number;
  readonly accepted?: string;
}

/** A run output split for a channel reply: the reply text, and the files that go out after it. */
export interface ChannelReplyParts {
  readonly text: string;
  readonly files: readonly OutputFile[];
  /** The files that did not go out, and why; the caller turns them into the notice. */
  readonly notSent: readonly OutputFileNotSent[];
}

/** Agent output is untrusted data: reads own data properties only, so an inherited or getter value reads as undefined. */
export function ownDataField(value: unknown, key: PropertyKey): unknown {
  if (value === null || typeof value !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}
/** The content part types that carry a file: image, audio, video and file. */
export const BINARY_TYPES: ReadonlySet<string> = new Set(["image", "audio", "video", "file"]);
const PART_TYPES: ReadonlySet<string> = new Set(["text", "event", ...BINARY_TYPES]);
/** The own elements of an array of content parts, or undefined when it is not one (an empty array is not one either). */
export function contentParts(value: unknown): readonly object[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const length = ownDataField(value, "length");
  if (typeof length !== "number" || length === 0) return undefined;
  const parts: object[] = [];
  for (let index = 0; index < length; index += 1) {
    const part = ownDataField(value, index), type = ownDataField(part, "type");
    if (part === null || typeof part !== "object" || typeof type !== "string" || !PART_TYPES.has(type)) return undefined;
    parts.push(part);
  }
  return parts;
}

const EXTENSIONS: Readonly<Record<string, string>> = Object.freeze(Object.assign(Object.create(null) as Record<string, string>, {
  "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "application/pdf": ".pdf",
  "application/zip": ".zip", "audio/mpeg": ".mp3", "audio/ogg": ".ogg", "audio/wav": ".wav", "audio/mp4": ".m4a", "video/mp4": ".mp4",
  "text/plain": ".txt", "text/csv": ".csv", "text/markdown": ".md", "application/json": ".json"
}));
/** Declared types kept for a ZIP container (Office documents are ZIP files) and for UTF-8 text. */
const ZIP_TYPES: ReadonlySet<string> = new Set(["application/zip", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.openxmlformats-officedocument.presentationml.presentation"]);
const TEXT_TYPES: ReadonlySet<string> = new Set(["text/plain", "text/csv", "text/markdown", "application/json"]);
const startsWith = (bytes: Uint8Array, prefix: readonly number[], at = 0) => prefix.every((byte, index) => bytes[at + index] === byte);
const ascii = (text: string) => [...text].map(char => char.charCodeAt(0));

/**
 * The MIME type of the bytes, not the declared one alone: a known signature decides it, a ZIP or UTF-8 text keeps a declared
 * type of that family, and anything else is `application/octet-stream`.
 */
export function detectMimeType(bytes: Uint8Array, declared: unknown): string {
  const claimed = typeof declared === "string" ? declared.split(";", 1)[0]!.trim().toLowerCase() : "";
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, ascii("GIF87a")) || startsWith(bytes, ascii("GIF89a"))) return "image/gif";
  if (startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8)) return "image/webp";
  if (startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WAVE"), 8)) return "audio/wav";
  if (startsWith(bytes, ascii("%PDF-"))) return "application/pdf";
  if (startsWith(bytes, ascii("OggS"))) return "audio/ogg";
  if (startsWith(bytes, ascii("ID3"))) return "audio/mpeg";
  if (startsWith(bytes, ascii("ftyp"), 4)) return claimed.startsWith("audio/") ? "audio/mp4" : "video/mp4";
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) return ZIP_TYPES.has(claimed) ? claimed : "application/zip";
  if (TEXT_TYPES.has(claimed) && !bytes.includes(0)) {
    try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); return claimed; } catch { /* not UTF-8 text */ }
  }
  return "application/octet-stream";
}

const MARKUP_CHARACTERS = "<>&\"\\`*~|[]";
const capturedApply = Reflect.apply, capturedReplace = RegExp.prototype[Symbol.replace];
/**
 * Every character that changes how a name reads without being seen: format characters (`\p{Cf}`: zero-width U+200B-U+200D,
 * U+2060, U+FEFF, the bidirectional controls U+200E, U+200F, U+061C, U+202A-U+202E, U+2066-U+2069, the soft hyphen and the
 * rest), control characters, and the line and paragraph separators.
 * The pattern runs through RegExp.prototype[Symbol.replace] captured when this module loads, with `exec` and its flags as its own
 * data properties, so a later change to RegExp.prototype does not decide what the sanitizer drops.
 */
const INVISIBLE: RegExp = Object.defineProperties(/[\p{Cf}\p{Cc}\p{Zl}\p{Zp}]/gu, {
  exec: { value: RegExp.prototype.exec }, flags: { value: "gu" }, global: { value: true }, unicode: { value: true }, hasIndices: { value: false },
  ignoreCase: { value: false }, multiline: { value: false }, dotAll: { value: false }, unicodeSets: { value: false }, sticky: { value: false }
});
const withoutInvisible = (text: string): string => capturedApply(capturedReplace, INVISIBLE, [text, ""]) as string;
/** How many times the masker runs again on a cleaned name; the cleaning only removes characters, so one more pass settles it. */
const MASK_PASSES = 3;

/**
 * The first sanitizer steps, in order: invisible and bidirectional characters dropped, NFKC, the credential masker. The masker also
 * runs on the name as given before them, so a known value that the drop or NFKC would change is masked too. Undefined when the masker throws.
 */
export function foldedAndMasked(raw: string, mask: (text: string) => string): string | undefined {
  try { return mask(withoutInvisible(withoutInvisible(mask(raw)).normalize("NFKC"))); } catch { return undefined; }
}
/** The masker again after a cleaning step, and the cleaning again on what it puts in (`[redacted]`), while either changes the name. */
export function maskedAgain(name: string, mask: (text: string) => string, clean: (text: string) => string): string | undefined {
  let current = name;
  for (let pass = 0; pass < MASK_PASSES; pass += 1) {
    let masked: string;
    try { masked = mask(current); } catch { return undefined; }
    if (masked === current) return current;
    current = clean(withoutInvisible(masked));
  }
  return undefined;
}

/** The last path segment without markup characters, trimmed, at most 255 characters and with no leading dot. */
function attachmentName(name: string, drop: string): string {
  let out = "";
  for (const char of name.slice(Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\")) + 1)) if (!MARKUP_CHARACTERS.includes(char) && !drop.includes(char)) out += char;
  out = Array.from(out.trim()).slice(0, 255).join("");
  while (out.startsWith(".")) out = out.slice(1);
  return out;
}

/**
 * The one sanitizer for a file name that is sent to a platform or shown in a reply: the attachment or upload name, the name in
 * a `Not attached:` notice, and the label of a link. In order: invisible and bidirectional characters are dropped, NFKC folds
 * lookalike characters to their ASCII forms, known credential values are masked (`maskKnownCredentialValues` by default), the
 * last path segment is kept without markup characters (and `drop`), and the masker runs again on the cleaned name. The name
 * carries no zero-width space: the notice adds the link-safe breaks when it shows it (see the gateway's `linkSafeName`). An
 * empty result, or a masker that refuses, gives the kind and the extension of the MIME type, such as `image.png`.
 */
export function channelFilename(value: unknown, type: string, mimeType: string, options?: { readonly drop?: string; readonly mask?: (text: string) => string }): string {
  const fallback = `${type}${EXTENSIONS[mimeType] ?? ""}`, mask = options?.mask ?? maskKnownCredentialValues, drop = options?.drop ?? "";
  const masked = foldedAndMasked(typeof value === "string" ? value : "", mask);
  if (masked === undefined) return fallback;
  const name = maskedAgain(attachmentName(masked, drop), mask, text => attachmentName(text, drop));
  return name !== undefined && name !== "" ? name : fallback;
}


/** Strict standard base64 (no `data:` prefix, no whitespace, padded to a multiple of 4). */
function strictBase64(value: string): boolean {
  return value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
}
/** An http(s) link to show in the text; anything else (a `data:` URL, a relative path) is left out. */
function linkOf(value: unknown): URL | undefined {
  if (typeof value !== "string") return undefined;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return undefined; }
  return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed : undefined;
}
const KIND_PREFIX: Readonly<Record<string, string>> = { image: "Image: ", file: "File: ", audio: "Audio: ", video: "Video: " };
const LINK_NOUNS: Readonly<Record<string, string>> = { image: "image", audio: "audio clip", video: "video", file: "file" };
/**
 * `Open the <name words> <kind>` from a sanitized link label: the extension is dropped and `-`, `_` and `.` read as spaces, so
 * `visits.png` on an image reads `Open the visits image`. A `file` part whose name ends `.pdf` is a `PDF`. With no name words
 * left (or only the kind's own fallback name) it reads `Open the <kind>`.
 */
function describedLabel(label: string, type: string): string {
  const dot = label.lastIndexOf("."), ext = dot > 0 ? label.slice(dot + 1).toLowerCase() : "";
  const words = (dot > 0 ? label.slice(0, dot) : label).replace(/[-_.\s]+/g, " ").trim();
  const noun = type === "file" && ext === "pdf" ? "PDF" : LINK_NOUNS[type] ?? "file";
  return words === "" || words === type ? `Open the ${noun}` : `Open the ${words} ${noun}`;
}
/**
 * The text of a link-only part: a labelled link, with a kind prefix unless the text before it ends with a colon. `plain` writes
 * `Link to label: href`, so the line reads as a link and not as a file, and the platform links the address. `described` writes
 * one markdown link named for the file and its kind, `[Open the visits image](href)`, with no prefix and no bare address.
 */
function linkLine(url: URL, filename: unknown, type: string, before: string | undefined, style: "markdown" | "plain" | "described"): string {
  let segment = "";
  try { segment = decodeURIComponent(url.pathname.slice(url.pathname.lastIndexOf("/") + 1)); } catch { segment = url.pathname.slice(url.pathname.lastIndexOf("/") + 1); }
  const label = channelFilename(typeof filename === "string" && filename !== "" ? filename : segment, type, "", { drop: "()" });
  const href = url.href.replace(/[() ]/g, char => char === " " ? "%20" : char === "(" ? "%28" : "%29");
  if (style === "plain") return `Link to ${label}: ${href}`;
  if (style === "described") return `[${describedLabel(label, type)}](${href})`;
  const prefix = before !== undefined && before.trimEnd().endsWith(":") ? "" : KIND_PREFIX[type] ?? "";
  return `${prefix}[${label}](${href})`;
}
/** The size and MIME type of a base64 string too large to decode, from its length and a 12-byte prefix; nothing else is decoded. */
function undecoded(data: string, declared: unknown): { bytes: number; mimeType?: string } {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0, bytes = Math.floor(data.length * 3 / 4) - padding;
  const head = data.slice(0, 16);
  if (!/^[A-Za-z0-9+/]{16}$/.test(head)) return { bytes };
  const mimeType = detectMimeType(new Uint8Array(Buffer.from(head, "base64")), declared);
  return mimeType === "application/octet-stream" ? { bytes } : { bytes, mimeType };
}


/** What the one walker decides for a file part; the channel reply and the run file listing both read it. */
type PartDecision =
  | { readonly kind: "inline"; readonly filename: string; readonly mimeType: string; readonly bytes: Uint8Array }
  | { readonly kind: "not_sent"; readonly filename: string; readonly mimeType?: string; readonly bytes?: number; readonly reason: "too_large" | "too_many" | "total_too_large" | "damaged"; readonly limitBytes?: number }
  | { readonly kind: "link"; readonly url: URL; readonly filename: unknown }
  | { readonly kind: "none"; readonly url?: string };
type WalkedPart =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "event" }
  | { readonly kind: "file"; readonly fileIndex: number; readonly type: string; readonly decision: PartDecision };

/**
 * Walk the parts of an output once, in part order, and decide each file part. The count, per-file and total caps are applied here
 * and nowhere else. Returns undefined when the output is not content parts.
 */
function walkOutputParts(output: unknown): readonly WalkedPart[] | undefined {
  const parts = contentParts(output) ?? contentParts(ownDataField(output, "content"));
  if (parts === undefined) return undefined;
  const walked: WalkedPart[] = [];
  let total = 0, sent = 0, fileIndex = 0;
  for (const part of parts) {
    const type = ownDataField(part, "type") as string;
    if (type === "text") { const text = ownDataField(part, "text"); walked.push({ kind: "text", text: typeof text === "string" ? text : "" }); continue; }
    if (!BINARY_TYPES.has(type)) { walked.push({ kind: "event" }); continue; }
    const index = fileIndex; fileIndex += 1;
    const push = (decision: PartDecision) => walked.push({ kind: "file", fileIndex: index, type, decision });
    const data = ownDataField(part, "data"), declared = ownDataField(part, "mimeType"), filename = ownDataField(part, "filename");
    if (typeof data !== "string" || data === "") {
      const url = ownDataField(part, "url"), link = linkOf(url);
      push(link !== undefined ? { kind: "link", url: link, filename } : { kind: "none", ...(typeof url === "string" ? { url } : {}) });
      continue;
    }
    // Over a limit before decoding: a base64 string this long holds more than the largest file.
    if (data.length > Math.ceil(CHANNEL_FILE_MAX_BYTES / 3) * 4) {
      const seen = undecoded(data, declared);
      push({ kind: "not_sent", filename: channelFilename(filename, type, seen.mimeType ?? ""), ...(seen.mimeType === undefined ? {} : { mimeType: seen.mimeType }),
        bytes: seen.bytes, reason: "too_large", limitBytes: CHANNEL_FILE_MAX_BYTES });
      continue;
    }
    if (!strictBase64(data)) { push({ kind: "not_sent", filename: channelFilename(filename, type, ""), reason: "damaged" }); continue; }
    const bytes = new Uint8Array(Buffer.from(data, "base64"));
    const mimeType = detectMimeType(bytes, declared), name = channelFilename(filename, type, mimeType);
    const known = { filename: name, mimeType, bytes: bytes.byteLength };
    if (sent >= CHANNEL_FILES_MAX_COUNT) { push({ kind: "not_sent", ...known, reason: "too_many" }); continue; }
    if (bytes.byteLength > CHANNEL_FILE_MAX_BYTES) { push({ kind: "not_sent", ...known, reason: "too_large", limitBytes: CHANNEL_FILE_MAX_BYTES }); continue; }
    if (total + bytes.byteLength > CHANNEL_FILES_MAX_TOTAL_BYTES) { push({ kind: "not_sent", ...known, reason: "total_too_large", limitBytes: CHANNEL_FILES_MAX_TOTAL_BYTES }); continue; }
    total += bytes.byteLength; sent += 1;
    push({ kind: "inline", filename: name, mimeType, bytes });
  }
  return walked;
}

/**
 * Split a run output into reply text and files when it is a content-part array (core `ContentPart[]`), or an object whose
 * own `content` is one. Text parts are joined into the text. An image, audio, video or file part with base64 `data` becomes
 * a file, with its MIME type read from the bytes. A part with only a URL adds a labelled http(s) link to the text, and the URL
 * is not fetched. Event parts are left out. A file past the count, size or total limit, and a part whose data is not base64,
 * is returned in `notSent` with its reason, and the caller words the notice.
 * Any other output returns undefined, and the caller keeps its string or JSON text.
 * `links` sets how that link reads: `"markdown"` (the default) `Image: [visits.png](url)`, the prefix dropped after a colon;
 * `"plain"` `Link to visits.png: url`; `"described"` one markdown link named for the name words and the kind,
 * `[Open the visits image](url)`.
 */
export function splitReplyOutput(output: unknown, options?: { readonly links?: "markdown" | "plain" | "described" }): ChannelReplyParts | undefined {
  const walked = walkOutputParts(output);
  if (walked === undefined) return undefined;
  const pieces: string[] = [], files: OutputFile[] = [], notSent: OutputFileNotSent[] = [];
  for (const part of walked) {
    if (part.kind === "text") { if (part.text !== "") pieces.push(part.text); continue; }
    if (part.kind !== "file") continue;
    const { decision } = part;
    if (decision.kind === "link") pieces.push(linkLine(decision.url, decision.filename, part.type, pieces[pieces.length - 1], options?.links ?? "markdown"));
    else if (decision.kind === "inline") files.push({ filename: decision.filename, mimeType: decision.mimeType, data: decision.bytes });
    else if (decision.kind === "not_sent") {
      const { kind: _kind, ...rest } = decision;
      notSent.push(rest);
    }
  }
  return { text: pieces.join("\n\n"), files, notSent };
}

/** Why an inline file of a run output is listed but not served; the same reasons and limits as a channel reply's not-sent files. */
export interface RunOutputFileNotServable {
  readonly reason: "too_large" | "too_many" | "total_too_large" | "damaged";
  /** The limit it went past, in bytes (absent for too_many and damaged). */
  readonly limitBytes?: number;
}
/** One file of a run's final output (an image, audio, video or file content part). */
export interface RunOutputFile {
  /** The part's position among the file parts of the output (image, audio, video and file parts, counted from 0 in output order); stable for a given output. */
  readonly index: number;
  /** The sanitized file name (the channel files-out sanitizer). */
  readonly name: string;
  /** The type read from the bytes (detectMimeType); `application/octet-stream` for a url entry or bytes of no known type. */
  readonly mediaType: string;
  /** Size in bytes; null for a url entry (it is not fetched) and for damaged data. */
  readonly size: number | null;
  /** Lowercase hex SHA-256 of the bytes; null when the bytes are not decoded (a url entry, a part over 20 MiB, damaged data). */
  readonly sha256: string | null;
  readonly source: "inline" | "url";
  /** The https address of a url entry. */
  readonly url?: string;
  /** Present when an inline file is listed but not served. */
  readonly notServable?: RunOutputFileNotServable;
}
/** The files of a run output, and the count of url-only file parts left out because their scheme is not https. */
export interface RunOutputFileListing {
  readonly files: readonly RunOutputFile[];
  /** File parts with only a url whose scheme is not https (http:, data:, file:, javascript:, relative...): left out of `files` and counted here; nothing is fetched. */
  readonly droppedUrls: number;
}
/** The name, type and decoded bytes of one servable file of a run output. */
export interface RunOutputFileBytes {
  readonly name: string;
  readonly mediaType: string;
  readonly data: Uint8Array;
}

const OCTET_STREAM = "application/octet-stream";
const hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

interface Listed { readonly entry: RunOutputFile; readonly bytes?: Uint8Array }
function listOutput(output: unknown): { readonly listed: readonly Listed[]; readonly droppedUrls: number } {
  const walked = walkOutputParts(output);
  const listed: Listed[] = [];
  let droppedUrls = 0;
  for (const part of walked ?? []) {
    if (part.kind !== "file") continue;
    const { decision, fileIndex: index, type } = part;
    if (decision.kind === "inline") {
      listed.push({ bytes: decision.bytes, entry: { index, name: decision.filename, mediaType: decision.mimeType, size: decision.bytes.byteLength, sha256: hex(decision.bytes), source: "inline" } });
    } else if (decision.kind === "not_sent") {
      const { reason, limitBytes } = decision, damaged = reason === "damaged";
      listed.push({ entry: { index, name: decision.filename, mediaType: damaged ? OCTET_STREAM : decision.mimeType ?? OCTET_STREAM, size: damaged ? null : decision.bytes ?? null, sha256: null, source: "inline",
        notServable: { reason: reason as RunOutputFileNotServable["reason"], ...(limitBytes === undefined ? {} : { limitBytes }) } } });
    } else if (decision.kind === "link") {
      if (decision.url.protocol !== "https:") { droppedUrls += 1; continue; }
      const { url } = decision;
      let segment = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
      try { segment = decodeURIComponent(segment); } catch { /* keep the encoded segment */ }
      const given = typeof decision.filename === "string" && decision.filename !== "" ? decision.filename : segment;
      listed.push({ entry: { index, name: channelFilename(given, type, ""), mediaType: OCTET_STREAM, size: null, sha256: null, source: "url", url: url.href } });
    } else if (ownDataField(decision, "url") !== undefined) droppedUrls += 1;
  }
  return { listed, droppedUrls };
}

/**
 * The files of a run's final output: an image, audio, video or file content part, in output order, with a name, a type read from
 * the bytes, a size and a SHA-256. A url-only part is listed when its scheme is https and counted in `droppedUrls` otherwise;
 * nothing is fetched. The output is a content-part array, or an object whose own `content` is one; any other output has no files.
 */
export function runOutputFileListing(output: unknown): RunOutputFileListing {
  const { listed, droppedUrls } = listOutput(output);
  return { files: listed.map(item => item.entry), droppedUrls };
}

/** The same list as {@link runOutputFileListing}`.files`, as a fresh array. */
export function runOutputFiles(output: unknown): RunOutputFile[] {
  return [...runOutputFileListing(output).files];
}

/** The decoded bytes of the inline file at `index` when it is served; undefined for a url entry, a file that is not servable, or an unknown index. */
export function runOutputFileBytes(output: unknown, index: number): RunOutputFileBytes | undefined {
  if (!Number.isInteger(index) || index < 0) return undefined;
  const found = listOutput(output).listed.find(item => item.entry.index === index);
  if (found?.bytes === undefined) return undefined;
  return { name: found.entry.name, mediaType: found.entry.mediaType, data: found.bytes };
}

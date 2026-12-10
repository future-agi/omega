import type { ContentPart } from "@omega/core";
import { CHANNEL_RUN_BODY_BYTES } from "./channel-run-body.js";

/** The reply for any attachment the channel cannot read. Fixed: nothing from the platform response is echoed. */
export const MEDIA_REFUSAL = "I can't read that file";
/** Hard ceilings. Operator options may lower them, never raise them. */
export const MEDIA_MAX_BYTES = 10 * 1024 * 1024;
export const MEDIA_MAX_ITEMS = 4;
export const MEDIA_TIMEOUT_MS = 30_000;
/**
 * The serve's Studio reads a channel mount's run request with the channel run-body limit (16 MiB, CHANNEL_RUN_BODY_BYTES; the
 * front and A2A keep Studio's 200,000 bytes). Parts that would encode past it are refused here, so the sender gets the fixed
 * reply instead of a run Studio rejects with 413.
 */
export const MEDIA_RUN_BODY_BYTES = CHANNEL_RUN_BODY_BYTES;
const RUN_BODY_OVERHEAD_BYTES = 2_048;

/**
 * Operator limits for inbound media on a channel mount; each is clamped to its hard ceiling. The run request's body limit
 * (MEDIA_RUN_BODY_BYTES, 16 MiB) also applies: base64 grows bytes by a third, so a message carries at most about 12 MiB of files.
 */
export interface ChannelMediaOptions {
  /** Most bytes read per attachment (at most 10 MiB). */
  readonly maxBytes?: number;
  /** Most attachments read per message (at most 4). */
  readonly maxItems?: number;
  /** Per-download timeout in milliseconds (at most 30,000). */
  readonly timeoutMs?: number;
}
/** Effective limits. `runBodyBytes` is always MEDIA_RUN_BODY_BYTES from mediaLimits; no option sets it. */
export interface MediaLimits { readonly maxBytes: number; readonly maxItems: number; readonly timeoutMs: number; readonly runBodyBytes: number }

const clamp = (value: unknown, ceiling: number, minimum: number) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= minimum ? Math.min(value, ceiling) : ceiling;
/** Resolve the effective limits: a missing, malformed or larger value falls back to the ceiling. */
export function mediaLimits(options: ChannelMediaOptions | undefined): MediaLimits {
  const read = (key: keyof ChannelMediaOptions) => options === undefined ? undefined : Object.getOwnPropertyDescriptor(options, key)?.value;
  return { maxBytes: clamp(read("maxBytes"), MEDIA_MAX_BYTES, 1), maxItems: clamp(read("maxItems"), MEDIA_MAX_ITEMS, 0),
    timeoutMs: clamp(read("timeoutMs"), MEDIA_TIMEOUT_MS, 1), runBodyBytes: MEDIA_RUN_BODY_BYTES };
}

/** What a webhook update said about one attachment. Persisted in the inbox, so it holds identifiers only, never bytes or tokens. */
export interface MediaRef {
  /** Platform file identifier (Telegram file_id, WhatsApp media id). */
  readonly id: string;
  /** Declared media type, when the platform gave one. */
  readonly mimeType?: string;
  readonly filename?: string;
  /** Declared size in bytes, when the platform gave one. */
  readonly size?: number;
  /** An attachment kind the channel never reads (video, animation); it is refused. */
  readonly unsupported?: true;
}
/** An inbound event with attachments: `caption` is the text that precedes them. */
export interface MediaFields { readonly media: readonly MediaRef[]; readonly caption: string }

/** A download or classification failure. Carries no detail on purpose. */
export class MediaRefusal extends Error {
  constructor() { super(MEDIA_REFUSAL); }
}
const refuse = (): never => { throw new MediaRefusal(); };

const DOCUMENT_TYPES = new Set(["application/pdf", "text/plain", "text/csv", "application/json"]);
/** The lowercased essence of a declared media type, or undefined when it is not a plain type/subtype. */
export function essenceOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const essence = value.split(";")[0]!.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/.test(essence) ? essence : undefined;
}
/**
 * image/* (not SVG) is an image, audio/* is audio, an allowlisted document type is a file; anything else is undefined.
 * A claimed type names only the family: the bytes decide the exact type (mediaTypeOf).
 */
export function partTypeOf(essence: string | undefined): "image" | "audio" | "file" | undefined {
  if (essence === undefined || essence === "image/svg+xml") return undefined;
  if (essence.startsWith("image/")) return "image";
  if (essence.startsWith("audio/")) return "audio";
  return DOCUMENT_TYPES.has(essence) ? "file" : undefined;
}
// At most 255 code points, no control, format, bidi, surrogate or line-separator characters.
const safeName = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 && value.length <= 510 && [...value].length <= 255 &&
  !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value) ? value : undefined;

const TEXT_TYPES = new Set(["text/plain", "text/csv", "application/json"]);
const startsWith = (bytes: Uint8Array, offset: number, ...values: number[]) => values.every((value, index) => bytes[offset + index] === value);
const ascii = (text: string) => [...text].map(char => char.charCodeAt(0));
/** The media type the bytes themselves show, for the binary types a channel reads; undefined when none matches. */
export function sniffMedia(bytes: Uint8Array): string | undefined {
  if (startsWith(bytes, 0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (startsWith(bytes, 0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (startsWith(bytes, 0, ...ascii("GIF87a")) || startsWith(bytes, 0, ...ascii("GIF89a"))) return "image/gif";
  if (startsWith(bytes, 0, ...ascii("RIFF")) && startsWith(bytes, 8, ...ascii("WEBP"))) return "image/webp";
  if (startsWith(bytes, 0, ...ascii("RIFF")) && startsWith(bytes, 8, ...ascii("WAVE"))) return "audio/wav";
  if (startsWith(bytes, 0, ...ascii("%PDF-"))) return "application/pdf";
  if (startsWith(bytes, 0, ...ascii("OggS"))) return "audio/ogg";
  if (startsWith(bytes, 0, ...ascii("fLaC"))) return "audio/flac";
  if (startsWith(bytes, 0, ...ascii("#!AMR"))) return "audio/amr";
  if (startsWith(bytes, 4, ...ascii("ftyp"))) return audioBrand(bytes) ? "audio/mp4" : undefined;
  if (startsWith(bytes, 0, ...ascii("ID3"))) return "audio/mpeg";
  return frameHeader(bytes);
}
// ISO-BMFF is audio only when its major or a compatible brand is an audio brand; video and HEIC are not.
const AUDIO_BRANDS = new Set(["M4A ", "M4B ", "M4P ", "F4A ", "F4B "]);
function audioBrand(bytes: Uint8Array): boolean {
  const size = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0, end = Math.min(size, bytes.length, 256);
  const brand = (offset: number) => Buffer.from(bytes.subarray(offset, offset + 4)).toString("latin1");
  if (size < 16 || end < 16) return false;
  if (AUDIO_BRANDS.has(brand(8))) return true;
  for (let offset = 16; offset + 4 <= end; offset += 4) if (AUDIO_BRANDS.has(brand(offset))) return true;
  return false;
}
// An MPEG audio or ADTS (AAC) frame header with no reserved field, not only its sync bits.
function frameHeader(bytes: Uint8Array): string | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || (bytes[1]! & 0xe0) !== 0xe0) return undefined;
  const b1 = bytes[1]!, b2 = bytes[2]!;
  if ((b1 & 0x06) === 0) {
    // ADTS: a 12-bit sync, then a sampling-frequency index below 13.
    return (b1 & 0xf0) === 0xf0 && ((b2 >> 2) & 0x0f) < 13 ? "audio/aac" : undefined;
  }
  // MPEG audio: version 01, bitrate index 1111 and sampling-rate index 11 are reserved.
  return ((b1 >> 3) & 0x03) !== 0x01 && (b2 >> 4) !== 0x0f && ((b2 >> 2) & 0x03) !== 0x03 ? "audio/mpeg" : undefined;
}
/** The bytes as UTF-8 text (a leading byte order mark dropped), or undefined when they are not text: invalid UTF-8, a binary
 * type's magic number, or a control byte other than tab, line feed, form feed and carriage return. */
function textOf(bytes: Uint8Array): string | undefined {
  if (sniffMedia(bytes) !== undefined) return undefined;
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return undefined; }
  return bytes.some(byte => byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0c && byte !== 0x0d) ? undefined : text;
}
/** The opaque types a file host answers with when it does not know the type; they claim nothing. */
const OPAQUE_TYPES = new Set(["application/octet-stream", "binary/octet-stream"]);
/**
 * The media type of a downloaded attachment, decided by its bytes. `claimed` (the declared type, else the response's)
 * names the family; the response's own type, when specific, must agree with the bytes too. A text type is kept as
 * claimed after the bytes prove to be text (and JSON to parse); a binary type is relabelled to what the bytes are.
 */
export function mediaTypeOf(claimed: string | undefined, response: string | undefined, bytes: Uint8Array): string | undefined {
  const family = partTypeOf(claimed);
  if (claimed === undefined || family === undefined) return undefined;
  const answered = response === undefined || OPAQUE_TYPES.has(response) ? undefined : response;
  if (TEXT_TYPES.has(claimed)) {
    const text = textOf(bytes);
    if ((answered !== undefined && !TEXT_TYPES.has(answered)) || text === undefined) return undefined;
    if (claimed === "application/json") { try { JSON.parse(text); } catch { return undefined; } }
    return claimed;
  }
  const sniffed = sniffMedia(bytes);
  if (sniffed === undefined || partTypeOf(sniffed) !== family || (answered !== undefined && partTypeOf(answered) !== family)) return undefined;
  return sniffed;
}

/** The body of a download, read under the size ceiling. Throws MediaRefusal on a redirect, an error status or too many bytes. */
export async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  // Redirects are never followed (the request asks for manual handling); any 3xx, or a non-2xx, is a refusal.
  if (response.status < 200 || response.status > 299) { await response.body?.cancel().catch(() => undefined); return refuse(); }
  const declared = response.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) { await response.body?.cancel().catch(() => undefined); return refuse(); }
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { await reader.cancel().catch(() => undefined); return refuse(); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}
/** The JSON body of a small metadata response (getFile, the Graph media lookup), read under a 64 KiB ceiling. */
export async function readJson(response: Response): Promise<unknown> {
  try { return JSON.parse(Buffer.from(await readCapped(response, 65_536)).toString("utf8")); } catch { return refuse(); }
}

/** One fetch with redirects never followed, the mount's abort signal and the per-download timeout. */
export function guardedFetch(doFetch: typeof fetch, closing: AbortSignal, timeoutMs: number) {
  return (url: string, init: RequestInit = {}) => doFetch(url, { ...init, redirect: "manual", signal: AbortSignal.any([closing, AbortSignal.timeout(timeoutMs)]) });
}

/** A downloaded attachment and the type the platform's response gave for it. */
export interface Downloaded { readonly bytes: Uint8Array; readonly contentType: string | undefined }
// What one part adds to the run request besides its base64 data: its keys, type, media type and filename.
const PART_ENVELOPE_BYTES = 128;
/**
 * Resolve every attachment of a message, in order, into inline content parts: the caption first as text, then one part per
 * attachment with base64 data, the media type its bytes show and, for a document, its filename. Never a URL. Any refused,
 * unknown-type, mismatched, oversize, too-many or failed attachment throws MediaRefusal and no part is returned.
 * `download` reads at most the byte cap it is given: the item limit, lowered to what is left of the run request's budget.
 * A download that fails after `closing` aborted rethrows its own error, so a shutdown leaves the message for the next start.
 */
export async function buildMediaParts(fields: MediaFields, limits: MediaLimits,
  download: (ref: MediaRef, maxBytes: number) => Promise<Downloaded>, closing?: AbortSignal): Promise<ContentPart[]> {
  if (fields.media.length > limits.maxItems) return refuse();
  const parts: ContentPart[] = [];
  if (fields.caption !== "") parts.push({ type: "text", text: fields.caption });
  for (const ref of fields.media) {
    if (ref.unsupported === true) return refuse();
    const declared = essenceOf(ref.mimeType);
    // Refuse on a declared type or size before any download, and read no more than the run request still has room for.
    if (declared !== undefined && partTypeOf(declared) === undefined) return refuse();
    const room = limits.runBodyBytes - RUN_BODY_OVERHEAD_BYTES - Buffer.byteLength(JSON.stringify(parts)) - PART_ENVELOPE_BYTES;
    const cap = Math.min(limits.maxBytes, Math.floor(room / 4) * 3);
    if (cap <= 0 || (ref.size !== undefined && ref.size > cap)) return refuse();
    let got: Downloaded;
    try { got = await download(ref, cap); } catch (error) {
      if (closing?.aborted === true) throw error;
      return refuse();
    }
    if (got.bytes.byteLength === 0 || got.bytes.byteLength > cap) return refuse();
    const essence = mediaTypeOf(declared ?? essenceOf(got.contentType), essenceOf(got.contentType), got.bytes), type = partTypeOf(essence);
    if (essence === undefined || type === undefined) return refuse();
    const name = type === "file" ? safeName(ref.filename) : undefined;
    parts.push({ type, data: Buffer.from(got.bytes).toString("base64"), mimeType: essence, ...(name === undefined ? {} : { filename: name }) });
  }
  // Check the whole encoded input, not each item: base64 grows the bytes by a third and every part adds its envelope.
  if (Buffer.byteLength(JSON.stringify(parts)) + RUN_BODY_OVERHEAD_BYTES > limits.runBodyBytes) return refuse();
  return parts;
}

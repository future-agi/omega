import type { ContentPart } from "@omega/core";
import type { InboundAttachment } from "@omega/gateway";

/** The most bytes one inbound file may have. Hosts may set it lower, never higher. */
export const INBOUND_FILE_MAX_BYTES = 10 * 1024 * 1024;
/** The most files one inbound message may carry. Hosts may set it lower, never higher. */
export const INBOUND_FILE_MAX_COUNT = 4;
/**
 * The most bytes all of one message's files may have together. Hosts may set it lower, never higher. As base64 (x 4/3, about
 * 14.7 MiB) with the text and the JSON around it, it fits the 16 MiB channel run-body limit.
 */
export const INBOUND_FILE_MESSAGE_MAX_BYTES = 11 * 1024 * 1024;
/** The longest all of a message's downloads may take, in milliseconds. Hosts may set it lower, never higher. */
export const INBOUND_FILE_TIMEOUT_MS = 30_000;
/** The one reply a channel sends when it cannot read a message's files. It names nothing about the file. */
export const INBOUND_FILE_REFUSAL = "I can't read that file";

/**
 * Limits on files a chat message carries into a run. Each value may only lower the default: a value above it, below 1 or not a
 * whole number makes the channel's configuration invalid.
 */
export interface InboundFileLimits {
  /** Files per message; 1 to 4. */
  readonly maxFiles?: number;
  /** Bytes per file; 1 to 10 MiB. */
  readonly maxFileBytes?: number;
  /** Bytes for all of a message's files together; 1 to 11 MiB. */
  readonly maxMessageBytes?: number;
  /** Milliseconds for all of a message's downloads; 1 to 30000. */
  readonly timeoutMs?: number;
}
type Resolved = { readonly maxFiles: number; readonly maxFileBytes: number; readonly maxMessageBytes: number; readonly timeoutMs: number };

const FILE_TYPES = new Set(["application/pdf", "text/plain", "text/csv", "application/json"]);
const MAX_REDIRECTS = 3;

/** Resolve a channel's limits against the defaults; throws when one is out of range. Reads own fields only. */
export function resolveInboundFileLimits(limits: InboundFileLimits | undefined): Resolved {
  const resolved = { maxFiles: INBOUND_FILE_MAX_COUNT, maxFileBytes: INBOUND_FILE_MAX_BYTES, maxMessageBytes: INBOUND_FILE_MESSAGE_MAX_BYTES, timeoutMs: INBOUND_FILE_TIMEOUT_MS };
  if (limits === undefined) return resolved;
  if (typeof limits !== "object" || limits === null || Array.isArray(limits)) throw new Error("Invalid inbound file limits");
  for (const key of ["maxFiles", "maxFileBytes", "maxMessageBytes", "timeoutMs"] as const) {
    if (!Object.hasOwn(limits, key)) continue;
    const value = limits[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > resolved[key]) throw new Error("Invalid inbound file limits");
    resolved[key] = value;
  }
  return resolved;
}

/** The part type for a declared media type, or undefined when the type is not read. SVG can reference other URLs, so it is not an image. */
function partTypeOf(essence: string): "image" | "audio" | "file" | undefined {
  if (essence === "image/svg+xml") return undefined;
  if (/^image\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(essence)) return "image";
  if (/^audio\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(essence)) return "audio";
  return FILE_TYPES.has(essence) ? "file" : undefined;
}
/** What the bytes themselves are. The declared media type and the response's Content-Type are hints that must agree with it. */
type Sniffed = { readonly type: "image" | "audio" | "file"; readonly mimeType: string; readonly accepts: readonly string[] };
const startsWith = (bytes: Uint8Array, ascii: string, at = 0) => bytes.length >= at + ascii.length && [...ascii].every((char, index) => bytes[at + index] === char.charCodeAt(0));
const TEXT_TYPES: Readonly<Record<string, Sniffed>> = {
  "text/plain": { type: "file", mimeType: "text/plain", accepts: ["text/plain"] },
  "text/csv": { type: "file", mimeType: "text/csv", accepts: ["text/csv", "text/plain"] },
  "application/json": { type: "file", mimeType: "application/json", accepts: ["application/json", "text/json", "text/plain"] }
};
/** The binary kind of `bytes` from its magic number, or undefined for anything else (SVG, HTML, scripts and unknown formats included). */
function sniffBinary(bytes: Uint8Array): Sniffed | undefined {
  if (startsWith(bytes, "\x89PNG\r\n\x1a\n")) return { type: "image", mimeType: "image/png", accepts: ["image/png"] };
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { type: "image", mimeType: "image/jpeg", accepts: ["image/jpeg", "image/jpg", "image/pjpeg"] };
  if (startsWith(bytes, "GIF87a") || startsWith(bytes, "GIF89a")) return { type: "image", mimeType: "image/gif", accepts: ["image/gif"] };
  if (startsWith(bytes, "RIFF") && startsWith(bytes, "WEBP", 8)) return { type: "image", mimeType: "image/webp", accepts: ["image/webp"] };
  if (startsWith(bytes, "RIFF") && startsWith(bytes, "WAVE", 8)) return { type: "audio", mimeType: "audio/wav", accepts: ["audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave"] };
  if (startsWith(bytes, "%PDF-")) return { type: "file", mimeType: "application/pdf", accepts: ["application/pdf"] };
  if (startsWith(bytes, "OggS")) return { type: "audio", mimeType: "audio/ogg", accepts: ["audio/ogg", "application/ogg", "audio/opus", "audio/vorbis"] };
  if (startsWith(bytes, "ID3") || (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)) {
    return { type: "audio", mimeType: "audio/mpeg", accepts: ["audio/mpeg", "audio/mp3", "audio/mpeg3", "audio/x-mpeg-3"] };
  }
  return undefined;
}
/** A text file: valid UTF-8, no NUL, not markup (so not SVG or HTML), and valid JSON when it is declared as JSON. */
function sniffText(bytes: Uint8Array, declared: string): Sniffed | undefined {
  const kind = Object.hasOwn(TEXT_TYPES, declared) ? TEXT_TYPES[declared] : undefined;
  if (kind === undefined || bytes.includes(0)) return undefined;
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return undefined; }
  const lead = text.replace(/^\uFEFF/, "").trimStart();
  if (lead.startsWith("<")) return undefined;
  if (declared === "application/json") { try { JSON.parse(text); } catch { return undefined; } }
  return kind;
}
/**
 * Decide what a downloaded file is from its bytes. The declared type (Slack's mimetype, Teams' file extension) and the response's
 * Content-Type must agree with it; a mismatch, SVG, markup or an unknown format is not read. The part carries the sniffed type.
 */
function classify(bytes: Uint8Array, declared: string, wildcard: boolean, responseType: string): Sniffed | undefined {
  const binary = sniffBinary(bytes);
  const kind = binary ?? (wildcard ? undefined : sniffText(bytes, declared));
  if (kind === undefined) return undefined;
  if (wildcard ? kind.type !== "image" : !kind.accepts.includes(declared) && declared !== kind.mimeType) return undefined;
  // The response may say nothing useful (a generic binary type), but a specific type that disagrees with the bytes is a spoof.
  if (responseType !== "" && responseType !== "application/octet-stream" && responseType !== "binary/octet-stream" && !kind.accepts.includes(responseType)) return undefined;
  return kind;
}

const essenceOf = (value: string | undefined) => (value ?? "").split(";")[0]!.trim().toLowerCase();
// A file name is shown to the model, so keep it short and free of control, format and separator characters.
const cleanName = (value: string | undefined) => {
  const name = [...(value ?? "").replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, "")].slice(0, 255).join("").trim();
  return name.length > 0 ? name : undefined;
};

export interface InboundFileSource {
  /** Transport for the downloads. Each call must pass `redirect` and `signal` through. */
  readonly fetch: typeof fetch;
  /** Whether a URL may be fetched at all: its scheme, host and port. Also applied to every redirect. */
  readonly allowed: (url: URL) => boolean;
  /** The authorization header value for a request to `url` that needs the bot's credential; throwing refuses the message. */
  readonly authorization: (url: URL) => Promise<string>;
  /** Aborted when the channel closes; an abort throws instead of refusing, so the message is retried after a restart. */
  readonly signal: AbortSignal;
  readonly limits: Resolved;
}

const abortable = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> => new Promise<T>((resolve, reject) => {
  if (signal.aborted) { reject(signal.reason); return; }
  const onAbort = () => reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
});

async function download(attachment: InboundAttachment, source: InboundFileSource, signal: AbortSignal, maxFileBytes: number): Promise<{ bytes: Uint8Array; mimeType: string } | undefined> {
  if (attachment.size !== undefined && attachment.size > maxFileBytes) return undefined;
  let url: URL;
  try { url = new URL(attachment.url); } catch { return undefined; }
  if (!source.allowed(url)) return undefined;
  const origin = url.origin, headers = new Headers();
  if (attachment.auth === "bot") headers.set("authorization", await source.authorization(url));
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await abortable(source.fetch(url.href, { method: "GET", headers, redirect: "manual", signal }), signal);
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get("location");
      if (hop === MAX_REDIRECTS || location === null) return undefined;
      try { url = new URL(location, url); } catch { return undefined; }
      // A redirect stays on the same origin, so neither the credential nor the request can leave the allowed host.
      if (url.origin !== origin || !source.allowed(url)) return undefined;
      continue;
    }
    if (!response.ok || response.body === null) { await response.body?.cancel().catch(() => undefined); return undefined; }
    // A login or error page served with status 200 is not the file.
    if (essenceOf(response.headers.get("content-type") ?? undefined) === "text/html") { await response.body.cancel().catch(() => undefined); return undefined; }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxFileBytes) { await response.body.cancel().catch(() => undefined); return undefined; }
    const reader = response.body.getReader(), chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await abortable(reader.read(), signal);
        if (done) break;
        size += value.byteLength;
        if (size > maxFileBytes) return undefined;
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => undefined); }
    return size === 0 ? undefined : { bytes: Buffer.concat(chunks), mimeType: essenceOf(response.headers.get("content-type") ?? undefined) };
  }
  return undefined;
}

/**
 * Download a message's files and return them as inline content parts in order, or `undefined` when the message must be refused:
 * too many files, a type that is not read, a URL outside the allowed hosts, a failed or oversized download, the message's byte
 * budget, bytes that are not the declared type (the part type comes from the bytes), or the time limit.
 * Nothing about a failure is returned. When `source.signal` aborts, this throws instead.
 */
export async function readInboundFiles(attachments: readonly InboundAttachment[], source: InboundFileSource): Promise<ContentPart[] | undefined> {
  const { maxFiles, maxFileBytes, maxMessageBytes, timeoutMs } = source.limits;
  if (attachments.length > maxFiles) return undefined;
  // Teams may declare a pasted image as the wildcard `image/*`; the bytes then decide, and must be an image.
  const wildcard = attachments.map(attachment => essenceOf(attachment.mimeType) === "image/*");
  const types = attachments.map((attachment, index) => wildcard[index] ? "image" as const : partTypeOf(essenceOf(attachment.mimeType)));
  if (types.some(type => type === undefined)) return undefined;
  const limit = new AbortController(), timer = setTimeout(() => limit.abort(), timeoutMs);
  const signal = AbortSignal.any([source.signal, limit.signal]);
  try {
    const parts: ContentPart[] = [];
    // The budget is checked before each download and caps its stream, so no file is read once the message has used it up.
    let used = 0;
    for (const [index, attachment] of attachments.entries()) {
      const room = Math.min(maxFileBytes, maxMessageBytes - used);
      if (room < 1) return undefined;
      const got = await download(attachment, source, signal, room);
      if (got === undefined) return undefined;
      used += got.bytes.byteLength;
      const declared = essenceOf(attachment.mimeType), kind = classify(got.bytes, declared, wildcard[index]!, got.mimeType);
      if (kind === undefined) return undefined;
      const filename = kind.type === "file" ? cleanName(attachment.name) : undefined;
      parts.push({ type: kind.type, data: Buffer.from(got.bytes).toString("base64"), mimeType: kind.mimeType, ...(filename === undefined ? {} : { filename }) });
    }
    return parts;
  } catch {
    source.signal.throwIfAborted();
    return undefined;
  } finally { clearTimeout(timer); }
}

/** The run input for a message: plain text when it has no files, otherwise the text (when any) before the file parts. */
export function inboundRunInput(text: string, parts: readonly ContentPart[]): string | ContentPart[] {
  return parts.length === 0 ? text : [...(text.length > 0 ? [{ type: "text" as const, text }] : []), ...parts];
}

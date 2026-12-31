import { constants as fsConstants, lstatSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import {
  hasGifSignature,
  OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN,
  supportedImageMime,
  VIEW_IMAGE_MAX_BYTES,
  type BinaryPart,
  type ContentPart,
  type SupportedImageMime,
  type TextPart
} from "@omega/core";
import { droppedNames, isRooted, type IsThere, namedAt, type NamedFile } from "./dropped-names.js";
import { type Paste, pastedIn, tidyPaste } from "./pasted-names.js";
import { isPastedPicture } from "./pasted-picture.js";
import { nameOnScreen } from "./terminal-text-sanitizer.js";

/**
 * Omega chat image input (roadmap Phase Q).
 *
 * Pure helpers that detect image references in a user's typed message and turn them into the
 * multimodal `ContentPart[]` the runtime sends to a vision model (mentioned-files.ts reads the files of one message).
 *
 * Content-part shape: this module produces core's exported `ContentPart` union — specifically a
 * `TextPart` (`{ type:"text", text }`) plus, per image, a `BinaryPart` (`{ type:"image", ... }`).
 * It mirrors the established `buildTurnInput` precedent (packages/cli/src/web-command.ts):
 *   - LOCAL file → `{ type:"image", mimeType, data, imageDetail:"original" }` (base64 in `data`; NO `url`). The providers
 *     serialize this into a real vision block — Anthropic as `source:{type:"base64",media_type,data}`
 *     and OpenAI by reconstructing the `data:` URL itself from `mimeType`+`data`. A `data:` URL stuffed
 *     into `url` would BREAK the Anthropic path (its `url` source rejects data: URLs), so we never do that.
 *   - http(s) URL → `{ type:"image", url }` (NO `data`/`mimeType`). The provider fetches the URL; this
 *     module performs NO network I/O.
 */

/** A text content part — re-exported alias of core's `TextPart` for composer convenience. */
export type ChatTextPart = TextPart;
/** An image content part — re-exported alias of core's `BinaryPart` (`type:"image"`). */
export type ImagePart = BinaryPart;
/** The content-part union the composer maps to `RunInput.input` — core's exported `ContentPart`. */
export type ChatContentPart = ContentPart;

/** A detected attachment reference. `value` is the file path (kind "file") or full URL (kind "url"). */
export interface AttachmentRef {
  readonly kind: "file" | "url";
  readonly value: string;
  /** Non-image modalities are explicit so the TUI can check the active model before sending. */
  readonly modality?: Exclude<BinaryPart["type"], "image">;
}

/** Backwards-compatible name for image-only callers. */
export type ImageRef = AttachmentRef;

/** Optional controls for bounded local-image loading. */
export interface ImageLoadOptions {
  readonly signal?: AbortSignal;
  /** In the chat a file is what its bytes say, whatever its name ends with. A script hears of a wrong ending, as ever. */
  readonly byBytes?: true;
  readonly workspaceRoot?: string;
}

/** Bound provider-side URL fetches and local payload accumulation for one submitted user turn. */
export const CHAT_IMAGE_INPUT_MAX_COUNT = OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN;
/** 12 MB raw expands to at most about 16 MB of base64, with request-envelope headroom. */
export const CHAT_IMAGE_INPUT_MAX_RAW_BYTES = 12_000_000;

/**
 * Durable history must never retain a local path, signed URL, or inlined image payload. Keep the
 * user's cleaned prose and a non-replayable marker instead; the actual image is carried only by the
 * current turn's multimodal input.
 */
export function imageAttachmentHistoryText(cleanedText: string, count: number): string {
  const marker =
    `[${count} image attachment${count === 1 ? "" : "s"} supplied for this turn; ` +
    "image data and source references omitted from retained history]";
  const prose = cleanedText.trim();
  return prose.length > 0 ? `${prose}\n\n${marker}` : marker;
}

/** Whether a message of the history came with files, by the line that stands for them there. */
export const cameWithFiles = (text: string): boolean =>
  regExpTest(/\[\d+ (?:image )?attachments? (?:supplied for this turn; |of this message )/u, text);

/**
 * What the chat keeps of a message whose files went along: its words, and the names of the files. The bytes and the places are
 * not kept, so a later question reads what it has no more, and by which name to ask for it. `notSent`: files that were named
 * and that the model did not get. session-first-message.ts and older versions know the mark by its beginning and its end.
 * `hasNames` false: a script, a bot or another program sent it, and its model reads the mark of version 1.14, word for word.
 */
export function attachmentHistoryText(cleanedText: string, sent: readonly string[], notSent: readonly string[] = [], hasNames = true): string {
  const files = (number: number): string => `${number} attachment${number === 1 ? "" : "s"}`;
  if (!hasNames) {
    const supplied = `[${files(sent.length)} supplied for this turn; attachment data and source references omitted from retained history]`;
    const missed = `[${files(notSent.length)} of this message ${notSent.length === 1 ? "was" : "were"} not sent to the model]`;
    return [cleanedText.trim(), sent.length > 0 ? supplied : "", notSent.length > 0 ? missed : ""].filter((part) => part !== "").join("\n\n");
  }
  // A picture from the clipboard has no place that anybody could name.
  const again = sent.every(isPastedPicture) ? "ask for it" : "open the file or ask for it";
  const parts = [
    sent.length === 0 ? "" : `${keptNames(sent)} went along with this message only and ${sent.length === 1 ? "is" : "are"} no longer in view. To see ${sent.length === 1 ? "it" : "them"} again, ${again}`,
    notSent.length === 0 ? "" : `${keptNames(notSent)} ${notSent.length === 1 ? "was" : "were"} not sent to the model`
  ].filter((part) => part !== "");
  const mark = parts.length === 0 ? "" : `[${files(sent.length)} supplied for this turn; ${parts.join(". ")}]`;
  return [cleanedText.trim(), mark].filter((part) => part !== "").join("\n\n");
}

/**
 * A saved message for the person who opens the chat again: the names of its files stand below it, and the mark that
 * {@link attachmentHistoryText} wrote for the model does not. A mark of an earlier version has no names.
 */
export function filesOnScreen(saved: string): string {
  const [mark, count = "", inside = ""] = /\[(\d+) (?:image )?attachments? supplied for this turn; ([^\]]*)\](?:\n\n\[\d+ attachments? of this message (?:was|were) not sent to the model\])?$/u.exec(saved) ?? [];
  if (mark === undefined) return saved;
  const [went = "", left = ""] = inside.includes(" went along with this message only") ? inside.split(/ went along with [^"]*/u) : ["", inside];
  const named = [went, left.replace(/ (?:was|were) not sent to the model$/u, ", not sent")].filter((part) => part !== "" && /"|a picture from the web/u.test(part));
  const files = named.length > 0 ? named.join(" \u00b7 ").replaceAll('"', "") : count === "1" ? "1 file went along" : `${count} files went along`;
  return `${saved.slice(0, -mark.length).trimEnd()}\n${files}`.trim();
}

const LONGEST_KEPT_NAME = 80;

/** Names without their places. Somebody else can have chosen one, so it is quoted, and it cannot end the mark it stands in. */
function keptNames(files: readonly string[]): string {
  const names = files.map((file) => {
    if (/^https?:\/\//iu.test(file)) return "a picture from the web"; // an address can hold a key
    const name = nameOnScreen(file.split(/[\\/]/u).at(-1) ?? "").replace(/\s+/gu, " ").replace(/["\[\]]/gu, "?");
    const signs = Array.from(name);
    const half = LONGEST_KEPT_NAME / 2;
    return `"${signs.length <= LONGEST_KEPT_NAME ? name : `${signs.slice(0, half).join("")}\u2026${signs.slice(-half).join("")}`}"`;
  });
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
}

/**
 * Extension → modality/MIME map. Detection and loading share this table so an attachment can never
 * be recognized by the composer and then rejected merely because the loader guessed a different type.
 * Only media and PDF are binary attachments: an `@notes.md` or `@package.json` mention stays text for
 * the sandboxed file-mention reader, which every provider can take.
 */
const ATTACHMENT_BY_EXT: Readonly<Record<string, { readonly modality: BinaryPart["type"]; readonly mimeType: string }>> = {
  ".png": { modality: "image", mimeType: "image/png" },
  ".jpg": { modality: "image", mimeType: "image/jpeg" },
  ".jpeg": { modality: "image", mimeType: "image/jpeg" },
  ".gif": { modality: "image", mimeType: "image/gif" },
  ".webp": { modality: "image", mimeType: "image/webp" },
  ".wav": { modality: "audio", mimeType: "audio/wav" },
  ".mp3": { modality: "audio", mimeType: "audio/mpeg" },
  ".m4a": { modality: "audio", mimeType: "audio/mp4" },
  ".aac": { modality: "audio", mimeType: "audio/aac" },
  ".ogg": { modality: "audio", mimeType: "audio/ogg" },
  ".flac": { modality: "audio", mimeType: "audio/flac" },
  ".mp4": { modality: "video", mimeType: "video/mp4" },
  ".mov": { modality: "video", mimeType: "video/quicktime" },
  ".webm": { modality: "video", mimeType: "video/webm" },
  ".mkv": { modality: "video", mimeType: "video/x-matroska" },
  ".avi": { modality: "video", mimeType: "video/x-msvideo" },
  ".pdf": { modality: "file", mimeType: "application/pdf" }
};

const MIME_BY_EXT: Readonly<Record<string, SupportedImageMime>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp"
};

const IMAGE_EXTS = Object.keys(MIME_BY_EXT);

/** Lowercased extension (including the dot) of a path-or-url, with any query/fragment stripped. */
function extensionOf(pathOrUrl: string): string {
  // Strip query string and fragment before looking at the extension (e.g. `a.png?size=large#x`).
  const bare = pathOrUrl.replace(/[?#].*$/, "");
  const lastDot = bare.lastIndexOf(".");
  const lastSlash = Math.max(bare.lastIndexOf("/"), bare.lastIndexOf("\\"));
  if (lastDot <= lastSlash) {
    return "";
  }
  return bare.slice(lastDot).toLowerCase();
}

/** Return the attachment descriptor for a path or URL, if its extension is supported. */
function attachmentDescriptor(pathOrUrl: string): { readonly modality: BinaryPart["type"]; readonly mimeType: string } | undefined {
  return ATTACHMENT_BY_EXT[extensionOf(pathOrUrl)];
}

/** The endings of the files that can be attached. */
export const ATTACHMENT_ENDINGS: readonly string[] = Object.keys(ATTACHMENT_BY_EXT);

/** What a file is by its name: a picture, a PDF ("file"), a sound or a film. Undefined for every other file. */
export function attachmentKind(filePath: string): BinaryPart["type"] | undefined {
  return attachmentDescriptor(filePath)?.modality;
}

function looksLikeImagePath(pathOrUrl: string): boolean {
  return IMAGE_EXTS.includes(extensionOf(pathOrUrl));
}

// http(s) URLs. Captured greedily up to whitespace, then trailing prose punctuation is trimmed below.
const URL_RE = /https?:\/\/[^\s]+/g;
// Clipboard/file-completion paths may contain spaces, quotes, Unicode, or backslashes. The producer
// emits `@${JSON.stringify(path)}`; parsing the JSON string keeps the mention unambiguous without a
// shell-like escaping dialect.
const QUOTED_MENTION_RE = /(?<![^\s])@(\"(?:\\.|[^\"\\])*\")/g;
// `@mention` token: `@` followed by a non-whitespace run (a leading `@path/to/file.pdf`).
const MENTION_RE = /(?<![^\s])@([^\s@]+)/g;
/** Trim trailing prose punctuation that a greedy match may have swallowed (e.g. `report.pdf.` → `report.pdf`). */
function trimTrailingPunct(token: string): string {
  return token.replace(/[.,;:!?)\]}'"]+$/, "");
}

interface ShellToken {
  readonly start: number;
  /** End of the token, including a closing quote but excluding following whitespace. */
  readonly end: number;
  /** End of the quoted portion, when the token starts with a quote. */
  readonly quotedEnd?: number;
  readonly value: string;
}

/**
 * Read terminal-pasted tokens while undoing the quoting used by common drag-and-drop producers.
 * This is intentionally a small path parser rather than a shell parser: it only needs single and
 * double quotes plus escaped whitespace, and it never executes or expands anything. A quote opens
 * only at the start of a token and only when it closes later; anywhere else (`here's`) it is text.
 */
function shellPathTokens(text: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let index = 0;

  while (index < text.length) {
    while (index < text.length && /\s/.test(text[index] ?? "")) index += 1;
    if (index >= text.length) break;

    const start = index;
    const pathStart = text[start] === '"' || text[start] === "'" ? start + 1 : start;
    const windowsPath = /^(?:[A-Za-z]:|~)\\|^\\\\/.test(text.slice(pathStart, pathStart + 3));
    const value: string[] = [];
    let quote: '"' | "'" | undefined;
    let quotedEnd: number | undefined;

    const append = (character: string) => value.push(character);
    const isWindowsSeparator = (next: string): boolean =>
      windowsPath && next !== " " && next !== "\t" && next !== '"' && next !== "'";

    while (index < text.length) {
      const character = text[index] ?? "";

      if (quote === undefined) {
        if (/\s/.test(character)) break;
        if (index === start && (character === '"' || character === "'") && text.includes(character, index + 1)) {
          quote = character;
          index += 1;
          continue;
        }
        if (character === "\\" && index + 1 < text.length) {
          const next = text[index + 1] ?? "";
          if (isWindowsSeparator(next)) {
            append(character);
            index += 1;
          } else {
            append(next);
            index += 2;
          }
          continue;
        }
        append(character);
        index += 1;
        continue;
      }

      if (character === quote) {
        quote = undefined;
        quotedEnd = index + 1;
        index += 1;
        continue;
      }
      if (quote === '"' && character === "\\" && index + 1 < text.length) {
        const next = text[index + 1] ?? "";
        if (isWindowsSeparator(next)) {
          append(character);
          index += 1;
        } else {
          append(next);
          index += 2;
        }
        continue;
      }
      append(character);
      index += 1;
    }

    const shellToken = { start, end: index, value: value.join("") };
    tokens.push(quotedEnd === undefined ? shellToken : { ...shellToken, quotedEnd });
  }

  return tokens;
}

/** What the chat window knows about a message, beyond its text. Without it, as for a script or a bot, a file counts in the spellings of version 1.14. */
export interface GivenByPerson {
  /** What was pasted into it, each paste as it came. One that is only a text is judged here. */
  readonly pasted: readonly (string | Paste)[];
  /** The messages of the chat, as it was opened here, that this one was made from. A name in them was read as a word: a file that went along does not stand there. */
  readonly saved?: () => readonly string[];
  readonly isThere: IsThere;
}

/** Judges a paste as it arrived: names of files that are there, or a text. */
export function pasteOf(text: string, isThere: IsThere): Paste {
  const tidy = tidyPaste(text);
  const names = droppedNames(tidy, isThere, { isWanted: (name) => attachmentDescriptor(name) !== undefined, isPictureAddress: looksLikeImagePath });
  return names === undefined ? { text: tidy } : { text: tidy, names };
}

interface DroppedName {
  readonly written: string;
  readonly name: NamedFile;
}

/** The names of all drops by their first word, the longest first: `/a/my shot.png` before `/a/my`. */
function namesByFirstWord(pastes: readonly Paste[]): ReadonlyMap<string, readonly DroppedName[]> {
  const found = new Map<string, DroppedName[]>();
  for (const { text, names = [] } of pastes) {
    for (const name of names) {
      const written = text.slice(name.start, name.end);
      const same = found.get(wordAt(written, 0)) ?? [];
      if (same.some((one) => one.written === written)) continue;
      found.set(wordAt(written, 0), [...same, { written, name }].sort((one, other) => other.written.length - one.written.length));
    }
  }
  return found;
}

function wordAt(text: string, at: number): string {
  const word = /\S+/uy;
  word.lastIndex = at;
  return word.exec(text)?.[0] ?? "";
}

/** Whether a name ends at `at`: behind it the line, a blank, or the signs that end a sentence. */
const endsAt = (text: string, at: number): boolean => /^[.,;:!?)\]}'"]*(?:\s|$)/u.test(text.slice(at, at + 20));

function detectRefs(
  text: string,
  include: (ref: AttachmentRef) => boolean,
  given?: GivenByPerson,
): DetectedAttachments {
  const refs: AttachmentRef[] = [];
  const consumed: Array<{ start: number; end: number }> = [];
  const isConsumed = (start: number, end: number): boolean => consumed.some((c) => start < c.end && end > c.start);
  /** Attach a ref of a supported, asked-for type; false when it is neither, so the text stays in the prompt. */
  const add = (kind: AttachmentRef["kind"], value: string, start: number, end: number, isPicture = false): boolean => {
    const descriptor = attachmentDescriptor(value);
    if (descriptor === undefined && !isPicture) return false;
    const ref = { kind, value, ...(descriptor !== undefined && descriptor.modality !== "image" ? { modality: descriptor.modality } : {}) };
    if (!include(ref)) return false;
    refs.push(ref);
    consumed.push({ start, end });
    return true;
  };

  // A paste that is nothing but names of files is a drop. Every other paste is a text, and what it names stays a word of it.
  const pastes = given === undefined ? [] : given.pasted.map((one) => (typeof one === "string" ? pasteOf(one, given.isThere) : one));
  const { holds: isPasted, isInText } = pastedIn(text, pastes);
  let saved: ReturnType<typeof pastedIn> | undefined;
  const isSavedWord = (start: number, end: number): boolean =>
    (saved ??= pastedIn(text, (given?.saved?.() ?? []).map((row) => ({ text: tidyPaste(row), isOf: "source" })))).holds(start, end);
  const leftInPaste: string[] = [];
  const leftAsWord: string[] = [];
  const askedInPaste: string[] = [];
  const addDropped = (name: NamedFile, start: number, end: number): void => {
    if (isConsumed(start, end) || isPasted(start, end, true)) return;
    // `@` typed before a dropped name goes with it.
    const isMentioned = /(?:^|\s)@$/u.test(text.slice(Math.max(0, start - 2), start));
    add(name.kind, name.value, start - (isMentioned ? 1 : 0), end, name.isPicture);
  };
  for (const { text: drop, names, isOf } of pastes) {
    if (names === undefined || isOf !== undefined) continue;
    for (let at = text.indexOf(drop); at >= 0; at = text.indexOf(drop, at + drop.length))
      for (const name of names) addDropped(name, at + name.start, at + name.end);
  }
  // A drop of which a name was taken out in the message box, and one that came back with an earlier message.
  const dropped = namesByFirstWord(pastes);
  if (dropped.size > 0) {
    for (const { 0: begin, index } of text.matchAll(/(?<!\S)@?["'./~\\A-Za-z]/gu)) {
      const at = index + begin.length - 1;
      const word = wordAt(text, at);
      const names = dropped.get(word) ?? dropped.get(trimTrailingPunct(word)) ?? [];
      const found = names.find(({ written }) => text.startsWith(written, at) && endsAt(text, at + written.length));
      if (found !== undefined) addDropped(found.name, at, at + found.written.length);
    }
  }

  for (const m of text.matchAll(QUOTED_MENTION_RE)) {
    const start = m.index;
    const end = start + m[0].length;
    let path: unknown;
    try { path = JSON.parse(m[1] ?? ""); } catch { continue; }
    if (typeof path === "string" && path.length > 0 && !isConsumed(start, end) && add("file", path, start, end) && isPasted(start, end)) askedInPaste.push(path);
  }

  for (const m of text.matchAll(URL_RE)) {
    const raw = m[0];
    const trimmed = trimTrailingPunct(raw);
    const start = m.index;
    // Only image URLs become attachments; any other link (a page, a README, an mp3) stays in the prose
    // for web_fetch or video_transcript, since providers cannot take a non-image file by URL.
    if (!isConsumed(start, start + raw.length) && trimmed.length > 0 && looksLikeImagePath(trimmed) && !isPasted(start, start + trimmed.length)) add("url", trimmed, start, start + trimmed.length);
  }

  for (const m of text.matchAll(MENTION_RE)) {
    const start = m.index;
    const end = start + m[0].length;
    if (isConsumed(start, end)) continue;
    const value = trimTrailingPunct(m[1] ?? "");
    if (value.length > 0 && add("file", value, start, end) && isPasted(start, start + 1 + value.length)) askedInPaste.push(value);
  }

  // A terminal that does not tell a paste from typing writes a dropped name like typed words, in the same spellings.
  if (given !== undefined) {
    for (const { index: at } of text.matchAll(/(?<!\S)["'./~\\A-Za-z]/gu)) {
      if (isConsumed(at, at + 1) || (leftInPaste.length > MOST_LEFT_NAMES && isInText(at))) continue;
      const name = namedAt(text, at, (value) => attachmentDescriptor(value) !== undefined, given.isThere);
      if (name === undefined || isConsumed(name.start, name.end)) continue;
      const left = isPasted(name.start, name.end) ? leftInPaste : isSavedWord(name.start, name.end) ? leftAsWord : undefined;
      if (left === undefined) add("file", name.value, name.start, name.end);
      else if (!left.includes(name.value)) left.push(name.value);
    }
  }

  // 4) Rooted paths pasted by terminals. Unlike ordinary words, these can be quoted or have spaces
  // escaped with backslashes, so parse the whole token before checking its extension. An
  // unrooted name (`logo.png`, `docs/spec.pdf`) is prose, never an attachment — quoted or not, so
  // a quoted sentence (`"look at /tmp/a.png"`) is re-read word by word instead of taken as a path.
  const pending = shellPathTokens(text).reverse(); // the next one last: taking the first of a long list moves all others each time
  while (pending.length > 0) {
    const token = pending.pop() as ShellToken;
    if (isConsumed(token.start, token.end)) {
      continue;
    }
    let value = token.value;
    let consumedEnd = token.end;
    // Keep punctuation outside an unquoted path in the prompt (`see ./shot.png.`), while a quoted
    // filename may legitimately contain punctuation at its end.
    if (token.quotedEnd === undefined) {
      while (consumedEnd > token.start) {
        const lastSourceCharacter = text[consumedEnd - 1] ?? "";
        if (!/[.,;:!?)\]}'"]/.test(lastSourceCharacter) || !value.endsWith(lastSourceCharacter)) break;
        value = value.slice(0, -1);
        consumedEnd -= 1;
      }
    }
    if (value.length === 0 || value.startsWith("@") || /^https?:\/\//.test(value)) {
      continue;
    }
    if (isRooted(value) && attachmentDescriptor(value) !== undefined && !isPasted(token.start, consumedEnd) && include({ kind: "file", value }) && !isSavedWord(token.start, consumedEnd) && add("file", value, token.start, consumedEnd)) {
      continue;
    }
    if (token.quotedEnd !== undefined) {
      const innerStart = token.start + 1;
      for (const inner of shellPathTokens(text.slice(innerStart, token.quotedEnd - 1)).reverse()) {
        pending.push({
          start: inner.start + innerStart,
          end: inner.end + innerStart,
          ...(inner.quotedEnd === undefined ? {} : { quotedEnd: inner.quotedEnd + innerStart }),
          value: inner.value
        });
      }
    }
  }

  let cleanedText = text;
  if (consumed.length > 0) {
    const sorted = [...consumed].sort((a, b) => a.start - b.start);
    let out = "";
    let cursor = 0;
    for (const span of sorted) {
      if (span.start < cursor) continue;
      out += text.slice(cursor, span.start);
      cursor = span.end;
      // Only the blanks beside the name go with it: a pasted piece of code keeps its own.
      if (given !== undefined) {
        if (/(?:^|\s)$/u.test(out)) cursor += /^[ \t]*/u.exec(text.slice(cursor))![0].length;
        if (/^[ \t]*(?:[.,;:!?]|$)/u.test(text.slice(cursor))) out = out.replace(/[ \t]+$/u, "");
      }
    }
    out += text.slice(cursor);
    cleanedText = out;
  }
  if (given !== undefined) cleanedText = consumed.length > 0 ? cleanedText.trim() : text;
  // The `!` of a markdown image (`![alt](url)`) is no punctuation: the blank before it stays.
  else cleanedText = cleanedText.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+([.,;:!?])(?!\[)/g, "$1").trim();
  // Each file was found together with its place: the model is told that they stand in the order of the message.
  if (given !== undefined) refs.splice(0, refs.length, ...refs.map((ref, at) => ({ ref, start: consumed[at]!.start })).sort((one, other) => one.start - other.start).map(({ ref }) => ref));
  // One that was typed or dropped as well goes along, so nothing was left.
  const gone = new Set(refs.map(({ value }) => resolve(attachmentOnDisk(value))));
  const [pasted, words] = [leftInPaste, leftAsWord].map((left) => left.filter((value) => !gone.has(resolve(attachmentOnDisk(value)))));
  return { refs, cleanedText, ...(pasted!.length > 0 ? { leftInPaste: pasted! } : {}), ...(words!.length > 0 ? { leftAsWord: words! } : {}), ...(askedInPaste.length > 0 ? { askedInPaste } : {}) };
}

export interface DetectedAttachments {
  readonly refs: AttachmentRef[];
  readonly cleanedText: string;
  /** Files that are there and that only a pasted text names, so they do not go along. Left out when there are none. */
  readonly leftInPaste?: readonly string[];
  /** The same for a message of the saved chat that comes back: they went as words the first time too. */
  readonly leftAsWord?: readonly string[];
  /** Files that a pasted text names with `@`: they go along, as everybody means it who writes a message elsewhere. */
  readonly askedInPaste?: readonly string[];
}

/** Detect every supported image, audio, video, PDF, or document attachment; with `wanted` only these, and the others stay in the text. */
export function detectAttachmentRefs(
  text: string,
  wanted: (ref: AttachmentRef) => boolean = () => true,
  given?: GivenByPerson,
): DetectedAttachments {
  return detectRefs(text, wanted, given);
}

const MOST_LEFT_NAMES = 3;

/** The line for the person about files that only a pasted text names, or undefined. A long list is a log, and says nothing about what they want. */
export function leftInPasteLine(names: readonly string[] | undefined, asWord?: readonly string[]): string | undefined {
  const left = names ?? asWord;
  if (left === undefined || left.length > MOST_LEFT_NAMES) return undefined;
  const isOne = left.length === 1;
  const why = names !== undefined
    ? `${isOne ? "stands" : "stand"} in the text you pasted`
    : `went as ${isOne ? "a word" : "words"} the first time too`;
  const [its, them] = isOne ? ["its name", "it"] : ["their names", "them"];
  return `${keptNames(left).replaceAll('"', "")} ${why}, so Omega gets only ${its}. To give ${them} along, drop ${them} here or write @ before the name.`;
}

/** The line about files that went along because a pasted text names them with `@`: the person has perhaps not read that far. */
export function askedInPasteLine(asked: readonly string[] | undefined, sent: readonly string[]): string | undefined {
  const names = [...new Set(asked)].filter((name) => sent.includes(name));
  if (names.length === 0) return undefined;
  const [who, go, them] = names.length === 1 ? [keptNames(names), "goes", "it"] : [names.length > MOST_LEFT_NAMES ? `${names.length} files` : keptNames(names), "go", "them"];
  return `${who!.replaceAll('"', "")} ${go} along, because the text you pasted names ${them} with @.`;
}

/** Where an attached file lies: `~/` or `~\` at the start of its name stands for the home folder. */
export function attachmentOnDisk(name: string): string {
  return /^~[\\/]/.test(name) ? join(homedir(), name.slice(2)) : name;
}

/**
 * Whether an attachment can be read: a web address, or a file that is there. The name of a file that is not there, as in
 * `save the chart as @out.png`, is ordinary text.
 */
export function attachmentIsThere({ kind, value }: AttachmentRef): boolean {
  try {
    return kind === "url" || lstatSync(attachmentOnDisk(value), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true; // It is there and may not be looked at: reading it says why.
  }
}

/** Detect image attachments only, retained for image-specific callers. */
export function detectImageRefs(text: string): { refs: ImageRef[]; cleanedText: string } {
  return detectRefs(text, (ref) => ref.modality === undefined);
}

/** Local image refs only: an image URL is not one and stays in the text. */
const detectLocalImageRefs = (text: string): { refs: ImageRef[]; cleanedText: string } =>
  detectRefs(text, (ref) => ref.modality === undefined && ref.kind === "file");

/**
 * Retained history for a turn sent to a model that cannot see images: image URLs stay as the text the
 * model was sent; local image paths are still omitted and counted in the marker.
 */
export function textOnlyImageHistoryText(text: string): string {
  const { refs, cleanedText } = detectLocalImageRefs(text);
  return refs.length > 0 ? imageAttachmentHistoryText(cleanedText, refs.length) : cleanedText;
}

/**
 * The text with only the LOCAL image refs stripped: what a model that cannot see images gets, so an
 * image URL stays readable as a link instead of being dropped with the image.
 */
export function stripLocalImageRefs(text: string): string {
  return detectLocalImageRefs(text).cleanedText;
}

export function detectLocalAttachmentRefs(text: string): readonly AttachmentRef[] {
  return detectAttachmentRefs(text).refs.filter((ref) => ref.kind === "file");
}

export function detectLocalImageAttachmentRefs(text: string): readonly ImageRef[] {
  return detectImageRefs(text).refs.filter((ref) => ref.kind === "file");
}

/** Cheap predicate for the composer to decide whether to take the multimodal path. */
export function hasImageRefs(text: string): boolean {
  return detectImageRefs(text).refs.length > 0;
}

export function hasAttachmentRefs(text: string): boolean {
  return detectAttachmentRefs(text).refs.length > 0;
}

/** Metadata and the descriptor that proved it, retained until the bounded payload read completes. */
interface PreparedLocalImage {
  readonly modality: BinaryPart["type"];
  readonly mimeType: string;
  readonly filePath: string;
  readonly file: Awaited<ReturnType<typeof open>>;
  readonly size: number;
}

function throwIfImageInputAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const error = new Error("Attachment loading was aborted.");
  error.name = "AbortError";
  throw error;
}

function validateLocalImageSize(filePath: string, size: number, modality: BinaryPart["type"] = "image"): void {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error(`${modality} file has an invalid byte size: "${filePath}"`);
  }
  if (size > VIEW_IMAGE_MAX_BYTES) {
    throw new Error(
      `${modality} exceeds the ${VIEW_IMAGE_MAX_BYTES}-byte attachment cap: "${filePath}". ` +
      "Choose a smaller file before attaching it."
    );
  }
}

function descriptorForLocalAttachment(filePath: string, byBytes?: true): { readonly modality: BinaryPart["type"]; readonly mimeType: string } {
  const descriptor = attachmentDescriptor(filePath) ?? (byBytes === true ? ATTACHMENT_BY_EXT[".png"] : undefined);
  if (descriptor === undefined) {
    throw new Error(`unsupported attachment extension for "${filePath}" (allowed: ${Object.keys(ATTACHMENT_BY_EXT).join(", ")})`);
  }
  return descriptor;
}

/**
 * Reject symlinks (including multi-hop symlink chains and symlinked parent directories) and
 * non-regular files before any file bytes are read.
 */
export async function assertPlainAttachmentFile(
  diskPath: string,
  displayPath: string,
  label: string,
  workspaceRoot?: string,
): Promise<void> {
  const notRegular = (): Error => new Error(`${label} path is not a regular file: "${displayPath}"`);
  const resolvedTarget = resolve(diskPath);
  const checkSegmentsFrom = async (anchor: string, target: string): Promise<void> => {
    const rel = relative(anchor, target);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return;
    let cur = anchor;
    for (const part of rel.split(sep)) {
      if (part === "" || part === ".") continue;
      cur = join(cur, part);
      const entry = await lstat(cur);
      if (entry.isSymbolicLink()) {
        throw notRegular();
      }
    }
  };

  let checkedAncestors = false;
  if (workspaceRoot !== undefined) {
    const resolvedRoot = resolve(workspaceRoot);
    const realRoot = await realpath(resolvedRoot);
    if (resolvedTarget === resolvedRoot || resolvedTarget.startsWith(`${resolvedRoot}${sep}`)) {
      await checkSegmentsFrom(resolvedRoot, resolvedTarget);
      checkedAncestors = true;
    } else if (resolvedTarget === realRoot || resolvedTarget.startsWith(`${realRoot}${sep}`)) {
      await checkSegmentsFrom(realRoot, resolvedTarget);
      checkedAncestors = true;
    } else {
      let dir = dirname(resolvedTarget);
      while (true) {
        const realDir = await realpath(dir).catch(() => undefined);
        if (realDir === realRoot) {
          await checkSegmentsFrom(dir, resolvedTarget);
          checkedAncestors = true;
          break;
        }
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
  }

  if (!checkedAncestors) {
    const home = homedir();
    const anchors = [resolve("."), resolve(tmpdir()), ...(home ? [resolve(home)] : [])];
    let matched = false;
    for (const anchor of anchors) {
      if (resolvedTarget.startsWith(`${anchor}${sep}`)) {
        await checkSegmentsFrom(anchor, resolvedTarget);
        matched = true;
        break;
      }
      const realAnchor = await realpath(anchor).catch(() => undefined);
      if (realAnchor !== undefined && resolvedTarget.startsWith(`${realAnchor}${sep}`)) {
        await checkSegmentsFrom(realAnchor, resolvedTarget);
        matched = true;
        break;
      }
    }
    if (!matched) {
      const parsed = parse(resolvedTarget);
      const parts = resolvedTarget.slice(parsed.root.length).split(sep).filter((part) => part.length > 0);
      if (parts.length > 1) {
        await checkSegmentsFrom(join(parsed.root, parts[0]!), resolvedTarget);
      }
    }
  }

  let meta: Awaited<ReturnType<typeof lstat>>;
  try {
    meta = await lstat(resolvedTarget);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ELOOP") {
      throw notRegular();
    }
    throw err;
  }
  if (!meta.isFile()) {
    throw notRegular();
  }
}

/** Open and validate metadata without allocating or reading the file payload. */
async function prepareLocalImage(
  filePath: string,
  options: ImageLoadOptions = {}
): Promise<PreparedLocalImage> {
  const descriptor = descriptorForLocalAttachment(filePath, options.byBytes);
  const label = descriptor.modality === "image" ? "image" : "attachment";
  throwIfImageInputAborted(options.signal);
  const diskPath = attachmentOnDisk(filePath);

  // Reject symlinks (including multi-hop chains and symlinked parent directories), named pipes,
  // sockets, devices, and directories before open(), then open with O_NOFOLLOW | O_NONBLOCK and
  // verify fstat() so path swaps cannot bypass the check.
  try {
    await assertPlainAttachmentFile(diskPath, filePath, label, options.workspaceRoot);
    throwIfImageInputAborted(options.signal);
    const pathMetadata = await lstat(diskPath);
    throwIfImageInputAborted(options.signal);
    if (!pathMetadata.isFile()) {
      throw new Error(`${label} path is not a regular file: "${filePath}"`);
    }
    validateLocalImageSize(filePath, pathMetadata.size, descriptor.modality);
  } catch (err) {
    throwIfImageInputAborted(options.signal);
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`could not read ${label} file "${filePath}": ${reason}`);
  }

  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(diskPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | fsConstants.O_NONBLOCK);
  } catch (err) {
    throwIfImageInputAborted(options.signal);
    const reason = (err as NodeJS.ErrnoException | undefined)?.code === "ELOOP"
      ? `${label} path is not a regular file: "${filePath}"`
      : err instanceof Error ? err.message : String(err);
    throw new Error(`could not read ${label} file "${filePath}": ${reason}`);
  }

  try {
    throwIfImageInputAborted(options.signal);
    const metadata = await file.stat();
    throwIfImageInputAborted(options.signal);
    if (!metadata.isFile()) {
      throw new Error(`${label} path is not a regular file: "${filePath}"`);
    }
    validateLocalImageSize(filePath, metadata.size, descriptor.modality);
    return { filePath, file, size: metadata.size, modality: descriptor.modality, mimeType: descriptor.mimeType };
  } catch (err) {
    await file.close().catch(() => undefined);
    throwIfImageInputAborted(options.signal);
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`could not read ${label} file "${filePath}": ${reason}`);
  }
}

/**
 * Read a metadata-admitted descriptor with one extra byte to detect post-stat growth. The allocation
 * is capped at `VIEW_IMAGE_MAX_BYTES + 1`; oversized sparse files were already rejected by metadata.
 */
async function readPreparedLocalImage(
  prepared: PreparedLocalImage,
  options: ImageLoadOptions = {}
): Promise<Buffer> {
  throwIfImageInputAborted(options.signal);
  const bytes = Buffer.allocUnsafe(prepared.size + 1);
  try {
    let offset = 0;
    while (offset < bytes.byteLength) {
      throwIfImageInputAborted(options.signal);
      const result = await prepared.file.read(bytes, offset, bytes.byteLength - offset, null);
      throwIfImageInputAborted(options.signal);
      if (result.bytesRead === 0) break;
      offset += result.bytesRead;
    }
    if (offset > VIEW_IMAGE_MAX_BYTES) {
      throw new Error(
        `${prepared.modality} exceeds the ${VIEW_IMAGE_MAX_BYTES}-byte attachment cap: "${prepared.filePath}". ` +
        "Choose a smaller file before attaching it."
      );
    }
    if (offset !== prepared.size) {
      throw new Error(`${prepared.modality} file changed while it was being read: "${prepared.filePath}"`);
    }
    return bytes.subarray(0, offset);
  } catch (err) {
    throwIfImageInputAborted(options.signal);
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`could not read ${prepared.modality === "image" ? "image" : "attachment"} file "${prepared.filePath}": ${reason}`);
  }
}

async function loadPreparedLocalImagePart(
  prepared: PreparedLocalImage,
  options: ImageLoadOptions = {}
): Promise<ImagePart> {
  const bytes = await readPreparedLocalImage(prepared, options);
  throwIfImageInputAborted(options.signal);
  return attachmentPartOf(bytes, prepared.filePath, options.byBytes);
}

/** The part that carries the file `filePath` to the model. Throws when `bytes` are too many, or not the picture its name says; `byBytes`: see {@link ImageLoadOptions}. */
export function attachmentPartOf(bytes: Uint8Array, filePath: string, byBytes?: true): BinaryPart {
  const { modality, mimeType: named } = descriptorForLocalAttachment(filePath, byBytes);
  validateLocalImageSize(filePath, bytes.byteLength, modality);
  const data = Buffer.from(bytes).toString("base64");
  const picture = byBytes === true ? supportedImageMime(bytes) : undefined;
  if (picture !== undefined) return { type: "image", mimeType: picture, data, imageDetail: "original" };
  if (byBytes === true && modality === "image" && Buffer.from(bytes.subarray(0, 5)).toString("latin1") === "%PDF-") {
    return { type: "file", mimeType: "application/pdf", data, filename: `${basename(filePath)}.pdf` };
  }
  if (modality !== "image") {
    if (!isWhatItsNameSays(filePath, bytes)) throw new Error(`file bytes are not what the name says: "${filePath}"`);
    return { type: modality, mimeType: named, data, ...(modality === "file" ? { filename: basename(filePath) } : {}) };
  }
  const mimeType = supportedImageMime(bytes);
  if (mimeType === undefined) {
    if (hasGifSignature(bytes)) {
      throw new Error(
        `animated or malformed GIF image is not supported: "${filePath}". ` +
        "Export a single frame as PNG, JPEG, or WebP."
      );
    }
    throw new Error(`file bytes are not a supported PNG, JPEG, GIF, or WebP image: "${filePath}"`);
  }
  if (mimeType !== named) {
    throw new Error(
      `image extension/signature mismatch for "${filePath}": ` +
      `extension declares ${named}, bytes are ${mimeType}`
    );
  }
  return { type: "image", mimeType, data, imageDetail: "original" };
}

/**
 * Turn one detected ref into an image `ContentPart`. For a URL, pass it straight through as
 * `{ type:"image", url, imageDetail:"original" }` (no fetch — the provider fetches it). For a file,
 * bounded-read and validate its bytes before base64 encoding. Fail-closed: throws a clear Error on an
 * unknown extension, extension/signature mismatch, animated GIF, oversized file, or read failure.
 */
export async function loadAttachmentPart(ref: AttachmentRef, options: ImageLoadOptions = {}): Promise<BinaryPart> {
  throwIfImageInputAborted(options.signal);
  const descriptor = attachmentDescriptor(ref.value) ?? (options.byBytes === true && ref.kind === "file" ? descriptorForLocalAttachment(ref.value, true) : undefined);
  if (descriptor === undefined) {
    throw new Error(`unsupported attachment extension for "${ref.value}"`);
  }
  if (ref.kind === "url") {
    return {
      type: descriptor.modality,
      url: ref.value,
      mimeType: descriptor.mimeType,
      ...(descriptor.modality === "image" ? { imageDetail: "original" } : {})
    };
  }
  const prepared = await prepareLocalImage(ref.value, options);
  try {
    return await loadPreparedLocalImagePart(prepared, options);
  } finally {
    await prepared.file.close().catch(() => undefined);
  }
}

export async function loadImagePart(ref: ImageRef, options: ImageLoadOptions = {}): Promise<ImagePart> {
  if (ref.kind === "url") return { type: "image", url: ref.value, imageDetail: "original" };
  const part = await loadAttachmentPart(ref, options);
  if (part.type !== "image") {
    throw new Error(`attachment is ${part.type}, not an image: "${ref.value}"`);
  }
  return part;
}
import { regExpTest } from "../own-fields.js"; // last, so that no line above moves

/** A key or a note under the name of a PDF, a sound or a film does not pass for one. Pictures are looked at where they are read. */
export function isWhatItsNameSays(name: string, given: Uint8Array): boolean {
  const bytes = Buffer.from(given.buffer, given.byteOffset, given.byteLength);
  const at = (begin: number, text: string): boolean =>
    bytes.subarray(begin, begin + text.length).toString("latin1") === text;
  // A frame of MPEG audio begins with eleven set bits; the layer 0 of AAC (ADTS) lies among them.
  const isMpegFrame = bytes.length > 1 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0;
  switch (extname(name).toLowerCase()) {
    case ".pdf":
      return bytes.subarray(0, 1024).includes("%PDF-"); // readers take a few bytes before it
    case ".wav":
      return (at(0, "RIFF") || at(0, "RF64")) && at(8, "WAVE");
    case ".avi":
      return at(0, "RIFF") && at(8, "AVI ");
    case ".mp3":
    case ".aac":
      return at(0, "ID3") || at(0, "ADIF") || isMpegFrame;
    case ".ogg":
      return at(0, "OggS");
    case ".flac":
      return at(0, "fLaC") || at(0, "ID3");
    case ".m4a":
    case ".mp4":
    case ".mov":
      return ["ftyp", "moov", "mdat", "wide", "free", "skip"].some((box) => at(4, box));
    case ".webm":
    case ".mkv":
      return bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    default:
      return attachmentKind(name) === "image";
  }
}

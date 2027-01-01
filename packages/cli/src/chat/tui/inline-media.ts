/**
 * Inline terminal media helpers: detect local image references in user messages and tool results,
 * convert the active theme ground to RGB for alpha compositing, and bind chat-wide picture lookup
 * and terminal graphics probing once per chat session.
 */
import path from "node:path";
import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { detectLocalImageAttachmentRefs } from "../image-input.js";
import {
  askForPictures,
  askTmuxHere,
  type Cells,
  createPictures,
  type Pictures,
  terminalForPictures,
} from "./pictures-here.js";
import { type Colour } from "./small-picture.js";
import { parseImageProtocolOverride } from "./terminal-images.js";
import { writeTtyControlSequence } from "./terminal-input.js";
import type { TuiColorCapability, TuiTheme } from "./theme.js";
import type { TuiMessage } from "./types.js";
import { type ChatPicturesValue, pictureLooks } from "./components/Picture.js";

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp)$/iu;
const IMAGE_EXT_ANY_RE = /\.(?:png|jpe?g|gif|webp|bmp)/iu;
const MAX_MEDIA_PER_MESSAGE = 2;

const LEADING_PATH_TRIM = new Set(['"', "'", "`", "(", "<", "["]);
const TRAILING_PATH_TRIM = new Set([")", '"', "'", "`", ">", "]", ",", ".", ":", ";", "!", "?"]);
const QUOTED_BOUNDARY = new Set([" ", "\t", "\r", "\n", "\f", "\v", "(", "[", "{"]);
const BARE_LEFT_BOUNDARY = new Set([" ", "\t", "\r", "\n", "\f", "\v", "(", "[", "{", '"', "'", "`"]);
const BARE_RIGHT_BOUNDARY = new Set([" ", "\t", "\r", "\n", "\f", "\v", ")", "]", "}", '"', "'", "`", ",", ";", ":", "!", "?"]);

function isBarePathStartChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    ch === "_" ||
    ch === "." ||
    ch === "/" ||
    ch === "~" ||
    ch === "-"
  );
}

function isBarePathChar(ch: string): boolean {
  return isBarePathStartChar(ch) || ch === "+";
}

function hasImageExtension(candidate: string): boolean {
  const dot = candidate.lastIndexOf(".");
  if (dot <= 0 || candidate.length - dot > 5) return false;
  return IMAGE_EXT_RE.test(candidate.slice(dot));
}

/** O(n) linear extractor for Markdown image syntax `![alt](path.ext)`. */
function extractMarkdownImageTokens(text: string): string[] {
  const out: string[] = [];
  const n = text.length;
  let pos = 0;
  while (pos < n) {
    const open = text.indexOf("![", pos);
    if (open === -1) break;
    const closeBracket = text.indexOf("]", open + 2);
    if (closeBracket === -1) break;
    if (closeBracket + 1 >= n || text[closeBracket + 1] !== "(") {
      pos = closeBracket + 1;
      continue;
    }
    const pathStart = closeBracket + 2;
    const closeParen = text.indexOf(")", pathStart);
    if (closeParen === -1) break;
    const nlCr = text.indexOf("\r", pathStart);
    const nlLf = text.indexOf("\n", pathStart);
    const nextNl =
      nlCr === -1 ? nlLf : nlLf === -1 ? nlCr : Math.min(nlCr, nlLf);
    if (nextNl !== -1 && nextNl < closeParen) {
      pos = nextNl + 1;
      continue;
    }
    const candidate = text.slice(pathStart, closeParen);
    if (candidate.length > 0 && hasImageExtension(candidate)) {
      out.push(candidate);
    }
    pos = closeParen + 1;
  }
  return out;
}

/** O(n) linear extractor for quoted image tokens (`"path.png"`, `@"path.png"`, `'path.png'`). */
function extractQuotedImageTokens(text: string): string[] {
  const out: string[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'") {
      const beforeIdx = i > 0 && text[i - 1] === "@" ? i - 2 : i - 1;
      const validLeft = beforeIdx < 0 || QUOTED_BOUNDARY.has(text[beforeIdx]!);
      if (validLeft) {
        let j = i + 1;
        while (j < n && text[j] !== ch && text[j] !== "\r" && text[j] !== "\n") {
          j += 1;
        }
        if (j < n && text[j] === ch) {
          const candidate = text.slice(i + 1, j);
          if (candidate.length > 0 && hasImageExtension(candidate)) {
            out.push(candidate);
            i = j + 1;
            continue;
          }
          i = j;
          continue;
        }
        i = j + 1;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

/** O(n) linear extractor for bare image path tokens (`path/to/img.png`, `@img.jpg`). */
function extractBareImageTokens(text: string): string[] {
  const out: string[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const validLeft = i === 0 || BARE_LEFT_BOUNDARY.has(text[i - 1]!);
    if (!validLeft) {
      i += 1;
      continue;
    }
    let start = i;
    let cursor = i;
    if (text[cursor] === "@") cursor += 1;
    if (cursor < n && isBarePathStartChar(text[cursor]!)) {
      cursor += 1;
      while (cursor < n && isBarePathChar(text[cursor]!)) cursor += 1;
      if (cursor === n || BARE_RIGHT_BOUNDARY.has(text[cursor]!)) {
        const token = text.slice(start, cursor);
        if (hasImageExtension(token)) out.push(token);
      }
      i = cursor;
      continue;
    }
    i += 1;
  }
  return out;
}

export interface MediaRef {
  readonly display: string;
  readonly title: string;
}

/** True when `filePath` ends with an inline-renderable raster image extension. */
export function isImageFilePath(filePath: string): boolean {
  const trimmed = filePath.trim();
  let start = 0;
  let end = trimmed.length;
  while (start < end && LEADING_PATH_TRIM.has(trimmed[start]!)) start += 1;
  while (end > start && TRAILING_PATH_TRIM.has(trimmed[end - 1]!)) end -= 1;
  const clean = trimmed.slice(start, end);
  return clean !== "" && !/^[a-z][a-z0-9+.-]*:\/\//iu.test(clean) && hasImageExtension(clean);
}

/** Unescape a JSON-quoted path inserted by clipboard Ctrl-V paste (`@"/tmp/my shot.png"`). */
function unquoteImageCandidate(raw: string): string {
  const trimmed = raw.trim().replace(/^@/u, "");
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed.trim();
    } catch {
      return trimmed.slice(1, -1).trim();
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/** Up to 2 deduplicated local image references from a user message (dropped, pasted, `@`-mentioned, or named). */
export function extractUserImagePaths(text: string): readonly MediaRef[] {
  if (!IMAGE_EXT_ANY_RE.test(text)) return [];
  const seen = new Set<string>();
  const out: MediaRef[] = [];
  const add = (candidate: string): void => {
    const raw = unquoteImageCandidate(candidate);
    if (raw === "" || seen.has(raw) || /^[a-z][a-z0-9+.-]*:\/\//iu.test(raw)) return;
    if (!IMAGE_EXT_RE.test(raw)) return;
    seen.add(raw);
    out.push({ display: raw, title: path.basename(raw) });
  };
  for (const ref of detectLocalImageAttachmentRefs(text)) {
    add(ref.value);
    if (out.length >= MAX_MEDIA_PER_MESSAGE) return out;
  }
  for (const captured of extractQuotedImageTokens(text)) {
    add(captured);
    if (out.length >= MAX_MEDIA_PER_MESSAGE) return out;
  }
  for (const token of extractBareImageTokens(text)) {
    add(token);
    if (out.length >= MAX_MEDIA_PER_MESSAGE) break;
  }
  return out;
}

const IMAGE_PATH_FIELD_KEYS = [
  "path",
  "filePath",
  "file_path",
  "outputPath",
  "output_path",
  "screenshotPath",
  "screenshot_path",
  "imagePath",
  "image_path",
  "artifactPath",
  "savedTo",
  "file",
  "image",
] as const;

/** Up to 2 deduplicated local image paths produced or saved by a successful tool call. */
export function extractToolImagePaths(tool: NonNullable<TuiMessage["tool"]>): readonly MediaRef[] {
  if (tool.state !== "ok") return [];
  const candidates: string[] = [];
  if (tool.detail !== undefined && isImageFilePath(tool.detail))
    candidates.push(unquoteImageCandidate(tool.detail));

  const collectFromText = (text: string): void => {
    for (const captured of extractMarkdownImageTokens(text)) {
      if (isImageFilePath(captured)) candidates.push(unquoteImageCandidate(captured));
    }
    for (const captured of extractQuotedImageTokens(text)) {
      if (isImageFilePath(captured)) candidates.push(unquoteImageCandidate(captured));
    }
    for (const token of extractBareImageTokens(text)) {
      if (isImageFilePath(token)) candidates.push(unquoteImageCandidate(token));
    }
  };

  const collectFields = (record: Record<string, unknown>): void => {
    for (const key of IMAGE_PATH_FIELD_KEYS) {
      if (!Object.hasOwn(record, key)) continue;
      const val = record[key];
      if (typeof val === "string" && isImageFilePath(val)) candidates.push(unquoteImageCandidate(val));
    }
    for (const listKey of ["files", "images", "artifacts", "content"] as const) {
      if (!Object.hasOwn(record, listKey)) continue;
      const list = record[listKey];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (typeof item === "string" && isImageFilePath(item)) {
          candidates.push(unquoteImageCandidate(item));
        } else if (typeof item === "object" && item !== null && !Array.isArray(item)) {
          const itemRec = item as Record<string, unknown>;
          for (const key of IMAGE_PATH_FIELD_KEYS) {
            if (!Object.hasOwn(itemRec, key)) continue;
            const val = itemRec[key];
            if (typeof val === "string" && isImageFilePath(val)) candidates.push(unquoteImageCandidate(val));
          }
          if (typeof itemRec.text === "string" && IMAGE_EXT_ANY_RE.test(itemRec.text)) {
            collectFromText(itemRec.text);
          }
        }
      }
    }
  };

  for (const source of [tool.raw, tool.output]) {
    if (source === undefined || source.length === 0 || !IMAGE_EXT_ANY_RE.test(source)) continue;
    const trimmed = source.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (typeof entry === "string" && isImageFilePath(entry)) {
              candidates.push(unquoteImageCandidate(entry));
            } else if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
              collectFields(entry as Record<string, unknown>);
            }
          }
        } else if (typeof parsed === "object" && parsed !== null) {
          const obj = parsed as Record<string, unknown>;
          collectFields(obj);
          for (const nestedKey of ["result", "data", "artifact", "output"] as const) {
            if (!Object.hasOwn(obj, nestedKey)) continue;
            const nested = obj[nestedKey];
            if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
              collectFields(nested as Record<string, unknown>);
            }
          }
        }
        continue;
      } catch {
        // Fall through to plain-text path extraction when output starts with `{` or `[` but is not JSON.
      }
    }
    collectFromText(trimmed);
  }

  const seen = new Set<string>();
  const out: MediaRef[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    out.push({ display: candidate, title: path.basename(candidate) });
    if (out.length >= MAX_MEDIA_PER_MESSAGE) break;
  }
  return out;
}

/** Parse `#rrggbb` into an RGB triple for transparent PNG compositing against the active page ground. */
export function themeGroundRgb(theme: TuiTheme): Colour {
  const hex = theme.ground ?? theme.panel ?? "#111217";
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/iu.exec(hex.trim());
  if (match === null) return [17, 18, 23];
  return [
    Number.parseInt(match[1]!, 16),
    Number.parseInt(match[2]!, 16),
    Number.parseInt(match[3]!, 16),
  ];
}

export interface UseChatPicturesOptions {
  /** Only probe real local interactive chats (false for remote sessions or plain/mono output). */
  readonly enabled: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly colorCapability: TuiColorCapability;
  readonly isPlain: boolean;
  readonly stdout: NodeJS.WriteStream;
  readonly theme: TuiTheme;
  readonly window: Cells;
  readonly busy: boolean;
}

/**
 * Probes terminal graphics support (Kitty Unicode placeholders, tmux passthrough, or clean ANSI
 * half-block fallback on truecolor/256-color terminals without native graphics), holds the shared
 * picture cache, and cleans up all uploaded terminal images on unmount.
 * Even on non-graphics/plain terminals, exposes `looks` so fallback rows still show real dimensions & kB size.
 */
export function useChatPictures(options: UseChatPicturesOptions): ChatPicturesValue | undefined {
  const { enabled, env, colorCapability, isPlain, stdout, theme, window, busy } = options;
  const [pictures, setPictures] = useState<Pictures | undefined>(undefined);
  const [revision, bump] = useReducer((n: number) => n + 1, 0);
  const themeRef = useRef(theme);
  themeRef.current = theme;

  useEffect(() => {
    if (!enabled || isPlain || colorCapability === "mono" || stdout.isTTY !== true) return;
    if ((env["NO_COLOR"] ?? "") !== "") return;
    const override = parseImageProtocolOverride(env);
    if (override === "none") return;

    let active = true;
    let owned: Pictures | undefined;
    // iTerm2 is 24-bit truecolor even when COLORTERM is omitted.
    const depth =
      colorCapability === "truecolor" || env["TERM_PROGRAM"] === "iTerm.app"
        ? "truecolor"
        : colorCapability === "ansi256"
          ? "ansi256"
          : "ansi16";

    const activateFallback = (
      protocol: "halfblock" | "iterm2" | "sixel",
      isInTmux = (env["TMUX"] ?? "") !== "",
    ): void => {
      if (!active || depth === "ansi16") return;
      owned = createPictures({
        here: {
          cell: { width: 8, height: 17 },
          isInTmux,
          terminal: env["TERM_PROGRAM"] || env["TERM"] || "terminal",
          protocol,
          depth,
        },
        ground: () => themeGroundRgb(themeRef.current),
        output: terminalForPictures(stdout),
      });
      setPictures(owned);
    };

    if (override === "halfblock" || override === "iterm2" || override === "sixel") {
      activateFallback(override);
      return () => {
        active = false;
        owned?.end();
        setPictures(undefined);
      };
    }

    askForPictures(
      {
        env,
        depth,
        isTTY: true,
        isPlain,
        write: (question) => writeTtyControlSequence(stdout, question),
        askTmux: askTmuxHere,
      },
      (here) => {
        if (!active) return;
        if (typeof here === "string") {
          // Graceful ANSI truecolor/256-color half-block fallback for tmux without passthrough,
          // Terminal.app, VS Code, Alacritty, Warp, Zed, iTerm2 < 3.7.10, and unknown terminals.
          if ((here === "terminal" || here === "tmux") && (depth === "truecolor" || depth === "ansi256")) {
            activateFallback("halfblock", here === "tmux" || (env["TMUX"] ?? "") !== "");
          }
          return;
        }
        owned = createPictures({
          here,
          ground: () => themeGroundRgb(themeRef.current),
          output: terminalForPictures(stdout),
        });
        setPictures(owned);
      },
    );
    return () => {
      active = false;
      owned?.end();
      setPictures(undefined);
    };
  }, [enabled, isPlain, colorCapability, stdout, env]);

  const looks = useMemo(() => pictureLooks(pictures, bump), [pictures]);
  const wasBusy = useRef(busy);
  useEffect(() => {
    if (wasBusy.current && !busy) looks.again();
    wasBusy.current = busy;
  }, [busy, looks]);

  return useMemo(
    () => (enabled ? { pictures, looks, window, revision } : undefined),
    [enabled, pictures, looks, window.columns, window.rows, revision],
  );
}

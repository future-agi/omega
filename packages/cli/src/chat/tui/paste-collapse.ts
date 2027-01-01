/**
 * W1-13 — paste collapse: the pure logic behind the composer's atomic paste tokens.
 *
 * A big paste (≥{@link PASTE_COLLAPSE_MIN_LINES} lines or ≥{@link PASTE_COLLAPSE_MIN_CHARS} chars)
 * does not dump into the draft; it renders as ONE token — `[300 pasted lines]` —
 * that the cursor steps over and backspace removes whole. The real payload rides in a
 * {@link CollapsedPaste} ledger owned by App; at submit {@link expandPastePlaceholders} swaps each
 * token back to its payload, so the copy stays TRUE: the model receives the paste in full — only
 * the DRAFT shows the short token.
 *
 * Tokens live as plain text inside the draft string (the composer stays a controlled string), so
 * every helper here is pattern-based and pure: qualification, span discovery, atomic cursor and
 * backspace steps, render segmentation, and submit-time expansion.
 */

import { regExpExec } from "../../own-fields.js";

/** A collapsed paste: the token shown in the draft and the payload it stands for. */
export interface CollapsedPaste {
  readonly placeholder: string;
  readonly payload: string;
}

/** A paste with at least this many lines collapses. */
export const PASTE_COLLAPSE_MIN_LINES = 8;
/** A paste with at least this many characters collapses (catches huge single-line pastes). */
export const PASTE_COLLAPSE_MIN_CHARS = 600;

/** The exact token shape (incl. the optional `#n` same-size disambiguator), and the one of earlier versions, which saved drafts still hold. */
const TOKEN_RE = /\[\d[\d,]* pasted (?:lines|letters)(?: #\d+)?\]|\[pasted \d+ (?:lines|chars)(?: #\d+)? — sent in full\]/g;

/** True when a paste is big enough to collapse instead of inserting verbatim. */
export function pasteQualifiesForCollapse(text: string): boolean {
  return text.length >= PASTE_COLLAPSE_MIN_CHARS || text.split("\n").length >= PASTE_COLLAPSE_MIN_LINES;
}

function tokenFor(label: string, seq: number): string {
  return seq <= 1 ? `[${label}]` : `[${label} #${seq}]`;
}

/**
 * Collapse a qualifying paste into its token, or `undefined` when it should insert verbatim.
 * The token is disambiguated against tokens already in `draft`: two same-size pastes must not
 * share a token string (expansion matches by it), so the second gets ` #2`, the third ` #3`, ….
 */
export function collapsePaste(payload: string, draft: string): CollapsedPaste | undefined {
  if (!pasteQualifiesForCollapse(payload)) {
    return undefined;
  }
  const lines = payload.split("\n").length;
  const label = lines >= 2 ? `${lines.toLocaleString("en-US")} pasted lines` : `${payload.length.toLocaleString("en-US")} pasted letters`;
  let seq = 1;
  while (draft.includes(tokenFor(label, seq))) {
    seq += 1;
  }
  return { placeholder: tokenFor(label, seq), payload };
}

/** What a paste puts into the box, and the paste behind the token in it. */
export interface PasteInsert {
  readonly text: string;
  readonly paste?: CollapsedPaste;
}

/** The first word of a paste when it starts with `/`, with the space or line break after it. */
const LEADING_COMMAND_RE = /^\s*(\/\S+)\s/;

/**
 * What `payload` becomes in a box that holds `draft`: a big paste its token, any other paste itself. In an empty box a big
 * paste that starts with a command keeps that word (`/plan [900 pasted letters]`), so that Enter runs the
 * command as it does for a short paste. A first word that names no command, such as a path, goes into the token.
 */
export function pasteInsert(
  payload: string,
  draft: string,
  isCommand: (name: string) => boolean,
): PasteInsert {
  const [head = "", name] = draft.trim() === "" ? regExpExec(LEADING_COMMAND_RE, payload) ?? [] : [];
  // The full screen answers `/steer` itself, so no list of commands has it.
  const lead = name !== undefined && (isCommand(name.toLowerCase()) || name.toLowerCase() === "/steer") ? head : "";
  const paste = collapsePaste(payload.slice(lead.length), draft);
  return paste === undefined ? { text: payload } : { text: lead + paste.placeholder, paste };
}

/** The label of a token (`31 pasted lines`), without its number. */
const TOKEN_LABEL_RE = /^\[(\d[\d,]* pasted (?:lines|letters))/;
const EARLIER_LABEL_RE = /^\[pasted (\d+) (lines|chars)/;
function labelOf(token: string): string | undefined {
  const [, many, what] = regExpExec(EARLIER_LABEL_RE, token) ?? [];
  return many === undefined ? regExpExec(TOKEN_LABEL_RE, token)?.[1] : `${many} pasted ${what === "lines" ? "lines" : "letters"}`;
}

/**
 * The payload behind each token of `text`, once per token. A token string is unique in one draft, but not in a
 * session: a later line can hold the same words for another paste. So a line that is remembered keeps this list.
 * The newest entry of a token is the one that the draft shows.
 */
export function pastesIn(text: string, ledger: readonly CollapsedPaste[]): readonly CollapsedPaste[] {
  const tokens = new Set(pastePlaceholderSpans(text).map((span) => span.token));
  return [...tokens].flatMap((token) => ledger.filter((entry) => entry.placeholder === token).slice(-1));
}

export function samePastes(a: readonly CollapsedPaste[], b: readonly CollapsedPaste[]): boolean {
  return a.length === b.length && a.every((entry, index) =>
    entry.placeholder === b[index]?.placeholder && entry.payload === b[index]?.payload);
}

/**
 * Text with tokens that goes back into `draft` (a yank, a vim put): a token that the draft already shows gets the
 * next free number, as a second paste of that size does, so that each keeps its own payload.
 */
export function renumberPastes(
  text: string,
  pastes: readonly CollapsedPaste[],
  draft: string,
): { readonly text: string; readonly pastes: readonly CollapsedPaste[] } {
  let out = "";
  let at = 0;
  const added: CollapsedPaste[] = [];
  for (const span of pastePlaceholderSpans(text)) {
    out += text.slice(at, span.start);
    at = span.end;
    const paste = pastes.filter((entry) => entry.placeholder === span.token).at(-1);
    const label = labelOf(span.token);
    let placeholder = span.token;
    if (paste !== undefined && label !== undefined && (draft + out).includes(placeholder)) {
      let seq = 1;
      do { placeholder = tokenFor(label, seq); seq += 1; } while ((draft + out + text.slice(at)).includes(placeholder));
    }
    out += placeholder;
    if (paste !== undefined) added.push({ placeholder, payload: paste.payload });
  }
  return { text: out + text.slice(at), pastes: added };
}

/** One token occurrence in a draft: `[start, end)` character span + the exact token text. */
export interface PastePlaceholderSpan {
  readonly start: number;
  readonly end: number;
  readonly token: string;
}

/** All token spans in `value`, left to right. */
export function pastePlaceholderSpans(value: string): readonly PastePlaceholderSpan[] {
  const out: PastePlaceholderSpan[] = [];
  for (const m of value.matchAll(TOKEN_RE)) {
    const start = m.index ?? 0;
    out.push({ start, end: start + m[0].length, token: m[0] });
  }
  return out;
}

/** The token span the cursor sits just after or inside — backspace/← treat it as ONE unit. */
export function placeholderSpanBefore(value: string, cursor: number): PastePlaceholderSpan | undefined {
  return pastePlaceholderSpans(value).find((s) => s.start < cursor && cursor <= s.end);
}

/** The token span the cursor sits just before or inside — → steps over it as ONE unit. */
export function placeholderSpanAfter(value: string, cursor: number): PastePlaceholderSpan | undefined {
  return pastePlaceholderSpans(value).find((s) => s.start <= cursor && cursor < s.end);
}

/** One render run of composer text: either plain text or a whole paste token (tinted as one object). */
export interface PasteRenderSegment {
  readonly text: string;
  readonly isToken: boolean;
}

/** Split text into plain/token runs for rendering. Empty text → no segments. */
export function splitPastePlaceholders(text: string): readonly PasteRenderSegment[] {
  const out: PasteRenderSegment[] = [];
  let at = 0;
  for (const span of pastePlaceholderSpans(text)) {
    if (span.start > at) {
      out.push({ text: text.slice(at, span.start), isToken: false });
    }
    out.push({ text: span.token, isToken: true });
    at = span.end;
  }
  if (at < text.length) {
    out.push({ text: text.slice(at), isToken: false });
  }
  return out;
}

export interface PasteExpansion {
  readonly text: string;
  /** How many tokens were swapped for their recorded payloads. */
  readonly expanded: number;
}

export interface PasteEdit {
  readonly text: string;
  readonly cursor: number;
  /** What the token in `text` stands for, when the edit put one there. */
  readonly paste?: CollapsedPaste;
}

/** Expand the paste token adjacent to the cursor into its recorded, editable payload. */
export function expandPasteAtCursor(
  text: string,
  cursor: number,
  ledger: readonly CollapsedPaste[],
): PasteEdit | undefined {
  const clampedCursor = Math.max(0, Math.min(text.length, cursor));
  const span = placeholderSpanBefore(text, clampedCursor) ?? placeholderSpanAfter(text, clampedCursor);
  if (span === undefined) {
    return undefined;
  }
  const entry = [...ledger].reverse().find((candidate) => candidate.placeholder === span.token);
  if (entry === undefined) {
    return undefined;
  }
  const nextText = text.slice(0, span.start) + entry.payload + text.slice(span.end);
  return {
    text: nextText,
    cursor: clampedCursor <= span.start ? span.start : span.start + entry.payload.length,
  };
}

/** Collapse an unchanged expanded paste payload when the cursor is inside that payload. */
export function collapsePasteAtCursor(
  text: string,
  cursor: number,
  ledger: readonly CollapsedPaste[],
): PasteEdit | undefined {
  const clampedCursor = Math.max(0, Math.min(text.length, cursor));
  for (let index = ledger.length - 1; index >= 0; index -= 1) {
    const entry = ledger[index]!;
    if (entry.payload.length === 0) {
      continue;
    }
    let from = 0;
    while (from <= text.length - entry.payload.length) {
      const start = text.indexOf(entry.payload, from);
      if (start < 0) {
        break;
      }
      const end = start + entry.payload.length;
      if (start <= clampedCursor && clampedCursor <= end) {
        const rest = text.slice(0, start) + text.slice(end);
        const { text: placeholder } = renumberPastes(entry.placeholder, [entry], rest);
        return {
          text: text.slice(0, start) + placeholder + text.slice(end),
          cursor: clampedCursor <= start ? start : start + placeholder.length,
          paste: { placeholder, payload: entry.payload },
        };
      }
      from = start + 1;
    }
  }
  return undefined;
}

/**
 * Swap each token occurrence back to its recorded payload (submit-time). Occurrences match ledger
 * entries carrying the SAME token string; when the draft holds fewer occurrences than the ledger
 * recorded (the user deleted a token, cleared the line with ⌃U, then pasted again at the same
 * size) the LAST entries win — deletions kill older pastes, never newer ones. A token with no
 * ledger entry stays literal text (the user typed it by hand; inventing a payload would be a lie).
 */
export function expandPastePlaceholders(text: string, ledger: readonly CollapsedPaste[]): PasteExpansion {
  const spans = pastePlaceholderSpans(text);
  if (spans.length === 0) {
    return { text, expanded: 0 };
  }
  // Per token string: the draft's occurrences in order + the recorded payloads in paste order.
  const byToken = new Map<string, { spans: PastePlaceholderSpan[]; payloads: string[] }>();
  for (const span of spans) {
    const slot = byToken.get(span.token) ?? { spans: [], payloads: [] };
    slot.spans.push(span);
    byToken.set(span.token, slot);
  }
  for (const entry of ledger) {
    byToken.get(entry.placeholder)?.payloads.push(entry.payload);
  }
  const replacementByStart = new Map<number, string>();
  for (const slot of byToken.values()) {
    const n = Math.min(slot.spans.length, slot.payloads.length);
    const live = slot.payloads.slice(-n); // the newest n recorded pastes are the live ones
    for (let i = 0; i < n; i += 1) {
      replacementByStart.set(slot.spans[i]!.start, live[i]!);
    }
  }
  let out = "";
  let at = 0;
  let expanded = 0;
  for (const span of spans) {
    const payload = replacementByStart.get(span.start);
    out += text.slice(at, span.start) + (payload ?? span.token);
    if (payload !== undefined) {
      expanded += 1;
      // What is written right behind it begins a line of its own: it would stick to the last word of the pasted text.
      if (payload.includes("\n") && !payload.endsWith("\n") && /^[\p{L}\p{N}]/u.test(text.slice(span.end, span.end + 2))) {
        out += "\n";
      }
    }
    at = span.end;
  }
  out += text.slice(at);
  return { text: out, expanded };
}

/**
 * Adopted from Codex paste_input.rs: when pasting multiline text onto a line starting with `> `
 * (Markdown blockquote, including nested `> > `), auto-prepend the same quote prefix to every
 * subsequent pasted line before paste collapse runs.
 */
export function continueBlockquotePaste(pasted: string, draft: string, cursor: number): string {
  if (!pasted.includes("\n")) return pasted;
  const lineStart = draft.lastIndexOf("\n", Math.max(0, cursor - 1)) + 1;
  const beforeCursor = draft.slice(lineStart, cursor);
  const match = /^(\s*(?:>\s?)+)/u.exec(beforeCursor);
  if (match === null) return pasted;
  const rawPrefix = match[1]!;
  const prefix = rawPrefix.endsWith(" ") ? rawPrefix : `${rawPrefix} `;
  const lines = pasted.split("\n");
  return [lines[0]!, ...lines.slice(1).map((line) => (line.startsWith(prefix) ? line : `${prefix}${line}`))].join("\n");
}

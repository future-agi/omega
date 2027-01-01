/**
 * Terminal input decoding — bracketed paste and submit disambiguation.
 *
 * WHY THIS MODULE EXISTS
 *
 * A terminal in bracketed-paste mode (DECSET 2004, which the TUI enables) wraps pasted text in
 * `ESC[200~` … `ESC[201~`. The terminal writes those markers and the payload whenever its buffer
 * flushes, so they arrive as SEPARATE `stdin` "data" events — typically three: the start marker, the
 * payload, the end marker. Ink calls `useInput` once per data event and, for an unrecognised escape
 * sequence, hands the sequence through as ordinary `input` with the leading ESC stripped. So a paste
 * reaches the composer as three unrelated calls carrying `"[200~"`, the text, and `"[201~"`.
 *
 * A per-chunk marker strip cannot fix that: no single chunk contains both a marker and its payload.
 * The markers were therefore inserted into the draft as literal text, and the payload was lost —
 * pasting `burst paste payload` left the composer holding exactly `[201~`, which is what got sent
 * to the model.
 *
 * The reference implementations get this right by decoding paste at the TERMINAL READER, not in the
 * key handler: codex's TUI consumes crossterm's `Event::Paste(String)`, a first-class event type
 * that the reader assembles from the markers before any widget sees a key. This module is that
 * layer for Ink — a small state machine that spans chunks and emits typed events.
 *
 * IT ALSO OWNS SUBMIT DISAMBIGUATION
 *
 * Ink only sets `key.return` when the chunk is EXACTLY the return byte. A fast typist (or any
 * terminal that coalesces its buffer) delivers `"ship it\r"` as ONE chunk, which Ink reports with
 * `key.return === false`. Treating every `\r`-bearing chunk as a paste — the previous rule — turned
 * that Enter into a newline and the message was never sent. The rule here is narrower and matches
 * what the user meant:
 *
 *   - inside a bracketed paste          → newlines are content, never a submit
 *   - single line + one trailing break  → the text, then a submit (more LFs are ⌃J: newlines)
 *   - interior line breaks              → an unbracketed multi-line paste, never a submit
 *
 * Everything that is not text, a paste, or a submit is emitted as `raw` and handled by the existing
 * key reducer, so this layer changes nothing for arrows, control chords or editing keys.
 */

/** Bracketed-paste start marker, with or without the ESC that Ink strips. */
const PASTE_START = /\x1b?\[200~/;
/** Bracketed-paste end marker, with or without the ESC that Ink strips. */
const PASTE_END = /\x1b?\[201~/;

/** How long an unterminated paste may stay open before the buffer is flushed anyway (ms). */
export const PASTE_FLUSH_MS = 250;

export type TerminalInputEvent =
  /**
   * Assembled paste payload — insert verbatim, never interpret as keys, never submit. `unmarked`: nothing marked it as a
   * paste, it only holds line breaks, so it can also be a message that somebody typed, with its Enter.
   */
  | { readonly kind: "paste"; readonly text: string; readonly unmarked?: true }
  /** Printable text that arrived alongside a marker or a submit; insert at the cursor. */
  | { readonly kind: "text"; readonly text: string }
  /** The user pressed Enter to send. */
  | { readonly kind: "submit" }
  /**
   * Shift+Enter / Alt+Enter decoded from a CSI or ESC-CR sequence. Insert a newline; never submit
   * and never insert the sequence as draft text (Ink strips ESC and the CSI would otherwise type
   * `[27;2;13~`).
   */
  | { readonly kind: "newline" }
  /**
   * Terminal focus-in (`\x1b[I`) or focus-out (`\x1b[O`) report from DEC mode 1004 (`\x1b[?1004h`).
   * Consumed cleanly without leaking `[I`/`[O` into composer text (feeds OSC-11 live theme re-probe).
   */
  | { readonly kind: "focus-in" }
  | { readonly kind: "focus-out" }
  /**
   * Not paste-related — hand the ORIGINAL chunk and key to the normal reducer. Emitted only when the
   * decoder consumed nothing from the chunk, so it is always the sole event for that chunk; anything
   * else would replay bytes (markers, payload) the decoder already turned into other events.
   */
  | { readonly kind: "raw" };

/**
 * Terminal bytes that mean "newline in the composer", not "type this" and not "submit".
 *
 * Live PTY (xterm modifyOtherKeys / kitty keyboard): Shift+Enter arrives as `CSI 27;2;13~` or
 * `CSI 13;2u`. Ink often strips the leading ESC, so the composer sees `[27;2;13~`. Alt+Enter on
 * macOS terminals is commonly `ESC CR` (`\x1b\r`) — without this check the paste/submit decoder
 * treats the trailing CR as a send.
 */
// CSI newline + Kitty lock-modifier / event-type matchers live at the bottom of this file.

/**
 * Esc then Return within this window is Option/Alt+Enter. Darwin `script` and many PTYs deliver
 * `\x1b\r` as two stdin events (Ink flushes a lone Esc via `setImmediate`, then Return arrives
 * without `meta`). Long enough for that split, short enough that idle Esc-to-clear still feels instant.
 */
export const COMPOSER_ALT_ENTER_MS = 40;

/**
 * True for an Esc that cannot be the first half of ⌥⏎. A terminal that accepted the Kitty keyboard
 * protocol sends Esc under its own key code (`CSI 27 u`) and ⌥⏎ under another (`CSI 13;3 u`), and Ink
 * reports an event type for both. A bare `\x1b` has none, and stays ambiguous for the window above.
 */
export function isUnambiguousEscape(key: { readonly escape?: boolean; readonly eventType?: string }): boolean {
  return key.escape === true && key.eventType !== undefined;
}

export function isComposerNewlineSequence(chunk: string): boolean {
  if (chunk.length === 0) {
    return false;
  }
  if (chunk === "\x1b\r" || chunk === "\x1b\n") {
    return true;
  }
  return matchesComposerNewlineCsi(chunk);
}

export interface PasteDecoder {
  /**
   * Feed one raw Ink chunk. Returns the events it decoded to, in order. An EMPTY array means the
   * chunk was consumed by an in-progress paste (a marker, or payload still being assembled) and the
   * caller must do nothing — in particular it must not fall through to the key reducer.
   */
  push(chunk: string): readonly TerminalInputEvent[];
  /**
   * Close an unterminated paste and emit what was buffered. Called on a timer so a terminal that
   * opened a paste and never closed it cannot swallow the user's input forever.
   */
  flush(): readonly TerminalInputEvent[];
  /** True while a bracketed paste is open (used to arm the flush timer). */
  isPasting(): boolean;
}

/** CR and CRLF both become LF; a draft only ever holds LF. */
function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** An OSC string: `ESC ]` … terminated by BEL or ST, or by the end of the payload if unterminated. */
const OSC_SEQUENCE = /\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g;
/** A CSI sequence: `ESC [` params intermediates final — SGR colours, cursor moves, mode switches. */
const CSI_SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]?/g;
/** Any other escape: two-byte `ESC x`, plus a trailing lone ESC. */
const OTHER_ESCAPE = /\x1b.?/g;
/** Control bytes a draft must never hold. LF and TAB are content; everything else is not. */
const NON_TEXT_CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
/** Bracketed-paste markers after Ink has stripped the ESC that introduced them. */
const NAKED_PASTE_MARKER = /\[20[01]~/g;

/**
 * What a PASTE is allowed to put in the draft.
 *
 * A paste is not typing: whatever the clipboard holds is inserted verbatim, and the clipboard very
 * often holds TERMINAL OUTPUT — a `git diff`, a failing test log, a stack trace — which carries ANSI
 * escape sequences. Inserted verbatim those bytes are handed straight back to the terminal on the next
 * repaint, so the composer paints colours and moves the cursor on the user's behalf, the wrap
 * arithmetic counts bytes nobody can see, and the message that reaches the model is littered with
 * `ESC[31m`. Control bytes are the same problem in miniature: a pasted BEL makes the terminal beep
 * once per repaint, and a NUL or DEL is simply not text.
 *
 * So a paste keeps its TEXT — including the line breaks and tabs that make it a paste — and loses the
 * escape sequences and control bytes. Nothing here touches ordinary typing or key chords: `raw` chunks
 * bypass this entirely (see {@link TerminalInputEvent}), which is what keeps arrows, ⌥⏎ and every
 * control chord working.
 */
export function sanitizePastedText(text: string): string {
  return text
    .replace(OSC_SEQUENCE, "")
    .replace(CSI_SEQUENCE, "")
    .replace(OTHER_ESCAPE, "")
    .replace(NON_TEXT_CONTROL, "");
}

/**
 * The text a SECURITY PROMPT hands back to the composer when the user typed at it while it was up.
 *
 * The approval and trust overlays replace the composer, so a paste that lands while one is up is
 * delivered to the OVERLAY. The overlays have no paste decoder — that layer belongs to the composer —
 * so the bracketed-paste markers arrive as ordinary printable chunks (Ink strips the ESC, leaving a
 * bare `[200~`) and used to be handed back as if the user had typed them: measured against a live
 * approval prompt, pasting `pasted sentence` produced the draft `[200~pasted sentence[201~`.
 *
 * Returns `undefined` when nothing survives, so a prompt never reports a paste marker as "the user is
 * typing" — that flag arms the Enter barrier, and it must reflect an actual sentence.
 */
export function sanitizeStrayPromptText(text: string): string | undefined {
  const cleaned = sanitizePastedText(text).replace(NAKED_PASTE_MARKER, "");
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Does this chunk carry a bracketed-paste marker (start or end, with or without the ESC Ink strips)?
 *
 * {@link sanitizeStrayPromptText} erases the markers, which is right for the draft but hides the one
 * fact a security prompt needs: a PASTE is arriving, and a paste is never a keystroke. Ink's parser
 * hands a prompt a pasted `1` as three events — `[200~`, `1`, `[201~` — so the prompt must notice the
 * marker event itself, or the bare `1` that follows reads as a deliberate keypress. Measured before
 * this existed: pasting `1` at an armed approval card ran the command once.
 */
export function carriesPasteMarker(text: string): boolean {
  return PASTE_START.test(text) || PASTE_END.test(text);
}

/**
 * Whether the LAST bracketed-paste marker in this chunk opens or closes a paste (undefined: no marker). A prompt
 * that keeps the paste state needs the direction: every event between the two markers is clipboard content.
 */
export function pasteMarkerEdge(text: string): "start" | "end" | undefined {
  const start = text.lastIndexOf("[200~");
  const end = text.lastIndexOf("[201~");
  if (start < 0 && end < 0) {
    return undefined;
  }
  return start > end ? "start" : "end";
}

/**
 * Decode a run of input that is NOT inside a bracketed paste.
 *
 * `nextToMarker` is true when this run shares its chunk with a bracketed-paste marker — on EITHER
 * side of it. That matters for two reasons:
 *
 *  1. the run is proven to be pasted content (or typing the terminal glued onto a paste) rather than
 *     a keypress, so it must be inserted as text even when it is a single plain line;
 *  2. `raw` means "the decoder consumed nothing — replay the ORIGINAL chunk through the key
 *     reducer", and the original chunk still contains the marker and the payload that this decoder
 *     already consumed. Emitting `raw` for part of a chunk therefore re-injects the marker as draft
 *     text and duplicates the payload: `"before\x1b[200~inside"` + `"\x1b[201~"` produced the draft
 *     `before[200~insideinside`. A run that is not the whole chunk can never be `raw`.
 */
/** Emit a paste, minus the escape sequences and control bytes a draft must never hold. */
function pasteEvent(text: string): readonly TerminalInputEvent[] {
  const clean = sanitizePastedText(text);
  return clean.length > 0 ? [{ kind: "paste", text: clean }] : [];
}

/** Emit paste-adjacent text under the same rule; an all-escape run emits nothing rather than junk. */
function textEvent(text: string): readonly TerminalInputEvent[] {
  const clean = sanitizePastedText(text);
  return clean.length > 0 ? [{ kind: "text", text: clean }] : [];
}

function decodePlainRun(
  run: string,
  nextToMarker: boolean,
  focusHooks?: {
    readonly onFocusIn?: () => void;
    readonly onFocusOut?: () => void;
    readonly emitFocusEvents?: boolean;
  },
): readonly TerminalInputEvent[] {
  if (run.length === 0 || isKittyKeyReleaseSequence(run)) {
    return [];
  }
  const focusEvents = splitFocusEvents(run, nextToMarker, focusHooks);
  if (focusEvents !== undefined) {
    return focusEvents;
  }
  // Before submit-disambiguation: `\x1b\r` normalizes to `\x1b\n` and would otherwise become
  // "text + submit", which is how advertised ⌥⏎ sent the draft on a real PTY.
  if (isComposerNewlineSequence(run) || isComposerNewlineSequence(normalizeNewlines(run))) {
    return [{ kind: "newline" }];
  }
  // ⌃J typed fast: one newline per LF. One line and one LF stays a line and its submit; the composer owns that case.
  const typedNewlines = lineFeedBurst(run); if (typedNewlines !== undefined) { return typedNewlines; }
  const normalized = normalizeNewlines(run);
  if (!normalized.includes("\n")) {
    // No line break: ordinary typing (or a control chord). The existing reducer already handles
    // both correctly, so leave it alone — unless a marker in the same chunk proved otherwise.
    return nextToMarker ? textEvent(normalized) : [{ kind: "raw" }];
  }

  const lines = normalized.split("\n");
  const endsWithBreak = lines[lines.length - 1] === "";
  const body = endsWithBreak ? lines.slice(0, -1) : lines;

  if (!endsWithBreak || body.length > 1) {
    // Interior line breaks ⇒ multi-line content. This is a paste from a terminal that did not
    // bracket it; inserting it must never submit, or half the paste would be sent as a message.
    // A terminal that has marked a paste can send this too: `paste-buffer` of tmux marks nothing.
    return pasteEvent(normalized).map((event) => (event.kind === "paste" && !nextToMarker ? { ...event, unmarked: true } : event));
  }

  // Exactly one line followed by one break: the user typed a line and pressed Enter, and the
  // terminal coalesced both into one chunk. Send it.
  const head = body[0] ?? "";
  return [...textEvent(head), { kind: "submit" }];
}

/**
 * How long after the chat starts a late answer to its terminal-background query is still dropped, at
 * the least: the filter stays armed until this has passed AND the user has typed something.
 *
 * At launch the chat asks the terminal for its background colour (OSC 11, then DA1; see
 * terminal-background.ts) and waits a bounded time. Over a slow SSH or tmux link the answer can come
 * after that wait, when Ink already owns stdin. Ink's parser splits `ESC ] 11 ; rgb:ffff/ffff/ffff
 * ESC \` into the events `ESC ]`, `11;rgb:ffff/ffff/ffff` and `ESC \`, and strips each ESC, so the
 * composer used to receive `]11;rgb:ffff/ffff/ffff\` as typing, and the model got it in the prompt.
 * A clock alone is not enough: on a loaded machine the process can read an answer that arrived in
 * time seconds later, so the window only closes once a keystroke has come after it.
 */
export const TERMINAL_REPLY_WINDOW_MS = 3_000;

const REPLY_ESC = "\x1b";
/** A DA1 answer (`ESC [ ? <params> c`): never a key, at any time. */
const DA1_REPLY_EVENT = /^\x1b\[\?[0-9;]*c$/;
/** A DA1 answer whose ESC Ink delivered alone (a read split right after it). */
const DA1_REPLY_STRIPPED = /^\[\?[0-9;]*c$/;
/** The OSC introducer as Ink emits it: its own event, ESC attached. */
const OSC_OPEN_EVENT = "\x1b]";
/** String Terminator (`ESC \`) as Ink emits it: its own event. */
const ST_EVENT = "\x1b\\";
/** The start of an OSC reply's payload: the command number and its `;` (`11;` for a background answer). */
const OSC_PAYLOAD_START = /^\d+;/;
/** An OSC reply whose ESC Ink delivered alone: `]11;…` as one event. */
const OSC_STRIPPED_START = /^\]\d+;/;
/**
 * A reply body longer than this is not a colour report; stop swallowing. The longest one is
 * `11;rgba:ffff/ffff/ffff/ffff` (27 characters).
 */
const OSC_REPLY_MAX = 64;
/** What ends a payload: BEL and the 8-bit String Terminator end the reply; a line break cuts it. */
const OSC_PAYLOAD_END = /[\x07\x9c\r\n]/;

export interface TerminalReplyFilter {
  /**
   * Feed one key event exactly as Ink's stdin emitter broadcasts it (ESC still attached). Returns the
   * event to deliver, what is left of it after a reply's terminator, or `undefined` to drop it.
   */
  filter(event: string): string | undefined;
}

/**
 * Drops a terminal's late answers to the background query before any key handler sees them (X12).
 *
 * - A DA1 answer (`ESC [ ? … c`) is dropped whenever it comes: no key produces it.
 * - While armed, an `ESC ]` event opens an OSC reply. Its payload (`11;rgb:…`) and its terminator (BEL
 *   at the end of the payload event, or the `ESC \` event) are dropped with it; anything after a BEL
 *   in the same event is kept. A payload event that arrives with its ESC already split off (`]11;…`),
 *   a DA1 answer in the same state (`[?62;22c`), and a terminator split into a lone `ESC` and `\` are
 *   dropped too. An event that is not a payload (`ESC ]` was ⌥] followed by typing) ends the reply at
 *   once and is delivered; so does any other escape sequence. An 8-bit ST (U+009C) ends a reply as BEL
 *   does. A line break is never part of a reply: it ends one cut before its terminator and is delivered.
 *   An event whose text before its first terminator would take the payload past 64 characters (a colour
 *   report is at most 27) is delivered whole. A cut reply never swallows Enter or more than 64 characters.
 * - It stays armed until {@link TERMINAL_REPLY_WINDOW_MS} has passed since creation (the chat creates
 *   it as it mounts, right after the query) AND an event that is not part of a reply has been
 *   delivered. Bytes keep their order, so an answer the terminal sent before the user typed is always
 *   read while the filter is armed, however late the process gets to read it.
 *
 * Pure state machine; `now` is injectable for tests.
 */
export function createTerminalReplyFilter(options: {
  readonly windowMs?: number;
  readonly now?: () => number;
  /** Fired whenever DEC 1004 focus-in (`\x1b[I`) arrives on stdin (consumed cleanly, never leaked). */
  readonly onFocusIn?: () => void;
  /** Fired whenever DEC 1004 focus-out (`\x1b[O`) arrives on stdin (consumed cleanly, never leaked). */
  readonly onFocusOut?: () => void;
} = {}): TerminalReplyFilter {
  const now = options.now ?? (() => Date.now());
  const closesAt = now() + (options.windowMs ?? TERMINAL_REPLY_WINDOW_MS);
  const { onFocusIn, onFocusOut } = options;
  /** `open`: `ESC ]` seen, payload not yet; `body`: inside the payload; `esc`: a lone ESC inside it. */
  let state: "idle" | "open" | "body" | "esc" = "idle";
  let swallowed = 0;
  let typed = false;
  const armed = (): boolean => !typed || now() < closesAt;
  const deliver = (event: string): string => {
    typed = true;
    return event;
  };
  /**
   * Drop a payload event up to its BEL or 8-bit ST and deliver what follows; a line break is never part
   * of a reply, so it ends a cut reply and is delivered. An event whose text before its first terminator
   * would take the payload past {@link OSC_REPLY_MAX} is not part of a colour report: delivered whole.
   */
  const payload = (event: string): string | undefined => {
    const end = event.search(OSC_PAYLOAD_END);
    if (swallowed + (end >= 0 ? end : event.length) > OSC_REPLY_MAX) {
      state = "idle";
      return deliver(event);
    }
    if (end >= 0) {
      state = "idle";
      const cut = event[end] === "\r" || event[end] === "\n";
      const rest = event.slice(cut ? end : end + 1);
      return rest.length > 0 ? deliver(rest) : undefined;
    }
    swallowed += event.length;
    state = "body";
    return undefined;
  };

  return {
    filter(event) {
      if (event.includes(FOCUS_IN_SEQUENCE) || event.includes(FOCUS_OUT_SEQUENCE)) {
        const cleaned = consumeFocusSequences(event, onFocusIn, onFocusOut);
        if (cleaned === "") {
          return undefined;
        }
        event = cleaned;
      }
      if (DA1_REPLY_EVENT.test(event)) {
        return undefined;
      }
      if (state === "idle") {
        if (!armed()) {
          return deliver(event);
        }
        if (event === OSC_OPEN_EVENT) {
          state = "open";
          swallowed = 0;
          return undefined;
        }
        if (OSC_STRIPPED_START.test(event)) {
          swallowed = 0;
          return payload(event);
        }
        return DA1_REPLY_STRIPPED.test(event) ? undefined : deliver(event);
      }
      if (state === "esc") {
        state = "idle"; // the lone ESC was the first half of a split terminator, or the reply is over
        return event.startsWith("\\") ? (event.length > 1 ? deliver(event.slice(1)) : undefined) : deliver(event);
      }
      if (event === ST_EVENT) {
        state = "idle";
        return undefined;
      }
      if (state === "body" && event === REPLY_ESC) {
        state = "esc";
        return undefined;
      }
      if (event.startsWith(REPLY_ESC) || (state === "open" && !OSC_PAYLOAD_START.test(event))) {
        state = "idle"; // not a reply after all: deliver this event as it is
        return deliver(event);
      }
      return payload(event);
    },
  };
}

export interface CreatePasteDecoderOptions {
  /** Fired whenever DEC 1004 focus-in (`\x1b[I`) is parsed outside a bracketed paste. */
  readonly onFocusIn?: () => void;
  /** Fired whenever DEC 1004 focus-out (`\x1b[O`) is parsed outside a bracketed paste. */
  readonly onFocusOut?: () => void;
  /**
   * When true, also emit `{ kind: "focus-in" }` / `{ kind: "focus-out" }` in the returned event list.
   * Defaults to false so legacy `Composer.tsx` switch/else handlers that treat unknown kinds as submit
   * drop focus reports cleanly without submitting or leaking `[I`/`[O`.
   */
  readonly emitFocusEvents?: boolean;
}

export function createPasteDecoder(options: CreatePasteDecoderOptions = {}): PasteDecoder {
  let pasting = false;
  let buffer = "";

  const push = (chunk: string): readonly TerminalInputEvent[] => {
    if (chunk.length === 0) {
      // Ink blanks `input` for named keys (Enter, arrows, Escape…). Nothing to decode — but a chunk
      // arriving mid-paste is still part of the paste, so only pass it through when idle.
      return pasting ? [] : [{ kind: "raw" }];
    }

    const events: TerminalInputEvent[] = [];
    let rest = chunk;
    let sawMarker = false;

    while (rest.length > 0) {
      if (!pasting) {
        const start = PASTE_START.exec(rest);
        // A CLOSING marker with no paste open is still a marker, never content. This happens when the
        // flush timer already closed a slow paste (the terminal split the three events far apart) and
        // the real `ESC[201~` then arrives late. Emitting it as text is how `[201~` used to end up
        // appended to an otherwise correct draft — measured live as `paced paste payload[201~`.
        const strayEnd = PASTE_END.exec(rest);
        if (strayEnd !== null && (start === null || strayEnd.index < start.index)) {
          // A marker FOLLOWS this run in the same chunk, so the run is not the whole chunk: `true`.
          events.push(...decodePlainRun(rest.slice(0, strayEnd.index), true, options));
          sawMarker = true;
          rest = rest.slice(strayEnd.index + strayEnd[0].length);
          continue;
        }
        if (start === null) {
          events.push(...decodePlainRun(rest, sawMarker, options));
          rest = "";
          break;
        }
        // Same here: the start marker follows this run inside the same chunk.
        events.push(...decodePlainRun(rest.slice(0, start.index), true, options));
        pasting = true;
        buffer = "";
        sawMarker = true;
        rest = rest.slice(start.index + start[0].length);
        continue;
      }

      const end = PASTE_END.exec(rest);
      if (end === null) {
        buffer += rest;
        rest = "";
        break;
      }
      buffer += rest.slice(0, end.index);
      events.push(...pasteEvent(normalizeNewlines(buffer)));
      pasting = false;
      buffer = "";
      sawMarker = true;
      rest = rest.slice(end.index + end[0].length);
    }

    return events;
  };

  const flush = (): readonly TerminalInputEvent[] => {
    if (!pasting) {
      return [];
    }
    const text = normalizeNewlines(buffer);
    pasting = false;
    buffer = "";
    return pasteEvent(text);
  };

  return { push, flush, isPasting: () => pasting };
}

// ── Enhanced keyboard reporting (Kitty CSI-u + xterm modifyOtherKeys) ────────────────────────────
// Kept below line 450 so earlier doc citation line anchors stay unchanged.

/**
 * Request enhanced keyboard reporting so Shift+Enter / Alt+Enter arrive distinctly instead of plain `\r`:
 *  - xterm `modifyOtherKeys=1` (`CSI > 4 ; 1 m`): enables modified Enter/Tab/Space/Backspace on
 *    xterm, tmux (`extended-keys on`), and terminals without Kitty protocol, while leaving standard
 *    Ctrl+letter chords and shifted printable characters unchanged.
 *  - Kitty keyboard protocol push flag 1 (`CSI > 1 u`, disambiguate escape codes): pushes onto the
 *    Kitty mode stack in Ghostty, Kitty, WezTerm, Alacritty, iTerm2, foot, Rio, Zed, etc.
 *
 * Terminals that do not support either sequence ignore unknown private CSI parameters cleanly.
 */
export const KEYBOARD_ENHANCE_ENABLE = "\x1b[>4;1m\x1b[>1u";
/**
 * Symmetric teardown in reverse order: pop our Kitty stack entry first (`CSI < u`), then turn off
 * xterm `modifyOtherKeys` (`CSI > 4 ; 0 m`). Because Kitty's `CSI < u` pops a stack shared with the
 * parent shell, callers use {@link enableKeyboardEnhance} / {@link disableKeyboardEnhance} /
 * {@link consumeKeyboardEnhanceRestore} so each push produces at most one pop.
 */
export const KEYBOARD_ENHANCE_DISABLE = "\x1b[<u\x1b[>4;0m";

export interface TtyControlStream {
  readonly fd?: number;
  readonly isTTY?: boolean;
  /** Flush bytes held by the process-wide output masker before bypassing the stream queue. */
  readonly flushPendingOutput?: () => void;
  /** What is written and has not reached the terminal yet. */
  readonly writableLength?: number;
  write(value: string): unknown;
}

/**
 * Puts `sequence` behind what `output` still holds, past every wrapper of its `write`. The chat's output does not block, so a big first
 * picture reaches the terminal in pieces: what goes to the descriptor meanwhile lands in the middle of a colour and is read as text. A
 * program that ends first still writes it, with `atExit`. False when nothing is held back, and while the program is ending: nothing that waits then
 * reaches the terminal any more, so all that waited is written before that, in its order. The last one counts: "mouse off" and not "mouse on".
 */
export function writeBehindQueue(output: TtyControlStream, sequence: string, atExit: () => void): boolean {
  const write = (Object.getPrototypeOf(output) as { readonly write?: unknown } | null)?.write;
  if ((output.writableLength ?? 0) === 0 || typeof write !== "function") return false;
  if (isEnding()) {
    for (const one of [...waiting]) one();
    return false;
  }
  const one = (): void => {
    process.off("exit", one);
    if (waiting.delete(one)) atExit();
  };
  waiting.add(one);
  process.once("exit", one);
  write.call(output, sequence, () => {
    process.off("exit", one);
    waiting.delete(one);
  });
  return true;
}

/** What waits behind a frame, in its order. Each writes itself directly when the program ends first. */
const waiting = new Set<() => void>();
const isEnding = (): boolean => (process as { readonly _exiting?: boolean })._exiting === true;

/**
 * The same for something large, such as a picture: always through the queue of `output`, never to the descriptor, which takes in what it has room
 * for and drops the rest. `done` comes when the terminal has all of it, or is gone.
 */
export function writeThroughQueue(output: TtyControlStream, text: string, done: () => void): void {
  try { output.flushPendingOutput?.(); } catch { /* what is held back comes later then */ }
  const write = (Object.getPrototypeOf(output) as { readonly write?: unknown } | null)?.write;
  try {
    if (typeof write === "function") write.call(output, text, () => done());
    else {
      output.write(text);
      done();
    }
  } catch {
    done(); // the terminal is gone
  }
}

/**
 * Write a constant terminal mode escape sequence directly to the TTY file descriptor when one is
 * attached, bypassing `process.stdout.write` wrappers like `OutputMaskStream`.
 *
 * `OutputMaskStream` can withhold trailing alphanumeric bytes (`1u` of `\x1b[>1u`, `2004l` of
 * `\x1b[?2004l`) as potential secret-prefix tails: on mount that left the terminal with an
 * unterminated `\x1b[>` until the next repaint, and on exit `entry.tsx`'s `writeSync` restore
 * raced ahead of the buffered `2004l`, printing literal `2004l` to the shell. Checking `isatty(fd)`
 * keeps non-TTY test streams (e.g. Vitest spies with a mocked `isTTY: true`) on `output.write`.
 *
 * A big picture can still be on its way: then the sequence takes its turn behind it ({@link writeBehindQueue}), or `[?1000h` would stand in
 * the star.
 */
export function writeTtyControlSequence(output: TtyControlStream, sequence: string): void {
  let rest: string | Uint8Array = sequence;
  // Control modes share the terminal with masked stdout. Flush a held escape prefix before
  // the direct fd write, otherwise the prefix can arrive after this sequence and split CSI.
  try { output.flushPendingOutput?.(); } catch { /* best effort; the direct write still restores the mode */ }
  const { fd } = output;
  if (typeof fd === "number" && isatty(fd)) {
    // Before the shell or an editor gets the terminal it goes there at once: the process stands still then, and nothing that waits is written.
    // It never overtakes another one: a "mouse on" that waits would come out behind this "mouse off".
    const isNow = isHandedOver && waiting.size === 0 && !hasRest;
    if (!isNow && writeBehindQueue(output, sequence, () => void writeNow(fd, sequence, roomLeft()))) return;
    rest = writeNow(fd, sequence, isNow || isEnding() ? roomLeft() : 0);
    if (rest === "") return;
    hasRest = isHandedOver;
  }
  try {
    output.write(rest as string);
  } catch {
    // stdout may already be gone.
  }
}

/** So long at the most all the last orders for a terminal that is full wait together for room in it (ms). Nothing else runs meanwhile. */
const WRITTEN_NOW_MS = 300;
let roomUntil: number | undefined;
const roomLeft = (): number => Math.max(0, (roomUntil ??= performance.now() + WRITTEN_NOW_MS) - performance.now());

/**
 * Writes to the descriptor, and gives back what it did not take: a terminal that has not drawn the last frame yet takes nothing for a moment, or
 * only the beginning. It is tried again for `withinMs`.
 */
function writeNow(fd: number, text: string, withinMs: number): string | Uint8Array {
  const all = Buffer.from(text);
  let done = 0;
  const until = performance.now() + withinMs;
  for (;;) {
    try {
      done += writeSync(fd, all, done);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") return text; // EIO/EBADF: the terminal is already gone.
    }
    if (done === all.length) return "";
    if (performance.now() >= until) return done === 0 ? text : all.subarray(done);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4);
  }
}

let keyboardEnhanceActive = false;
/** The chat gives the terminal to the shell or an editor, from the first mode it switches off until the last one it switches on. */
let isHandedOver = false;
/** A part of a last order found no room and waits in the queue: what comes behind it waits there too. */
let hasRest = false;
/** The last who waited for the terminal has seen it take nothing. */
let isFull = false;

/** A terminal that takes nothing for so long (ms) stands still: somebody has stopped it, or its line is gone. */
const STANDS_STILL_MS = 300;
/** So long at the most somebody waits for a terminal that takes it slowly (ms). */
const WRITTEN_WITHIN_MS = 3_000;
const LOOK_MS = 25;

/** Bytes that the terminal has not taken, with those of a piece that is half through. */
const bytesLeft = (output: TtyControlStream): number =>
  (output.writableLength ?? 0) +
  ((output as { readonly _handle?: { readonly writeQueueSize?: number } | null })._handle?.writeQueueSize ?? 0);

/**
 * Runs `then` once the terminal has all that was written so far, at once when nothing waits, and soon when the terminal stands still. Before the
 * terminal is given away: a last frame that is still on its way would be cut, and a process that is stopped writes nothing more. When the chat
 * closes meanwhile there is nothing to give away any more, and `then` does not run.
 */
export function whenWritten(output: TtyControlStream, then: () => void): void {
  try { output.flushPendingOutput?.(); } catch { /* what is held back comes later then */ }
  isFull = false;
  if ((output.writableLength ?? 0) === 0) return then();
  const wasOpen = keyboardEnhanceActive;
  let [waited, still, left] = [0, 0, bytesLeft(output)];
  let isDone = false;
  const go = (): void => {
    if (isDone) return;
    isDone = true;
    clearInterval(timer);
    if (!wasOpen || keyboardEnhanceActive) then();
  };
  const timer = setInterval(() => {
    const now = bytesLeft(output);
    waited += LOOK_MS;
    still = now < left ? 0 : still + LOOK_MS;
    left = now;
    isFull = still >= STANDS_STILL_MS;
    if (isFull || waited >= WRITTEN_WITHIN_MS) go();
  }, LOOK_MS);
  writeThroughQueue(output, "\u000f", go); // a sign that does nothing on a terminal
}

let isStopping = false;

/**
 * For the key that stops the chat: `stop` runs when the terminal has the last frame ({@link whenWritten}). Gives back what `stop` says, or true
 * while it waits. Pressed again meanwhile it is one stop.
 */
export function stopWhenWritten(output: TtyControlStream, stop: () => boolean): boolean {
  if (isStopping) return true;
  isStopping = true;
  let isStopped = true;
  whenWritten(output, () => {
    isStopping = false;
    isStopped = stop();
  });
  return isStopped;
}

/** True while an {@link enableKeyboardEnhance} push is active and has not yet been popped. */
export function isKeyboardEnhanceActive(): boolean {
  return keyboardEnhanceActive;
}

/** Push enhanced keyboard reporting once; subsequent calls while active are no-ops. */
export function enableKeyboardEnhance(output: TtyControlStream): boolean {
  if (keyboardEnhanceActive) {
    return false;
  }
  keyboardEnhanceActive = true;
  isHandedOver = hasRest = isFull = isStopping = false;
  roomUntil = undefined;
  writeTtyControlSequence(output, KEYBOARD_ENHANCE_ENABLE);
  return true;
}

/**
 * Pop enhanced keyboard reporting if and only if active (prevents double-popping the parent shell). `isForOthers`: the shell or an editor gets the
 * terminal right behind it, so this and what follows does not wait. A chat that closes waits: there its last orders come last.
 */
export function disableKeyboardEnhance(output: TtyControlStream, isForOthers = false): boolean {
  if (!keyboardEnhanceActive) {
    return false;
  }
  keyboardEnhanceActive = false;
  isHandedOver = isForOthers;
  hasRest = false;
  roomUntil = isForOthers && isFull ? 0 : undefined;
  writeTtyControlSequence(output, KEYBOARD_ENHANCE_DISABLE);
  return true;
}

/**
 * Claim the pending keyboard-enhance teardown for `entry.tsx`'s synchronous lifecycle restore.
 * Returns `true` (and marks inactive) only when an active push has not already been popped by
 * unmount or `$EDITOR` suspend, guaranteeing at most one `\x1b[<u` pop per push.
 */
export function consumeKeyboardEnhanceRestore(): boolean {
  if (!keyboardEnhanceActive) {
    return false;
  }
  keyboardEnhanceActive = false;
  return true;
}

const KITTY_LOCK_MODIFIER_MASK = 64 | 128; // CapsLock | NumLock
const KITTY_NEWLINE_MODIFIER_MASK = 1 | 2 | 32; // Shift | Alt | Meta
const KITTY_ENTER_CSI = /^(?:\x1b)?\[(?:13|57414)(?::\d*)*;(\d+)(?::(\d+))?(?:;[\d:]*)?u$/;
const XTERM_ENTER_CSI = /^(?:\x1b)?\[27;(\d+);13~$/;
const LEGACY_ENTER_CSI = /^(?:\x1b)?\[13;(\d+)(?::(\d+))?~$/;
/** Any Kitty CSI key-release report (`:3` event type), with or without the leading ESC Ink strips. */
const KITTY_KEY_RELEASE_CSI = /^(?:\x1b)?\[\d+(?::\d*)*;\d+:3(?:;[\d:]*)?[A-Za-z~u]$/;

function isNewlineModifier(modParam: number): boolean {
  if (!Number.isInteger(modParam) || modParam < 1) {
    return false;
  }
  const active = (modParam - 1) & ~KITTY_LOCK_MODIFIER_MASK;
  return (active & KITTY_NEWLINE_MODIFIER_MASK) !== 0
    && (active & ~KITTY_NEWLINE_MODIFIER_MASK) === 0;
}

function matchesComposerNewlineCsi(chunk: string): boolean {
  const kitty = KITTY_ENTER_CSI.exec(chunk);
  if (kitty !== null) {
    const mod = Number(kitty[1]);
    const eventType = kitty[2] !== undefined ? Number(kitty[2]) : 1;
    return eventType !== 3 && isNewlineModifier(mod);
  }
  const xterm = XTERM_ENTER_CSI.exec(chunk);
  if (xterm !== null) {
    return isNewlineModifier(Number(xterm[1]));
  }
  const legacy = LEGACY_ENTER_CSI.exec(chunk);
  if (legacy !== null) {
    const mod = Number(legacy[1]);
    const eventType = legacy[2] !== undefined ? Number(legacy[2]) : 1;
    return eventType !== 3 && isNewlineModifier(mod);
  }
  return false;
}

/** True when `chunk` is a Kitty keyboard protocol key-release event (`:3` event type). */
export function isKittyKeyReleaseSequence(chunk: string): boolean {
  return chunk.length > 0 && regExpTest(KITTY_KEY_RELEASE_CSI, chunk);
}

const LINE_FEED_BURST = /^([^\r\n]*)(\n+)$/;

/**
 * A run of text followed only by LFs (no CR): the text, then one newline per LF. Not a whole line and one LF:
 * a program drives the chat like that, and the composer reads it as ⌃J only into a draft being written.
 */
function lineFeedBurst(run: string): readonly TerminalInputEvent[] | undefined {
  const match = regExpExec(LINE_FEED_BURST, run);
  if (match === null || (match[1]!.length > 0 && match[2]!.length === 1)) {
    return undefined;
  }
  const newlines = Array.from({ length: match[2]!.length }, (): TerminalInputEvent => ({ kind: "newline" }));
  return [...textEvent(match[1]!), ...newlines];
}

/**
 * Ctrl+Enter as a CSI report (kitty `13;5u`, xterm modifyOtherKeys `27;5;13~`, legacy `13;5~`), with or
 * without the ESC Ink strips. Lock keys are ignored; any other modifier makes it a different chord.
 */
export function isComposerCtrlEnterSequence(chunk: string): boolean {
  const match = KITTY_ENTER_CSI.exec(chunk) ?? XTERM_ENTER_CSI.exec(chunk) ?? LEGACY_ENTER_CSI.exec(chunk);
  if (match === null) return false;
  const mod = Number(match[1]);
  const eventType = match[2] !== undefined ? Number(match[2]) : 1;
  return eventType !== 3 && Number.isInteger(mod) && mod >= 1 && ((mod - 1) & ~KITTY_LOCK_MODIFIER_MASK) === 4;
}

// ── A paste on its way ─────────────────────────────────────────────────────────────────────────

const PASTE_START_EVENT = "\u001b[200~";
const PASTE_END_EVENT = "\u001b[201~";

/**
 * A terminal sends a paste in pieces, over a slow link with pauses between them. When none came for this long (ms), its
 * end is taken for lost and what is there is given. A key that is only typed does not start this time anew.
 */
export const PASTE_REST_MS = 5_000;
/** A key pressed by hand comes at least this long (ms) after the last piece. */
const BY_HAND_MS = 250;
/**
 * The end mark of a paste that was given up can still come so much later (ms). Everything pressed behind the paste comes
 * behind that mark, so a line end before it is the paste's own.
 */
const PASTE_LATE_MS = 60_000;
/** The mark can be lost too: so long after the first line end (ms) somebody presses Enter, and not in vain. */
const PRESSED_AGAIN_MS = 1_000;
/** Single characters that follow each other sooner than this (ms) come from the terminal and not from a hand. */
const PIECE_MS = 50;

/** `text`: a whole paste, or all that came of one. `then`: the key behind it, which ended the waiting. */
export interface GivenPaste {
  readonly kind: "paste";
  readonly text: string;
  readonly then?: string;
}

/**
 * Holds a paste from its start mark to its end mark, so that whatever is on the screen gets it whole and in one go: a
 * page can open or close while it comes, and a line end in it is never Enter. One for all screens of a start.
 */
export interface PasteHold {
  /** A paste has begun and its end mark has not come. */
  isOpen(): boolean;
  /** What an event of the terminal is to a paste: `"held"` when it is a part of one, undefined when it is none of it. */
  take(event: string): GivenPaste | "held" | undefined;
  /** The same at a question: a line end is no answer while the end mark of a paste that was given up can still come. */
  takeAtQuestion(event: string): GivenPaste | "held" | undefined;
  /** How long to wait for the next piece (ms); undefined while no paste is open. */
  waitMs(): number | undefined;
  /** The end does not come: all that is there. */
  giveUp(): GivenPaste | undefined;
}

export function createPasteHold(now: () => number = () => Date.now()): PasteHold {
  let pieces: string[] | undefined;
  let lastAt = 0;
  let pieceAt = 0;
  /** A paste was given without its end mark, and until then more of it may come. */
  let restUntil = Number.NEGATIVE_INFINITY;
  /** The beginning of an end mark that was cut between two reads. */
  let cut = "";
  /** When a paste was given up and its end mark has not come, and when a line end was first taken for a part of it. */
  let givenUpAt: number | undefined;
  let endAt: number | undefined;
  /** What came last of an open paste at a question was a line end alone. */
  let endWasLast = false;

  const give = (then?: string): GivenPaste => {
    const text = (pieces ?? []).join("");
    pieces = undefined;
    cut = "";
    endWasLast = false;
    restUntil = now() + PASTE_REST_MS;
    return { kind: "paste", text, ...(then !== undefined ? { then } : {}) };
  };
  const giveUp = (then?: string): GivenPaste => {
    givenUpAt = now();
    endAt = undefined;
    return give(then);
  };
  const hold: PasteHold = {
    isOpen: () => pieces !== undefined,
    waitMs: () => (pieces === undefined ? undefined : Math.max(0, pieceAt + PASTE_REST_MS - now())),
    giveUp: () => (pieces === undefined ? undefined : giveUp()),
    take(read) {
      const at = now();
      let event = read;
      const pause = at - lastAt;
      lastAt = at;
      // Whatever is pressed comes behind the paste. A report of the terminal, such as a click, says nothing about it.
      if (regExpTest(A_KEY, event)) givenUpAt = undefined;
      if (pieces === undefined) {
        if (event === PASTE_START_EVENT) {
          pieces = [];
          pieceAt = at;
          return "held";
        }
        if (event === PASTE_END_EVENT) {
          restUntil = Number.NEGATIVE_INFINITY;
          return "held"; // its paste was given already
        }
        // A mark whose beginning came in the read before stands in one read with the text behind it.
        if (event.startsWith(PASTE_START_EVENT)) {
          pieces = [event.slice(PASTE_START_EVENT.length)];
          pieceAt = at;
          return "held";
        }
        // The rest of a paste that was given: a line end between other text is a part of it. Enter alone is Enter.
        if (at > restUntil || event.startsWith("\u001b") || !/[^\r\n][\r\n]|[\r\n][^\r\n]/u.test(event)) return undefined;
        if (/[\r\n][^\r\n]/u.test(event)) restUntil = at + PASTE_REST_MS;
        return { kind: "paste", text: event };
      }
      if (cut !== "" && !event.startsWith("\u001b")) event = cut + event;
      cut = "";
      if (event.startsWith(PASTE_END_EVENT)) {
        const behind = event.slice(PASTE_END_EVENT.length);
        const given = give(behind === "" ? undefined : behind);
        restUntil = Number.NEGATIVE_INFINITY;
        return given;
      }
      // ESC alone is the beginning of it when it comes right behind the text, and the key when somebody presses it.
      if (PASTE_END_EVENT.startsWith(event) && (event.length > 1 || pause < BY_HAND_MS)) {
        cut = event;
        pieceAt = at;
        return "held";
      }
      if (event !== read) event = read; // it was no end mark, and an escape sequence in a paste is no text
      if (at - pieceAt > PASTE_REST_MS) return giveUp(event); // the machine slept
      if (event === PASTE_START_EVENT && pause >= BY_HAND_MS) {
        const given = give();
        pieces = [];
        pieceAt = at;
        return given;
      }
      if (pause >= BY_HAND_MS && ESCAPE_ALONE.test(event)) return give();
      if (pause >= BY_HAND_MS && CTRL_C_ALONE.test(event)) return give(event);
      // What a program printed in colour holds escape sequences. In a paste they are no keys and no text.
      const isText = !event.startsWith("\u001b");
      // Nobody presses Enter by hand while the screen says that a paste is still coming in: a line end alone is a piece.
      if ((isText && (event.length > 1 || /[\r\n]/u.test(event))) || pause < PIECE_MS) pieceAt = at;
      if (isText) pieces.push(event);
      return "held";
    },
    takeAtQuestion(event) {
      const at = now();
      const isLate = givenUpAt !== undefined && at - givenUpAt <= PASTE_LATE_MS;
      if (pieces !== undefined) {
        const before = pieceAt;
        const isEnd = at - lastAt >= PIECE_MS && /^[\r\n]+$/u.test(event);
        const taken = hold.take(event);
        if (taken !== "held") return taken;
        // Somebody who presses Enter again and again does not keep a paste open whose end is lost. One line end can be the
        // paste's own, and more text can come behind it.
        if (isEnd && endWasLast) pieceAt = before;
        if (isEnd || !event.startsWith("\u001b")) endWasLast = isEnd;
        return taken;
      }
      if (!isLate || event.startsWith("\u001b") || !/[\r\n]/u.test(event))
        return hold.take(event);
      if (/^[\r\n]+$/u.test(event)) {
        if (endAt !== undefined && at - endAt >= PRESSED_AGAIN_MS) {
          givenUpAt = undefined;
          return hold.take(event);
        }
        endAt ??= at;
      }
      return { kind: "paste", text: event };
    },
  };
  return hold;
}

/** A sign, Esc, an arrow or another named key, alone in a read, and the marks of a paste, which look the same. */
const A_KEY = /^(?:[^\r\n]|\u001b(?:O[A-Z]|\[[\d;:]*[ABCDFHu~]))$/u;

/** The key alone in a read, as a byte or as the report of a terminal that names its keys. */
const ESCAPE_ALONE = /^\u001b(?:\[27(?:;1)?(?::1)?u)?$/;
const CTRL_C_ALONE = /^(?:\u0003|\u001b\[99;5(?::1)?u)$/;

/** The text of a paste as the message box takes it. */
export function pastedText(text: string): string {
  const [event] = pasteEvent(normalizeNewlines(text));
  return event?.kind === "paste" ? event.text : "";
}

// ── Answers to a question about the terminal itself ───────────────────────────────────────────────

/**
 * What a terminal answers when a chat that is already open asks for its name, the size of a cell and whether it draws pictures
 * (pictures-here.ts), and `ESC [ 0 n` as the last one. Older versions of iTerm2 made such an answer to typed text: `GOK` stood in the message box.
 */
const ANSWER_END = "(?:\\u001b\\\\|\\u009c|\\u0007)";
const ANSWER_FIRST = new RegExp(
  `^\\u001b(?:P>\\|[ -~]{0,200}${ANSWER_END}|_G[ -~]{0,400}${ANSWER_END}|\\[6;\\d{1,5};\\d{1,5}t|\\[0n)`,
  "u",
);
/** The beginning of one, cut anywhere behind its ESC. */
const ANSWER_BEGUN =
  /^\u001b(?:P(?:>(?:\|[ -~]{0,200}\u001b?)?)?|_(?:G(?:[A-Za-z](?:=[ -~]{0,400}\u001b?)?)?)?|\[(?:6(?:;\d{0,5}){0,2}|0)?)$/u;
/** Its first two signs alone are a key as well: Alt+P, Alt+_ or Alt+[. */
const ANSWER_KEY = /^\u001b[P_[]$/u;
/** From here on it can be nothing that a person presses. In one piece such a beginning is known, however long ago its ESC came. */
const ANSWER_KNOWN = /^\u001b(?:P>|_G|\[[06])/u;
/** Nor a key that was cut between two reads, so nobody gets its letters: it waits for its end, and keys go past it. */
const ANSWER_SURE = /^\u001b(?:P>\||_G[A-Za-z]=|\[6;\d)/u;
const ANSWER_TEXT = /^\u001b[P_]/u;
/** Ctrl+Page Down and its like, when it was cut after all. */
const CUT_KEY = /^\u001b\[6;[\d:;]*~/u;
/** The last answer. */
export const LAST_ANSWER = "\u001b[0n";
/** So long after the question (ms) such a key waits until it is known whether it is one. */
const ANSWER_AWAITED_MS = 3_000;
/** The pieces of one answer follow each other sooner (ms). A single letter that comes later was typed. */
const ANSWER_PIECE_MS = 1_000;
/**
 * The same behind Esc and behind something that the chat has already got as a key: after a key pressed by hand the next one comes later. So long
 * Esc waits while an answer is out, because it closes and stops things and can be the first byte of one.
 */
const ANSWER_BEHIND_KEY_MS = 50;
/** The rest of one that broke off does not come any more after this (ms). */
const ANSWER_LOST_MS = 10_000;
/** After so long without an answer (ms) Esc waits no longer. One that comes still is taken out, but for an Esc that a read cuts off from it. */
const ANSWER_GIVEN_UP_MS = 30_000;

export interface AnswerReader {
  /** What is left of an event of Ink for the chat, in its order: nothing while it is part of an answer. */
  take(event: string): readonly string[];
}

/**
 * Takes the answers out of the events of the keyboard. `heard` gets each one whole. Until the last one has come it goes on looking, however late
 * that is. `giveLater` gets a key that has waited for the rest of an answer in vain.
 *
 * What still reaches the chat, because it cannot be told from a key: an Esc, when nothing follows it for 50 ms and it was the first byte of an answer
 * or of its end; Alt+P, Alt+_ or Alt+[, when an answer stops for 50 ms behind its first two signs (for a second right after the question); and a letter
 * that comes alone between two pauses of more than a second. The rest of such an answer is taken out, when it comes within ten seconds. And a letter
 * that is pressed while half of an answer is there counts as a piece of it: terminals write an answer in one go, so keys come before or behind it.
 */
export function createAnswerReader(
  heard: (answer: string) => void,
  giveLater: (key: string) => void,
  now: () => number = () => Date.now(),
): AnswerReader {
  const askedAt = now();
  let heardAt = askedAt;
  /** What has come of one that is not whole, from its ESC on, and when the last of it came. */
  let begun = "";
  let cameAt = askedAt;
  /** What of it the chat gets as keys when it is none after all. Empty when it has them already, and when no key begins so. */
  let owed = "";
  /** A key came in the middle of what has begun. Terminals write an answer in one go, so nobody does that but a person whose answer broke off. */
  let isMixed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Nothing has followed: what can be a key is one. */
  const giveOn = (): void => {
    const key = owed;
    owed = "";
    cameAt = now();
    if (key === "") return;
    // A letter by hand in the middle of an answer is no part of it.
    if (key !== "\u001b" && regExpTest(ANSWER_SURE, begun)) begun = begun.slice(0, -key.length);
    giveLater(key);
  };

  /** Takes `text` when it is an answer or the beginning of one, and puts what stands behind it to `left`. */
  const isAnswer = (text: string, keys: string, left: string[]): boolean => {
    const answer = ANSWER_FIRST.exec(text)?.[0];
    if (answer === undefined && text !== "\u001b" && !regExpTest(ANSWER_BEGUN, text)) return false;
    cameAt = now();
    if (answer !== undefined || !text.startsWith(begun)) isMixed = false;
    if (answer !== undefined) {
      begun = owed = "";
      heardAt = cameAt;
      heard(answer);
      const behind = text.slice(answer.length);
      if (behind !== "") left.push(...(behind.startsWith("\u001b") ? take(behind) : [behind]));
      return true;
    }
    begun = text;
    // Inside of one that is sure only the Esc at its end can be a key: the first byte of its end, or pressed by hand.
    const isEsc = text.endsWith("\u001b");
    owed = !regExpTest(ANSWER_SURE, text) ? keys : isEsc ? "\u001b" : "";
    if (isEsc && cameAt - heardAt > ANSWER_GIVEN_UP_MS) {
      left.push(owed);
      owed = "";
    } else if (isEsc || regExpTest(ANSWER_KEY, text)) {
      // What can be a key as well is given on when nothing follows. Only at the beginning an answer in slow pieces is likely.
      const isShort = isEsc || cameAt - askedAt > ANSWER_AWAITED_MS;
      timer = setTimeout(giveOn, isShort ? ANSWER_BEHIND_KEY_MS : ANSWER_PIECE_MS);
    }
    return true;
  };

  /** Whether `event` is the next piece of what has begun, and no key by hand. */
  const isPiece = (event: string): boolean => {
    const text = begun + event;
    if (isMixed && event.length === 1 && event !== "\u001b") return regExpTest(ANSWER_FIRST, text);
    const isSoon =
      now() - cameAt <=
      (owed === "" && !regExpTest(ANSWER_SURE, begun) ? ANSWER_BEHIND_KEY_MS : ANSWER_PIECE_MS);
    if (isSoon || (event.length > 1 && regExpTest(ANSWER_KNOWN, text))) return true;
    // A letter alone after a pause: only behind a beginning that nobody types, when it is its end, its third sign or a figure of a size.
    const isHeld = owed !== "" || regExpTest(ANSWER_SURE, begun);
    return (
      isHeld &&
      begun.length > 2 &&
      (regExpTest(ANSWER_FIRST, text) || /^\u001b(?:\[6;|P>$)/u.test(begun))
    );
  };

  const take = (event: string): readonly string[] => {
    // Esc by hand and the first byte of an answer in one read: Ink makes one event of them.
    const behind = event.startsWith("\u001b\u001b") ? event.slice(1) : "";
    if (
      behind === "\u001b" ||
      (behind !== "" && (regExpTest(ANSWER_FIRST, behind) || regExpTest(ANSWER_BEGUN, behind)))
    )
      return [...take("\u001b"), ...take(behind)];
    clearTimeout(timer);
    const left: string[] = [];
    if (now() - cameAt > ANSWER_LOST_MS) begun = owed = "";
    if (begun !== "") {
      const isNext = isPiece(event);
      if (isNext && isAnswer(begun + event, owed + event, left)) return left;
      if (regExpTest(ANSWER_TEXT, begun) && begun.endsWith("\u001b")) {
        // Esc was pressed in the middle of it.
        if (owed !== "") left.push(owed);
        owed = "";
        begun = begun.slice(0, -1);
        if (isNext && isAnswer(begun + event, "", left)) return left;
      }
      const text = begun + event;
      if (!isNext && event.length === 1 && regExpTest(ANSWER_SURE, begun) && isAnswer(text, "", left)) {
        // One letter after a long pause: typed, or the last one before the end, which comes in the same read then.
        owed = event;
        timer = setTimeout(giveOn, ANSWER_BEHIND_KEY_MS);
        return left;
      }
      if (!isNext && event.length === 1 && text.length <= 3 && regExpTest(ANSWER_BEGUN, text)) {
        // Esc, and after a while a letter or two: by hand most likely, but a slow answer can go on behind them.
        begun = text;
        cameAt = now();
        left.push(owed + event);
        owed = "";
        return left;
      }
      // It was none, or it waits for its end. The key that waited comes first, then what came now; a key that was cut stands together again.
      if (!regExpTest(ANSWER_SURE, begun) || regExpTest(CUT_KEY, text)) {
        const key = regExpTest(CUT_KEY, text) ? begun : owed;
        begun = owed = "";
        if (key.startsWith("\u001b[") && !event.startsWith("\u001b")) return [...left, key + event];
        if (key !== "") left.push(key);
      } else isMixed = true;
    }
    // Behind a key by hand it can be the first of an answer itself.
    if (!event.startsWith("\u001b") || !isAnswer(event, event, left)) left.push(event);
    return left;
  };
  return { take };
}

let answers: AnswerReader | undefined;
/** The guard that is there now. */
let giveOn: (key: string) => void = () => {};

/** From now on answers are looked for in all that is typed, until the last one has come. Asked before {@link LAST_ANSWER} is asked for. */
export function awaitAnswers(heard: (answer: string) => void, now?: () => number): void {
  const reader: AnswerReader = createAnswerReader((answer) => {
    if (answer === LAST_ANSWER && answers === reader) answers = undefined;
    heard(answer);
  }, (key) => giveOn(key), now);
  answers = reader;
}

/** An event of Ink without what the terminal has answered. As it is when nothing was asked. `giveLater` gets a key that had to wait for a moment. */
export function withoutAnswers(event: string, giveLater: (key: string) => void): readonly string[] {
  if (answers === undefined) return [event];
  giveOn = giveLater;
  return answers.take(event);
}

// ── Terminal Focus Reporting (DECSET 1004: `\x1b[I` / `\x1b[O`) ──────────────────────────────────

export const FOCUS_REPORTING_ENABLE = "\x1b[?1004h";
export const FOCUS_REPORTING_DISABLE = "\x1b[?1004l";
export const FOCUS_IN_SEQUENCE = "\x1b[I";
export const FOCUS_OUT_SEQUENCE = "\x1b[O";
const FOCUS_SEQUENCE_PATTERN = /\x1b\[([IO])/g;

/** Parse an exact terminal focus report (`\x1b[I` or `\x1b[O`); returns undefined for all other chunks. */
export function parseTerminalFocusEvent(chunk: string): "focus-in" | "focus-out" | undefined {
  if (chunk === FOCUS_IN_SEQUENCE) return "focus-in";
  if (chunk === FOCUS_OUT_SEQUENCE) return "focus-out";
  return undefined;
}

function consumeFocusSequences(
  event: string,
  onFocusIn?: () => void,
  onFocusOut?: () => void,
): string {
  return event.replace(FOCUS_SEQUENCE_PATTERN, (_match, code: string) => {
    if (code === "I") onFocusIn?.();
    else onFocusOut?.();
    return "";
  });
}

function splitFocusEvents(
  run: string,
  nextToMarker: boolean,
  focusHooks?: {
    readonly onFocusIn?: () => void;
    readonly onFocusOut?: () => void;
    readonly emitFocusEvents?: boolean;
  },
): readonly TerminalInputEvent[] | undefined {
  if (!run.includes(FOCUS_IN_SEQUENCE) && !run.includes(FOCUS_OUT_SEQUENCE)) {
    return undefined;
  }
  const events: TerminalInputEvent[] = [];
  let cursor = 0;
  for (const match of run.matchAll(FOCUS_SEQUENCE_PATTERN)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      events.push(...decodePlainRun(run.slice(cursor, start), true, focusHooks));
    }
    const kind = match[1] === "I" ? "focus-in" : "focus-out";
    if (kind === "focus-in") focusHooks?.onFocusIn?.();
    else focusHooks?.onFocusOut?.();
    if (focusHooks?.emitFocusEvents === true) {
      events.push({ kind });
    }
    cursor = start + match[0].length;
  }
  if (cursor < run.length) {
    events.push(...decodePlainRun(run.slice(cursor), nextToMarker || true, focusHooks));
  }
  return events;
}

export function enableFocusReporting(output: TtyControlStream): void {
  writeTtyControlSequence(output, FOCUS_REPORTING_ENABLE);
}

export function disableFocusReporting(output: TtyControlStream): void {
  writeTtyControlSequence(output, FOCUS_REPORTING_DISABLE);
}

// ── Unbracketed PasteBurst Timing State Machine (adopted from Codex `paste_burst.rs`) ────────────

/** Max inter-character interval (ms) considered part of an unbracketed rapid paste burst. */
export const PASTE_BURST_CHAR_INTERVAL_MS = 18;
/** Idle timeout (ms) after the last burst character before flushing the assembled paste. */
export const PASTE_BURST_ACTIVE_IDLE_MS = 80;
/** Enter-suppression window (ms) after rapid burst activity so `\r` never submits prematurely. */
export const PASTE_BURST_ENTER_SUPPRESS_MS = 120;
/** Minimum rapid consecutive characters required to transition from tentative hold into active burst. */
export const PASTE_BURST_MIN_FAST_CHARS = 3;

export type PasteBurstDecision =
  | { readonly kind: "hold" }
  | { readonly kind: "passthrough"; readonly text: string }
  | { readonly kind: "paste"; readonly text: string; readonly unmarked: true }
  | { readonly kind: "newline" }
  | { readonly kind: "submit" };

export interface PasteBurstOptions {
  readonly now?: () => number;
  readonly charIntervalMs?: number;
  readonly activeIdleMs?: number;
  readonly enterSuppressMs?: number;
  readonly minFastChars?: number;
}

export interface PasteBurstStateMachine {
  /** Feed a printable character or chunk arriving outside bracketed paste markers. */
  onChar(chunk: string, atMs?: number): readonly PasteBurstDecision[];
  /** Feed an Enter (`\r`/`\n`) keystroke; suppresses submit while a burst or post-burst window is active. */
  onEnter(atMs?: number): readonly PasteBurstDecision[];
  /** Flush any due tentative char or active burst buffer if its timeout has elapsed. */
  flushIfDue(atMs?: number): readonly PasteBurstDecision[];
  /** Immediately flush any buffered tentative char or active burst. */
  flushNow(): readonly PasteBurstDecision[];
  /** True while buffering a burst or inside the post-burst Enter-suppression window. */
  isActive(atMs?: number): boolean;
  /** True while Enter must be treated as a newline rather than submitting the composer. */
  shouldSuppressEnter(atMs?: number): boolean;
  /** Reset all internal state. */
  reset(): void;
}

function isPlainAsciiSingleChar(text: string): boolean {
  if (text.length !== 1) return false;
  const code = text.charCodeAt(0);
  return code >= 0x20 && code <= 0x7e;
}

/**
 * Pure timing state machine for rapid unbracketed multi-line pastes over SSH/Windows/broken
 * multiplexers (adopted from Codex `bottom_pane/paste_burst.rs`).
 *
 * - Holds tentative single ASCII characters briefly when arriving faster than human typing.
 * - Non-ASCII / IME characters pass through without hold so IME composition is never delayed.
 * - Once rapid characters cross {@link PASTE_BURST_MIN_FAST_CHARS} (or an Enter arrives within
 *   {@link PASTE_BURST_CHAR_INTERVAL_MS} of rapid characters), activates burst buffering and opens
 *   a {@link PASTE_BURST_ENTER_SUPPRESS_MS} Enter-suppression window so the first `\r` NEVER submits.
 */
export function createPasteBurstStateMachine(options: PasteBurstOptions = {}): PasteBurstStateMachine {
  const now = options.now ?? (() => Date.now());
  const charIntervalMs = Math.max(1, options.charIntervalMs ?? PASTE_BURST_CHAR_INTERVAL_MS);
  const activeIdleMs = Math.max(charIntervalMs, options.activeIdleMs ?? PASTE_BURST_ACTIVE_IDLE_MS);
  const enterSuppressMs = Math.max(activeIdleMs, options.enterSuppressMs ?? PASTE_BURST_ENTER_SUPPRESS_MS);
  const minFastChars = Math.max(2, Math.floor(options.minFastChars ?? PASTE_BURST_MIN_FAST_CHARS));

  let active = false;
  let buffer = "";
  let fastCount = 0;
  let lastCharAt = Number.NEGATIVE_INFINITY;
  let burstWindowUntil = Number.NEGATIVE_INFINITY;

  const flushBuffered = (): readonly PasteBurstDecision[] => {
    if (buffer.length === 0) {
      active = false;
      fastCount = 0;
      return [];
    }
    const text = sanitizePastedText(normalizeNewlines(buffer));
    const wasActive = active || buffer.includes("\n");
    buffer = "";
    active = false;
    fastCount = 0;
    if (text.length === 0) {
      return [];
    }
    return wasActive
      ? [{ kind: "paste", text, unmarked: true }]
      : [{ kind: "passthrough", text }];
  };

  return {
    onChar(chunk, atMs = now()) {
      if (chunk.length === 0) {
        return [];
      }
      const events: PasteBurstDecision[] = [];
      const delta = atMs - lastCharAt;
      const isRapid = delta >= 0 && delta <= charIntervalMs;
      const normalized = normalizeNewlines(chunk);

      // Flush stale tentative buffer if a human pause elapsed before this character.
      if (!active && buffer.length > 0 && !isRapid) {
        events.push(...flushBuffered());
      } else if (active && delta > activeIdleMs) {
        events.push(...flushBuffered());
      }

      lastCharAt = atMs;

      // Multi-char chunk with embedded newlines immediately enters/flushes as burst content.
      if (normalized.includes("\n")) {
        active = true;
        buffer += normalized;
        fastCount = Math.max(fastCount + normalized.length, minFastChars);
        burstWindowUntil = atMs + enterSuppressMs;
        return [...events, { kind: "hold" }];
      }

      if (active) {
        buffer += normalized;
        fastCount += normalized.length;
        burstWindowUntil = atMs + enterSuppressMs;
        return [...events, { kind: "hold" }];
      }

      // Multi-char printable burst delivered in one read without newlines.
      if (normalized.length >= minFastChars) {
        active = true;
        buffer += normalized;
        fastCount += normalized.length;
        burstWindowUntil = atMs + enterSuppressMs;
        return [...events, { kind: "hold" }];
      }

      if (isRapid) {
        buffer += normalized;
        fastCount += normalized.length;
        if (fastCount >= minFastChars) {
          active = true;
          burstWindowUntil = atMs + enterSuppressMs;
        }
        return [...events, { kind: "hold" }];
      }

      // First character after idle: tentatively hold single ASCII char; pass through non-ASCII/IME immediately.
      if (isPlainAsciiSingleChar(normalized)) {
        buffer = normalized;
        fastCount = 1;
        return [...events, { kind: "hold" }];
      }
      fastCount = 1;
      return [...events, { kind: "passthrough", text: sanitizePastedText(normalized) }];
    },

    onEnter(atMs = now()) {
      const delta = atMs - lastCharAt;
      const isRapid = delta >= 0 && delta <= charIntervalMs;

      // Active burst (or rapid arrival right after buffered chars): absorb newline, never submit!
      if (active && delta <= activeIdleMs) {
        buffer += "\n";
        lastCharAt = atMs;
        burstWindowUntil = atMs + enterSuppressMs;
        return [{ kind: "hold" }];
      }
      if (!active && buffer.length > 0 && isRapid && fastCount >= 2) {
        active = true;
        buffer += "\n";
        lastCharAt = atMs;
        burstWindowUntil = atMs + enterSuppressMs;
        return [{ kind: "hold" }];
      }

      const events: PasteBurstDecision[] = [];
      if (buffer.length > 0) {
        events.push(...flushBuffered());
      }

      // Inside the post-burst Enter-suppression window: convert `\r` to newline, never submit!
      if (atMs < burstWindowUntil) {
        burstWindowUntil = atMs + enterSuppressMs;
        lastCharAt = atMs;
        return [...events, { kind: "newline" }];
      }

      lastCharAt = atMs;
      return [...events, { kind: "submit" }];
    },

    flushIfDue(atMs = now()) {
      if (buffer.length === 0) {
        return [];
      }
      const threshold = active ? activeIdleMs : charIntervalMs;
      if (atMs - lastCharAt >= threshold) {
        return flushBuffered();
      }
      return [];
    },

    flushNow() {
      return flushBuffered();
    },

    isActive(atMs = now()) {
      return active || atMs < burstWindowUntil;
    },

    shouldSuppressEnter(atMs = now()) {
      const delta = atMs - lastCharAt;
      if (active && delta <= activeIdleMs) return true;
      if (!active && buffer.length > 0 && delta >= 0 && delta <= charIntervalMs && fastCount >= 2) return true;
      return atMs < burstWindowUntil;
    },

    reset() {
      active = false;
      buffer = "";
      fastCount = 0;
      lastCharAt = Number.NEGATIVE_INFINITY;
      burstWindowUntil = Number.NEGATIVE_INFINITY;
    },
  };
}

// Imported last (imports are hoisted) so the lines above keep the numbers the docs cite.
import { writeSync } from "node:fs";
import { isatty } from "node:tty";
import { regExpExec, regExpTest } from "../../own-fields.js";

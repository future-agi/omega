/**
 * The terminal input guard — the one layer that sees every key event before any `useInput` handler.
 *
 * WHY IT SITS HERE
 *
 * Ink reads stdin, splits it into key events (`input-parser.js`, which already joins an escape
 * sequence split across two reads), and broadcasts each event on its internal stdin emitter. Every
 * `useInput` hook in the tree is a listener on that emitter. Three problems cannot be solved inside a
 * listener, because they happen either before the listeners run or across all of them:
 *
 *  1. INK CRASHES ON SOME ESCAPE SEQUENCES. For a CSI sequence Ink cannot name, `parseKeypress` can
 *     still set `ctrl` (the modifier parse reads `ESC[0m` / `ESC[31m` / `ESC[6n` as "ctrl held"),
 *     `useInput` then sets `input = keypress.name` (undefined), and `input.startsWith` throws inside
 *     the stdin `readable` listener. Nothing catches it: the process dies with the terminal left raw
 *     and bracketed paste on. Pasting `git diff --color=always` output was enough, and so is Ctrl-F1
 *     on xterm (`ESC[1;5P`). This guard drops those events, and contains any listener that throws.
 *
 *  2. A PASTE COMES IN PIECES, AND CARRIES TERMINAL OUTPUT. All that comes between the marks of a
 *     bracketed paste is text: no line end in it is Enter, no escape sequence in it is a key (Ink strips
 *     their ESC, so the composer received `[31m` as draft text). The guard holds a paste until its end
 *     mark, drops the escape sequences, and hands over the start mark, the whole text and the end mark
 *     in one go, to whatever is on the screen then (`createPasteHold` in terminal-input.ts).
 *
 *  3. CTRL-C TWICE MUST ALWAYS EXIT. The App's own double-press lives in its global key handler, which
 *     stands down whenever an overlay is open and only interrupts while a turn is busy — so an open
 *     overlay, a wedged overlay or a stuck turn made the app impossible to leave from the keyboard.
 *     The guard counts Ctrl-C independently of which handlers are active: the first press passes
 *     through untouched (it interrupts, closes the overlay, or arms the idle hint as before), and a
 *     second press inside the window is consumed and exits.
 *
 *  4. OPTION-AS-META PUNCTUATION ARRIVES AS TEXT. A terminal set to send Option as Meta writes ⌥.
 *     as ESC then `.`. Ink's parser marks ESC+letter and ESC+digit as meta but not ESC+punctuation, so
 *     `useInput` stripped the ESC and delivered a plain `.`: the advertised ⌥, / ⌥. effort keys never
 *     fired and typed `,` and `.` into the draft instead. The guard rewrites that one event into the
 *     kitty-keyboard report for the same chord (`ESC[46;3u`, Alt+`.`), which Ink already surfaces as
 *     `input: "."` with `key.meta` — so every handler sees what the person pressed.
 *
 *  5. A LATE TERMINAL ANSWER IS NOT TYPING. The background query the chat sends at launch (OSC 11,
 *     then DA1) can be answered after its bounded wait, over a slow link, and Ink would deliver the
 *     answer as keys: `]11;rgb:ffff/ffff/ffff\` landed in the draft and reached the model. Outside a
 *     paste, the guard runs every event through `createTerminalReplyFilter` (terminal-input.ts) first.
 *
 *  6. WIN32 INPUT RECORDS ARE NOT DRAFT TEXT. ConPTY can send the Win32 `KEY_EVENT_RECORD` VT form
 *     (`CSI Vk;Sc;Uc;Kd;Cs;Rc _`) when a Windows Terminal is connected to WSL or another ConPTY hop.
 *     The guard decodes key-down records into the same bytes/CSI keys Ink already understands,
 *     drops key-up and modifier-only records, and buffers a record split across reads. The TUI does
 *     not enable `?9001h`; this is a defensive decoder for terminals that already selected the mode.
 *
 * The decision logic is a pure state machine ({@link createTerminalInputGuard}) so every rule is
 * tested without Ink; {@link installTerminalInputGuard} is the thin emitter hook.
 */

import { type ChatForWheel, WheelByKeys } from "./wheel-by-keys.js"; import { ReportPieces } from "./mouse.js";
import { FIRST_REPEAT_MS, isEnterRun, pressedKey } from "./held-key.js"; import { asInkGives, BEGINS_SEQUENCE, goesOn, isAltMove, isAnswerBegun, isAnswerWhole, isEscKey, isBegun, isTextForBox, isWhole, partsOf } from "./behind-esc.js";
import { COMPOSER_ALT_ENTER_MS, createPasteHold, createTerminalReplyFilter, type GivenPaste, isComposerNewlineSequence, parseTerminalFocusEvent, type PasteHold, type TerminalReplyFilter, withoutAnswers } from "./terminal-input.js";

const ESC = "\u001b";

/** Bracketed-paste markers as Ink emits them: each is its own event, ESC still attached. */
const PASTE_START_EVENT = `${ESC}[200~`;
/** How such a mark begins. Alone in a read it is Alt+[, or the terminal has cut the mark there. */
const MARK_BEGUN = `${ESC}[`;
const PASTE_END_EVENT = `${ESC}[201~`;

/**
 * A handler of its own that has seen a start marker and no end takes the paste for over after this. The
 * guard hands over both in one go, so this is for a screen without it.
 */
export const PASTE_STALE_MS = 1_000;

/** Alt+[ in an old terminal, or the beginning of a mark that was cut between two reads: what comes next tells. */
const CUT_MARK = `${ESC}[`;

/** A timer that comes later than this (ms) was held up, and so was the reading of keys. */
const LATE_MS = 5;
/** On a machine that is always late the keys behind an Esc wait no longer than this many times. */
const MOST_WAITS = 20;
/** And no longer than this (ms) for the next piece: a key that is held down would never end. */
const LONGEST_ROW_MS = 700;
/** The chat takes the place of the first screen right behind it. After this long (ms) it is another start, and nothing goes on. */
const SCREEN_CHANGE_MS = 1_000;
/** What still waited behind an Esc when a screen went away, for each terminal: the next screen waits on with it. */
const rows = new WeakMap<object, { readonly reads: string[]; readonly isOpen: boolean; readonly isFromList: boolean; readonly at: number }>();

/** A paste that is on its way for longer than this (ms) is one the person waits for. */
const SLOW_PASTE_MS = 700;

/** Ctrl-C as a legacy control byte, and as a kitty-keyboard CSI-u report (`c` = 99, ctrl = 5). */
const CTRL_C_LEGACY = "\u0003";
const CTRL_D_LEGACY = "\u0004";
const CTRL_F_LEGACY = "\u0006";
const CTRL_C_KITTY = /^\u001b\[99(?::\d*)*;(\d+)(?::(\d+))?(?:;[\d:]*)?u$/;

/** An SGR colour/attribute sequence. The SGR MOUSE report (`ESC[<…m`) is a real input and is kept. */
const SGR_SEQUENCE = /^\u001b\[[0-9;:]*m$/;
/** An SGR mouse report (press `M` / release `m`). */
const SGR_MOUSE_EVENT = /^\u001b\[<\d+;\d+;\d+[Mm]$/;

/**
 * ConPTY's Win32 input mode (`CSI ? 9001 h`) encodes KEY_EVENT_RECORD as
 * `CSI Vk;Sc;Uc;Kd;Cs;Rc _`. A terminal may omit trailing/default fields, so the parser accepts
 * empty parameters and fills the defaults from Microsoft's protocol: zero for all fields except the
 * repeat count, which defaults to one. The optional ESC covers Ink's normal event and its stripped
 * form for an unknown CSI sequence.
 */
const WIN32_INPUT_RECORD = /^(?:\u001b)?\[([0-9]*(?:;[0-9]*){0,5})_$/;
const WIN32_INPUT_MODE = /^\u001b\[\?9001[hl]$/;
const WIN32_INPUT_PARTIAL = /^(?:\u001b)?\[[0-9;]+$/;
const WIN32_INPUT_PREFIX = /^(?:\u001b)?\[[0-9;]+/;
const WIN32_SHIFT = 0x10;
const WIN32_LEFT_ALT = 0x02;
const WIN32_RIGHT_ALT = 0x01;
const WIN32_LEFT_CTRL = 0x08;
const WIN32_RIGHT_CTRL = 0x04;

interface Win32KeyRecord {
  readonly virtualKey: number;
  readonly unicodeChar: number;
  readonly keyDown: number;
  readonly controlKeyState: number;
  readonly repeatCount: number;
}

function parseWin32InputRecord(event: string): Win32KeyRecord | undefined {
  const match = WIN32_INPUT_RECORD.exec(event);
  if (match === null) {
    return undefined;
  }
  const values = match[1]!.split(";").map((value) => value === "" ? 0 : Number(value));
  const [virtualKey = 0, , unicodeChar = 0, keyDown = 0, controlKeyState = 0, repeatCount = 1] = values;
  if (
    values.some((value) => !Number.isInteger(value) || value < 0)
    || unicodeChar > 0x10_ffff
    || (unicodeChar >= 0xd8_00 && unicodeChar <= 0xdf_ff)
    || (keyDown !== 0 && keyDown !== 1)
    || repeatCount < 1
    || repeatCount > 1_000
  ) {
    return undefined;
  }
  return { virtualKey, unicodeChar, keyDown, controlKeyState, repeatCount };
}

/** True for a complete or malformed Win32 record, so malformed protocol bytes are never typed. */
function looksLikeWin32InputRecord(event: string): boolean {
  return /^(?:\u001b)?\[[0-9;]*_/.test(event);
}

function win32ModifierParam(controlKeyState: number): number {
  let modifier = 1;
  if ((controlKeyState & WIN32_SHIFT) !== 0) modifier += 1;
  if ((controlKeyState & (WIN32_LEFT_ALT | WIN32_RIGHT_ALT)) !== 0) modifier += 2;
  if ((controlKeyState & (WIN32_LEFT_CTRL | WIN32_RIGHT_CTRL)) !== 0) modifier += 4;
  return modifier;
}

const WIN32_SPECIAL_KEYS: Readonly<Record<number, string>> = {
  8: "\x7f", // VK_BACK
  9: "\t", // VK_TAB
  13: "\r", // VK_RETURN
  27: ESC, // VK_ESCAPE
  33: `${ESC}[5~`, // VK_PRIOR
  34: `${ESC}[6~`, // VK_NEXT
  35: `${ESC}[F`, // VK_END
  36: `${ESC}[H`, // VK_HOME
  37: `${ESC}[D`, // VK_LEFT
  38: `${ESC}[A`, // VK_UP
  39: `${ESC}[C`, // VK_RIGHT
  40: `${ESC}[B`, // VK_DOWN
  45: `${ESC}[2~`, // VK_INSERT
  46: `${ESC}[3~`, // VK_DELETE
  112: `${ESC}OP`, // VK_F1
  113: `${ESC}OQ`, // VK_F2
  114: `${ESC}OR`, // VK_F3
  115: `${ESC}OS`, // VK_F4
  116: `${ESC}[15~`, // VK_F5
  117: `${ESC}[17~`, // VK_F6
  118: `${ESC}[18~`, // VK_F7
  119: `${ESC}[19~`, // VK_F8
  120: `${ESC}[20~`, // VK_F9
  121: `${ESC}[21~`, // VK_F10
  122: `${ESC}[23~`, // VK_F11
  123: `${ESC}[24~`, // VK_F12
};

const WIN32_MODIFIED_CSI_KEYS: Readonly<Record<number, string>> = {
  35: "F", 36: "H", 37: "D", 38: "A", 39: "C", 40: "B",
};

/** Convert one Win32 KEY_EVENT_RECORD to bytes that the existing Ink reducer already handles. */
export function decodeWin32InputRecord(event: string): string | undefined {
  const record = parseWin32InputRecord(event);
  if (record === undefined || record.keyDown === 0) {
    return undefined;
  }
  const modifier = win32ModifierParam(record.controlKeyState);
  if (record.unicodeChar !== 0) {
    const text = String.fromCodePoint(record.unicodeChar);
    const withAlt = (record.controlKeyState & (WIN32_LEFT_ALT | WIN32_RIGHT_ALT)) !== 0 && (record.controlKeyState & (WIN32_LEFT_CTRL | WIN32_RIGHT_CTRL)) === 0
      ? `${ESC}${text}`
      : text;
    return withAlt.repeat(record.repeatCount);
  }
  const key = WIN32_SPECIAL_KEYS[record.virtualKey];
  if (key === undefined) {
    // ConPTY can omit UnicodeChar for Ctrl+Alt combinations. Virtual-key values for printable
    // ASCII keys still provide enough information to preserve the chord as Kitty CSI-u.
    if (record.virtualKey >= 0x20 && record.virtualKey <= 0x7e) {
      const hasCtrl = (record.controlKeyState & (WIN32_LEFT_CTRL | WIN32_RIGHT_CTRL)) !== 0;
      const hasShift = (record.controlKeyState & WIN32_SHIFT) !== 0;
      const hasAlt = (record.controlKeyState & (WIN32_LEFT_ALT | WIN32_RIGHT_ALT)) !== 0;
      if (record.virtualKey === 0x43 && hasCtrl && !hasShift && !hasAlt) {
        return CTRL_C_LEGACY;
      }
      const chord = modifier === 1
        ? String.fromCodePoint(record.virtualKey)
        : `${ESC}[${record.virtualKey};${modifier}u`;
      return chord.repeat(record.repeatCount);
    }
    // Modifier-only records and unsupported non-text keys have no useful character representation.
    return undefined;
  }
  if (modifier === 1) {
    return key.repeat(record.repeatCount);
  }
  if (record.virtualKey === 8) return `${ESC}[127;${modifier}u`;
  if (record.virtualKey === 9) return `${ESC}[9;${modifier}u`;
  if (record.virtualKey === 13) return `${ESC}[13;${modifier}u`;
  const final = WIN32_MODIFIED_CSI_KEYS[record.virtualKey];
  if (final !== undefined) return `${ESC}[1;${modifier}${final}`;
  // Modified function keys do not have a safe Ink key name; dropping them is preferable to leaking
  // their CSI bytes into the composer, and the unmodified key remains fully supported above.
  return undefined;
}

// ---- A faithful replica of the part of Ink 6.8's `parseKeypress` that decides the crash ----------
// (ink/build/parse-keypress.js). Kept literal so a reviewer can diff it against the pinned version.
const INK_FN_KEY = /^(?:\x1b+)(O|N|\[|\[\[)(?:(\d+)(?:;(\d+))?([~^$])|(?:1;)?(\d+)?([a-zA-Z]))/;
const INK_KITTY_KEY = /^\x1b\[(\d+)(?:;(\d+)(?::(\d+))?(?:;([\d:]+))?)?u$/;
const INK_KITTY_SPECIAL_KEY = /^\x1b\[(\d+);(\d+):(\d+)([A-Za-z~])$/;
const INK_META_KEY = /^(?:\x1b)([a-zA-Z0-9])$/;
/** Every code Ink's `keyName` table can name. A ctrl-modified code NOT in here is the crash. */
const INK_NAMED_CODES: ReadonlySet<string> = new Set([
  "OP", "OQ", "OR", "OS", "[11~", "[12~", "[13~", "[14~", "[[A", "[[B", "[[C", "[[D", "[[E",
  "[15~", "[17~", "[18~", "[19~", "[20~", "[21~", "[23~", "[24~",
  "[A", "[B", "[C", "[D", "[E", "[F", "[H", "OA", "OB", "OC", "OD", "OE", "OF", "OH",
  "[1~", "[2~", "[3~", "[4~", "[5~", "[6~", "[[5~", "[[6~", "[7~", "[8~",
  "[a", "[b", "[c", "[d", "[e", "[2$", "[3$", "[5$", "[6$", "[7$", "[8$",
  "Oa", "Ob", "Oc", "Od", "Oe", "[2^", "[3^", "[5^", "[6^", "[7^", "[8^", "[Z",
]);

/**
 * ESC followed by one printable ASCII punctuation character — what a terminal with Option-as-Meta sends
 * for ⌥ plus that key. `[ \ ] ^ _` are left out: after ESC they open or close control strings (CSI,
 * ST, OSC, PM, APC), and letters, digits and space are already meta in Ink's own parser.
 */
const META_PUNCTUATION_EVENT = /^\u001b([!-\/:-@`{-~])$/;

/**
 * The event Ink should see for an Option-as-Meta punctuation chord: the kitty-keyboard report for the
 * same key with Alt held (`ESC[<codepoint>;3u`), which Ink 6.8 delivers as `input` = the character
 * with `key.meta` set. `undefined` when the event is not such a chord. Pure.
 */
export function metaPunctuationAsKitty(event: string): string | undefined {
  const match = META_PUNCTUATION_EVENT.exec(event);
  if (match === null) {
    return undefined;
  }
  return `${ESC}[${match[1]!.codePointAt(0)};3u`;
}

/**
 * True when Ink's `useInput` would throw on this event: `parseKeypress` reports `ctrl` for a code its
 * table cannot name, and `useInput` then calls `.startsWith` on the undefined name. Pure.
 */
export function crashesInkKeyParser(sequence: string): boolean {
  if (!sequence.startsWith(ESC)) {
    return false;
  }
  if (INK_KITTY_KEY.test(sequence) || INK_KITTY_SPECIAL_KEY.test(sequence) || INK_META_KEY.test(sequence)) {
    return false;
  }
  const parts = INK_FN_KEY.exec(sequence);
  if (parts === null) {
    return false;
  }
  const code = [parts[1], parts[2], parts[4], parts[6]].filter(Boolean).join("");
  // Mirrors `(parts[3] || parts[5] || 1) - 1`: the STRING "0" is truthy there, so `ESC[0m` reads as
  // modifier -1, whose bit pattern has the ctrl bit set.
  const modifier = Number(parts[3] || parts[5] || 1) - 1;
  return (modifier & 4) !== 0 && !INK_NAMED_CODES.has(code);
}

/** Is this key event Ctrl-C (legacy byte or kitty report, ignoring lock keys and key-release)? Pure. */
export function isCtrlCEvent(event: string): boolean {
  return event === CTRL_C_LEGACY || isKittyCtrlCEvent(event);
}

export interface TerminalInputGuardOptions {
  /** A second Ctrl-C within this window of the first exits. */
  readonly exitWindowMs: number;
  /** When an earlier screen took a first Ctrl-C, on the clock of `now`. It counts here as a first press seen then. */
  readonly firstCtrlCAt?: number;
  /** Called on the exiting (second) Ctrl-C. The event is consumed; no handler sees it. */
  readonly onExit: () => void;
  /** Called on a first (arming) Ctrl-C. The event still reaches every active handler. */
  readonly onArmed?: () => void;
  /**
   * Offered every SGR mouse report outside a paste; returning true consumes it (no handler sees it).
   * The fullscreen main view uses this to turn the wheel into transcript scrolling without the
   * composer ever receiving the report as text.
   */
  readonly onMouse?: (event: string) => boolean;
  /** Offered every Ctrl-C first; returning true consumes it: it copied marked text. */
  readonly onCopy?: () => boolean;
  /** The window of the terminal got the focus, or lost it. */
  readonly onFocus?: (hasFocus: boolean) => void;
  /** Any key that is neither the mouse nor part of a paste. */
  readonly onKey?: () => void;
  /** Asked with every key before anybody else hears it: true when it was for a row of the chat that the keys have marked (work-flow-state.ts). */
  readonly takesKey?: (key: string) => boolean;
  /** Fired when DECSET 1004 focus-in (`\x1b[I`) arrives; consumed without leaking into the composer. */
  readonly onFocusIn?: () => void;
  /** Offered every Esc first; returning true consumes it: it ended the voice that reads a reply, and one press ends one thing. */
  readonly onEsc?: () => boolean;
  /** Offered Shift+Up and Shift+Down, wherever the keys go just then; returning true consumes it: the chat went to a message of the person. */
  readonly onOwnMessage?: (direction: "up" | "down") => boolean;
  /** Ctrl+F and what is typed behind it (find-door.ts): a key or a pasted text that is taken there reaches no handler. */
  readonly find?: Pick<FindDoor, "isHere" | "takes">;
  /** Injectable clock; defaults to `Date.now`, read at each event (so a mocked clock is honoured). */
  readonly now?: () => number;
  /** Whether something else than the message box takes the keys, where {@link questionIsOnScreen} does not know it. */
  readonly isAsked?: () => boolean;
  /** Takes the terminal's replies out of the events; one for every screen of a start that asked (background-question.ts). */
  readonly replies?: TerminalReplyFilter;
  /** The paste that is on its way; one for every screen of a start, because the screen can change in the middle of it. */
  readonly paste?: PasteHold;
}

export interface TerminalInputGuard {
  /** `event` as the key events it holds: keys that arrive in one read are one event, so each Ctrl-C is cut out of it, and
   *  the text read with it goes to the draft, without an Enter, or nowhere. A paste stays whole. */
  separate(event: string): readonly string[];
  /** The event to broadcast (possibly unchanged), or `undefined` to drop it: also a piece of a paste, which is given whole. */
  filter(event: string): string | SplitEscape | GivenPaste | undefined;
  /** Whether a pasted text is for the search in the chat, so that no handler gets it. */
  isForFind(pasted: string): boolean;
  /** The paste that is on its way. */
  readonly paste: PasteHold;
  /** A question, or a list that takes the keys, is on the screen. */
  isAsked(): boolean;
  /**
   * Forget the armed Ctrl-C. A handler calls this when the press it just saw did something ELSE —
   * idle Ctrl-C with a draft clears the draft — so the next press is a first press again and cannot
   * exit with work the person was never warned about.
   */
  disarm(): void;
}

export function createTerminalInputGuard(options: TerminalInputGuardOptions): TerminalInputGuard {
  const now = options.now ?? (() => Date.now());
  const replies = options.replies ?? createTerminalReplyFilter({ now, onFocusIn: () => { options.onFocus?.(true); options.onFocusIn?.(); }, onFocusOut: () => options.onFocus?.(false) });
  const paste = options.paste ?? createPasteHold(now);
  let lastCtrlCAt = options.firstCtrlCAt;
  let win32Buffer = "";
  let win32Seen = false;
  /** The last event was {@link MARK_BEGUN}, and it was given on as the key. */
  let isMarkBegun = false;
  let escTakenAt: number | undefined;

  const isAsked = (): boolean => questionIsOnScreen() || options.isAsked?.() === true;
  return {
    paste,
    isAsked, isBoxMenu: () => !questionIsOnScreen() && options.isBoxMenu?.() === true,
    isForFind: (pasted) => options.find?.takes(pasted, true) === true,
    separate(event) {
      // Esc and Ctrl+F in one read are two keys: what is typed behind them is for the search.
      if (event === ESC + CTRL_F_LEGACY && !paste.isOpen() && options.find?.isHere() === true) return [ESC, CTRL_F_LEGACY];
      // So are Esc and a key that leaves: while the chat starts, both can wait for the same read.
      if ((event === ESC + CTRL_C_LEGACY || event === ESC + CTRL_D_LEGACY) && !paste.isOpen()) return [ESC, event.slice(1)];
      if (paste.isOpen() || event.startsWith(ESC)) return [event];
      // What is typed right behind Ctrl+F is for the search, so the key has to be one of its own.
      if (event.length > 1 && event.includes(CTRL_F_LEGACY) && options.find?.isHere() === true)
        return event.split(/(\u0006)/u).filter((part) => part !== "").flatMap((part) => this.separate(part));
      const takesText = options.takesText?.() === true;
      // Ctrl+D behind typed letters would take them along: the box knows no such text. Where letters are answers, it stays as it is.
      if (!event.includes(CTRL_C_LEGACY) && !(takesText && event.length > 1 && event.includes(CTRL_D_LEGACY))) return [event];
      return (event.match(takesText ? /[\u0003\u0004]|[^\u0003\u0004]+/g : /\u0003|[^\u0003]+/g) ?? [])
        .map((part) => part === CTRL_C_LEGACY || part === CTRL_D_LEGACY ? part : takesText ? part.replace(CONTROL_KEYS_AROUND_TEXT, "") : "")
        .filter((part) => part.length > 0);
    },
    filter(raw) {
      // What is pasted is the person's text, whatever it looks like: no record, no reply and no key is read from it.
      if (paste.isOpen()) {
        const taken = options.takesText?.() === true ? paste.take(raw) : paste.takeAtQuestion(raw);
        return taken === "held" ? undefined : taken;
      }
      let rawEvent = raw;
      // A new escape sequence (a paste marker, an arrow) can never continue a split record.
      const buffered = raw.startsWith(ESC) ? "" : isMarkBegun && /^20[01]~/u.test(raw) ? MARK_BEGUN : win32Buffer;
      isMarkBegun = raw === MARK_BEGUN;
      win32Buffer = "";
      const candidate = buffered + raw;
      if (heardPlace(candidate)) return undefined; // also one that was cut between two reads
      const escaped = candidate.startsWith(ESC);
      // A bare `[…` chunk is a record only once this terminal has sent a real ESC-prefixed one;
      // before that it is the person's typing (`[2024_Q3] report`, `[1]`).
      if (candidate.startsWith(PASTE_START_EVENT) || candidate.startsWith(PASTE_END_EVENT)) {
        rawEvent = candidate; // the mark of a paste, cut between two reads
      } else if (escaped || win32Seen) {
        if (WIN32_INPUT_RECORD.test(candidate)) {
          if (escaped) win32Seen = true;
          const decoded = decodeWin32InputRecord(candidate);
          if (decoded === undefined) {
            return undefined; // key-up and modifier-only records are not key input
          }
          rawEvent = decoded;
        } else if (WIN32_INPUT_PARTIAL.test(candidate)) {
          win32Buffer = candidate;
          return undefined;
        } else if (looksLikeWin32InputRecord(candidate) || (escaped && buffered.length > 0 && WIN32_INPUT_PREFIX.test(candidate))) {
          // A malformed record must not leak its protocol bytes into the composer. Other CSI
          // sequences, including an arrow split after `ESC[`, continue through the normal guard.
          return undefined;
        } else {
          rawEvent = candidate; // not a record after all: typed bytes pass through
        }
      }
      if (WIN32_INPUT_MODE.test(rawEvent)) {
        return undefined;
      }

      const focusEvent = parseTerminalFocusEvent(rawEvent);
      if (focusEvent !== undefined) {
        options.onFocus?.(focusEvent === "focus-in"); if (focusEvent === "focus-in") options.onFocusIn?.();
        return undefined;
      }
      const event = replies.filter(rawEvent);
      if (event === undefined) {
        return undefined; // a terminal's late answer to the background query
      }
      const taken = options.takesText?.() === true ? paste.take(event) : paste.takeAtQuestion(event);
      if (taken !== undefined) return taken === "held" ? undefined : taken;
      const at = now();

      if (isKittyKeyReleaseEvent(event)) {
        return undefined;
      }

      if (FOCUS_REPORT.test(event)) {
        options.onFocus?.(event.endsWith("I"));
        return undefined;
      }
      const normalized = modifyOtherKeysAsKitty(event) ?? normalizeKeypad(event) ?? legacyShiftEnterAsKitty(event) ?? event;
      if (isAltMove(normalized) && isAsked()) return undefined;

      if (/^\x1b\[(?:(?:67|99);6(?::1)?u|27;6;(?:67|99)~)$/u.test(normalized)) {
        options.onCopy?.();
        return undefined;
      }

      if (isCtrlCEvent(normalized)) {
        if (options.onCopy?.() === true) return undefined;
        if (lastCtrlCAt !== undefined && at - lastCtrlCAt < options.exitWindowMs) {
          lastCtrlCAt = undefined;
          options.onExit();
          return undefined;
        }
        lastCtrlCAt = at;
        options.onArmed?.();
        return normalized;
      }

      if (SGR_MOUSE_EVENT.test(normalized) && options.onMouse?.(normalized) === true) {
        return undefined;
      }
      if (crashesInkKeyParser(normalized) || SGR_SEQUENCE.test(normalized)) {
        return undefined;
      }
      if (options.takesKey?.(normalized) === true) return undefined;
      options.onKey?.();
      const own = SHIFT_ARROW.exec(normalized)?.[1];
      if (own !== undefined && options.onOwnMessage?.(own === "A" ? "up" : "down") === true) return undefined;
      if (options.find?.takes(normalized, false) === true) return undefined;
      // Rule 6 (see splitCoalescedEscape below): ESC + a key that is no live Alt chord is Esc, then the key.
      const coalesced = splitCoalescedEscape(normalized);
      if (coalesced !== undefined && options.metaChordIsLive?.(coalesced) === false) {
        return options.onEsc?.() === true ? coalesced : { kind: "split-escape", char: coalesced };
      }
      // A key that is held down goes on with what its press did.
      const isHeldOn = escTakenAt !== undefined && normalized.endsWith(":2u");
      if (isEscKey(normalized) && (isHeldOn || options.onEsc?.() === true)) {
        escTakenAt = at;
        return undefined;
      }
      // An Enter right behind such an Esc is Alt+Enter in two reads: a new line, never a message that goes out.
      const isAltEnter = normalized === "\r" && escTakenAt !== undefined && at - escTakenAt < COMPOSER_ALT_ENTER_MS;
      escTakenAt = undefined;
      if (isAltEnter) return `${ESC}\r`;
      return metaPunctuationAsKitty(normalized) ?? normalized;
    },
    disarm() {
      lastCtrlCAt = undefined;
    },
  };
}

/** The slice of Node's EventEmitter the hook needs (Ink's internal stdin emitter). */
export interface GuardableEmitter {
  emit(event: string | symbol, ...args: unknown[]): boolean;
  rawListeners(event: string | symbol): Function[];
}

/**
 * Put `guard` in front of every `input` listener on Ink's stdin emitter, and contain a listener that
 * throws (`onListenerError`) so one bad handler costs one key instead of the process. Returns the
 * uninstaller, which restores the original `emit` and drops a held split (rule 6).
 *
 * A split Esc (rule 6) reaches the listeners at once. Its character is held for
 * {@link ESC_SPLIT_CHAR_DELAY_MS}, and every later raw event waits behind it in order, then runs
 * through `filter` when the hold ends (filter state such as paste and Ctrl-C timing is clock-based).
 */
export function installTerminalInputGuard(
  emitter: GuardableEmitter,
  guard: TerminalInputGuard,
  onListenerError: (error: unknown) => void,
  onEnterDropped?: () => void,
  onSlowPaste?: (isSlow: boolean) => void,
  chatForWheel?: ChatForWheel,
  onHanded?: () => void,
): () => void {
  const originalEmit = emitter.emit;
  let held: { readonly timer: ReturnType<typeof setTimeout>; readonly queue: string[] } | undefined;
  const currentHold = (): typeof held => held; // read after a call that may have started a new hold
  const broadcast = (event: string): boolean => {
    const listeners = emitter.rawListeners("input");
    for (const listener of listeners) {
      try {
        listener.call(emitter, event);
      } catch (error) {
        onListenerError(error);
      }
    }
    onHanded?.();
    return listeners.length > 0;
  };
  const seen = (event: string): void => keyRuns(emitter as unknown as Parameters<typeof keyRuns>[0]).see(event);
  unused = undefined;
  /** Hands a key to the handlers. `isAgain`: see {@link wasPressedAgain}. */
  const pass = (event: string, isAgain = false): boolean => {
    const key = pressedKey(event) ?? "";
    latest = { key, since: sincePressed(emitter, key) };
    if (isAgain) unused = undefined;
    isPressedAgain = isAgain;
    notePerson(event);
    const sent = broadcast(event);
    isPressedAgain = false;
    return sent;
  };
  /** A press that may be a key held down: it waits until it is known whether it comes again at once. Any other key takes it back. */
  let waiting: { readonly key: string; readonly event: string; readonly send: (isAlone: boolean) => void; readonly timer: ReturnType<typeof setTimeout> } | undefined;
  const dropWaitingKey = (): void => {
    if (waiting === undefined) return;
    const { key, event, timer } = waiting;
    clearTimeout(timer);
    waiting = undefined;
    seen(event);
    missed = { key: key === "enter" ? "Enter" : sameOnAnyPad(key), at: Date.now() };
  };
  dropWaiting = dropWaitingKey;
  const waitAlone = (event: string, ms: number, send: (isAlone: boolean) => void): void => {
    const one = {
      key: pressedKey(event) ?? "",
      event,
      send,
      // On a busy machine the time can be over while the next key is still unread, so read once more first.
      timer: setTimeout(() => setImmediate(() => {
        if (waiting !== one) return;
        waiting = undefined;
        send(true);
      }), ms),
    };
    waiting = one;
  };
  const deliver = (read: string, isKey = false): boolean => {
    let sent = false;
    // What the terminal answers is no key; in a paste nothing is one.
    for (const part of isKey || guard.paste.isOpen() ? [read] : withoutAnswers(read, (key) => void deliver(key, true)))
      for (const key of guard.separate(part)) sent = deliverKey(key) || sent;
    return sent;
  };
  /** Another key came: the one that waits does not wait any longer. */
  const takeWaiting = (): typeof waiting => {
    const first = waiting;
    if (first === undefined) return undefined;
    waiting = undefined;
    clearTimeout(first.timer);
    if (unused?.key === first.key) unused.mayBeHeld = true; // it did not stay alone, so it does not count
    return first;
  };
  let pasteTimer: ReturnType<typeof setTimeout> | undefined;
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  let isSaidSlow = false;
  const saySlow = (isSlow: boolean): void => {
    if (isSaidSlow === isSlow) return;
    isSaidSlow = isSlow;
    onSlowPaste?.(isSlow);
  };
  /** The end mark of a paste can be lost: then what is there is given after a while. */
  const watchPaste = (): void => {
    clearTimeout(pasteTimer);
    pasteTimer = undefined;
    const ms = guard.paste.waitMs();
    if (ms === undefined) {
      clearTimeout(slowTimer);
      slowTimer = undefined;
      saySlow(false);
      return;
    }
    slowTimer ??= setTimeout(() => saySlow(guard.paste.isOpen()), SLOW_PASTE_MS);
    const timer = setTimeout(() => {
      // What the terminal has sent in the meantime is read first.
      setImmediate(() => {
        if (pasteTimer !== timer) return;
        if ((guard.paste.waitMs() ?? 0) > 0) return watchPaste();
        const given = guard.paste.giveUp();
        watchPaste();
        if (given !== undefined) givePaste(given);
      });
    }, ms);
    pasteTimer = timer;
  };
  /** The marks and the whole text, one right behind the other. No rule about a key that is held or pressed again is for them. */
  const givePaste = ({ text, then }: GivenPaste): boolean => {
    takeWaiting()?.send(false);
    if (guard.isForFind(text)) return then === undefined || deliver(then);
    const before = answerRepeats(PASTE_START_EVENT, 0);
    if (typeof before === "string" && before !== "wait") pass(before);
    let sent = pass(PASTE_START_EVENT);
    // A control character alone would be a key for Ink, and it is no text.
    if (text.length > 0 && !CONTROL_ALONE.test(text)) {
      isPasted = true;
      try {
        // Ink takes CR alone for the key Enter, and LF for text.
        sent = pass(/^[\r\n]+$/u.test(text) ? text.replace(/\r\n?/gu, "\n") : text) || sent;
      } finally {
        isPasted = false;
        pastedAt(emitter);
      }
    }
    sent = pass(PASTE_END_EVENT) || sent;
    return then === undefined ? sent : deliver(then) || sent;
  };
  const deliverKey = (raw: string): boolean => {
    const filtered = guard.filter(raw);
    if (guard.paste.isOpen() || pasteTimer !== undefined || slowTimer !== undefined) watchPaste();
    if (filtered === undefined) {
      return false;
    }
    if (typeof filtered !== "string" && filtered.kind === "paste") return givePaste(filtered);
    const key = typeof filtered === "string" ? (pressedKey(filtered) ?? "") : ESC;
    // A report of the terminal, such as a click, says nothing about the key that waits.
    const first = key === "" ? undefined : takeWaiting();
    if (typeof filtered === "string") {
      const cameAgain = first?.key === key;
      const before = answerRepeats(filtered, cameAgain ? 0 : sincePressed(emitter, key));
      if (before !== true) first?.send(false);
      if (before === true) {
        seen(filtered);
        if (isEnterPress(filtered)) onEnterDropped?.();
        return false;
      }
      if (before === "wait") {
        waitAlone(filtered, REPEAT_MS, () => {
          answer = undefined;
          pass(filtered);
        });
        return true;
      }
      if (before !== undefined) pass(before);
      const again = pressedAgain(filtered, sincePressed(emitter, key));
      if (again === "wait") {
        waitAlone(filtered, REPEAT_MS, (isAlone) => pass(filtered, isAlone));
        return true;
      }
      return pass(filtered, again);
    }
    first?.send(false);
    notePerson(ESC);
    const sent = broadcast(ESC);
    hold(filtered.char, []);
    return sent;
  };
  /** `char`: what is left of a split Esc. Everything that comes now waits in `queue`, in its order. */
  const hold = (char: string | undefined, queue: string[]): void => {
    held = { queue, timer: setTimeout(() => release(char, queue), ESC_SPLIT_CHAR_DELAY_MS) };
  };
  const release = (char: string | undefined, queue: string[]): void => {
    held = undefined;
    if (char !== undefined) asHeldSplitKey(() => broadcast(char)); // a consent surface reads it as the Alt+key it arrived as
    // A report of the mouse that was cut there, or a mark of a paste.
    if (char === undefined && queue[0] === CUT_MARK && /^<\d/u.test(queue[1] ?? "")) queue.splice(0, 2, `${CUT_MARK}${queue[1]!}`);
    if (char === undefined && queue[0] === CUT_MARK && /^20[01]~/u.test(queue[1] ?? "")) queue.splice(0, 2, `${CUT_MARK}${queue[1]!}`);
    while (queue.length > 0) {
      takeIn(queue.shift()!);
      if (behindEsc !== undefined) {
        behindEsc.reads.push(...queue.splice(0));
        return;
      }
      const next = currentHold();
      if (next !== undefined) {
        // A queued event split again: what is left waits behind ITS character, still in order.
        next.queue.push(...queue.splice(0));
        return;
      }
    }
  };
  const wheel = chatForWheel === undefined ? undefined : new WheelByKeys(chatForWheel, (key) => void deliver(key));
  const pieces = new ReportPieces();
  /** As {@link deliver}, with the reports of the mouse in one piece. */
  const deliverWhole = (read: string): boolean => {
    if (guard.paste.isOpen()) return deliver(read);
    let sent = true;
    for (const one of pieces.take(read)) sent = wheel?.takes(one) === true || deliver(one);
    return sent;
  };
  /**
   * What came behind an Esc at a question (behind-esc.ts), until all that was typed by then has been read: a timer that comes in time says
   * so. `isOpen`: `ESC [` or its like, of which nobody knows yet whether the Esc was a key.
   */
  let behindEsc: { readonly timer: ReturnType<typeof setTimeout>; readonly reads: string[]; readonly isOpen: boolean; readonly isFromList: boolean; readonly wait: () => void } | undefined;
  /** An answer of the terminal is on its way, and its end `ESC \\` is no Esc. */
  let isAnswerOpen = false;
  const rowBehindEsc = (): typeof behindEsc => behindEsc; // read after a call that may have begun a new one
  const waitBehindEsc = (reads: string[], isOpen: boolean, isFromList: boolean, again = MOST_WAITS, since = performance.now()): void => {
    const due = performance.now() + ESC_SPLIT_CHAR_DELAY_MS;
    const timer = setTimeout(() => {
      if (again > 0 && performance.now() > due + LATE_MS) waitBehindEsc(reads, isOpen, isFromList, again - 1, since);
      else endBehindEsc(reads, isOpen, isFromList);
    }, ESC_SPLIT_CHAR_DELAY_MS);
    // Pieces of one row of keys come close behind each other: the wait begins anew with each, for a while.
    const wait = (): void => {
      if (performance.now() - since > LONGEST_ROW_MS) return;
      clearTimeout(timer);
      waitBehindEsc(reads, isOpen, isFromList, again, since);
    };
    behindEsc = { timer, reads, isOpen, isFromList, wait };
  };
  const endBehindEsc = (reads: readonly string[], isOpen: boolean, isFromList: boolean): void => {
    behindEsc = undefined;
    const text = reads.join("");
    const parts = partsOf(reads).map(asKey).filter((part) => part !== "");
    if (isOpen && ((reads.length === 1 && text !== `${ESC}O`) || isBegun(text) || isWhole(parts[0] ?? ""))) {
      // It was no Esc: the reads go on as they came, a sequence that was cut in one piece.
      const whole = reads.length === 1 || isBegun(text) ? [text] : parts;
      for (const [at, part] of whole.entries()) {
        if (at === 0 && !isEscKey(part)) for (const piece of asInkGives(part)) deliverWhole(piece);
        else takeIn(part);
        if (rowBehindEsc() !== undefined) return void rowBehindEsc()!.reads.push(...whole.slice(at + 1));
      }
      return;
    }
    if (isOpen) {
      const isList = !questionIsOnScreen();
      deliver(ESC);
      return waitBehindEsc([text.slice(1)], false, isList);
    }
    let isText = false;
    let typed = "";
    for (const [at, part] of parts.entries()) {
      const rest = goesOn(part, { isAsked: guard.isAsked(), isQuestion: questionIsOnScreen(), isText, typed, isFromList });
      if (rest === "") {
        seen(part); // held down, it is still the same press
        continue;
      }
      const given = asInkGives(rest);
      if (given.length > 1) {
        for (const piece of given) deliver(piece);
        continue;
      }
      if (isTextForBox(rest)) {
        isText = true;
        typed += rest;
      }
      takeIn(rest);
      if (rowBehindEsc() !== undefined) return void rowBehindEsc()!.reads.push(...parts.slice(at + 1));
    }
  };
  /** A record of Windows as the key it stands for; nothing when that key was let go. */
  const asKey = (part: string): string => (part.startsWith(ESC) && regExpTest(WIN32_INPUT_RECORD, part) ? (decodeWin32InputRecord(part) ?? "") : part);
  /** An Esc at a question is that key, whatever was read together with it. */
  const takeIn = (read: string): boolean => {
    const isEnd = isAnswerOpen && read === `${ESC}\\`;
    if (read.startsWith(ESC) || read.includes("\u0007")) isAnswerOpen = false;
    if (isEnd) return deliverWhole(read);
    if (guard.paste.isOpen() || !read.startsWith(ESC) || !guard.isAsked()) return deliverWhole(read);
    if (regExpTest(BEGINS_SEQUENCE, read) || isBegun(read)) {
      waitBehindEsc([read], true, false);
      return true;
    }
    const isEsc = isEscKey(asKey(read));
    // It closes the menu and the text stays: a key in a later read is for that text. Only one of the same read came too early for it.
    if (isEsc && guard.isBoxMenu()) return deliverWhole(read);
    if (!isEsc && !read.startsWith(ESC + ESC) && !(read.length === 2 || regExpTest(/^\u001b.$/u, read))) return deliverWhole(read);
    const isList = !questionIsOnScreen();
    // With the other signs of the key in it, Ink knows none of these codes.
    const sent = deliver(isEsc && !read.startsWith(`${ESC}[27:`) ? read : ESC);
    waitBehindEsc(isEsc ? [] : [read.slice(1)], false, isList);
    return sent;
  };
  const guardedEmit = function (this: GuardableEmitter, event: string | symbol, ...args: unknown[]): boolean {
    if (event !== "input") {
      return originalEmit.call(this, event, ...args);
    }
    const raw = typeof args[0] === "string" ? args[0] : String(args[0] ?? "");
    if (behindEsc !== undefined) {
      // A wheel that still runs is no key somebody typed: letters do not wait for its end, and at a question it does nothing.
      if (!behindEsc.isOpen && regExpTest(SGR_MOUSE_EVENT, raw)) return guard.isAsked() || deliverWhole(raw);
      const { reads, isOpen, timer, wait } = behindEsc;
      reads.push(raw);
      if (isOpen && isAnswerBegun(reads.join(""))) {
        // The terminal answers: that is no key, and the start may be waiting for it.
        clearTimeout(timer);
        behindEsc = undefined;
        for (const read of reads) deliverWhole(read);
        isAnswerOpen = !isAnswerWhole(reads.join(""));
        return true;
      }
      wait();
      return true;
    }
    if (held !== undefined) {
      held.queue.push(raw);
      return true;
    }
    if (raw === CUT_MARK && !guard.paste.isOpen() && !guard.isAsked()) {
      hold(undefined, [raw]);
      return true;
    }
    return takeIn(raw);
  };
  emitter.emit = guardedEmit;
  const before = rows.get(emitter);
  rows.delete(emitter);
  if (before !== undefined && performance.now() - before.at < SCREEN_CHANGE_MS) waitBehindEsc(before.reads, before.isOpen, before.isFromList);
  watchPaste(); // one that began on the screen before
  return () => {
    wheel?.forget();
    clearTimeout(pasteTimer);
    clearTimeout(slowTimer);
    pasteTimer = slowTimer = undefined;
    saySlow(false);
    clearTimeout(waiting?.timer);
    waiting = undefined;
    if (dropWaiting === dropWaitingKey) dropWaiting = undefined;
    if (behindEsc !== undefined) {
      const { timer, reads, isOpen, isFromList } = behindEsc;
      clearTimeout(timer);
      behindEsc = undefined;
      rows.set(emitter, { reads, isOpen, isFromList, at: performance.now() });
    }
    if (held !== undefined) {
      clearTimeout(held.timer);
      held = undefined;
    }
    if (emitter.emit === guardedEmit) {
      emitter.emit = originalEmit;
    }
  };
}

// ── Kitty / xterm modifyOtherKeys helpers (below line 260 to keep earlier doc citation anchors) ──
const KITTY_LOCK_MODIFIER_MASK = 64 | 128; // CapsLock | NumLock
/** Enter, Tab and Backspace before or after a text: they would send it, or act on it. */
const CONTROL_KEYS_AROUND_TEXT = /^[\u0000-\u001f\u007f]+|[\u0000-\u001f\u007f]+$/g;
const KITTY_RELEASE_EVENT = /^\u001b\[\d+(?::\d*)*;\d+:3(?:;[\d:]*)?[A-Za-z~u]$/;
const MODIFY_OTHER_KEYS_EVENT = /^\u001b\[27;(\d+);(\d+)~$/;
/** `CSI key ; modifiers u`, with the text field that some terminals add. */
const KITTY_KEYPAD_EVENT = /^\u001b\[(\d+)(?:;(\d*)((?::\d+)?)(?:;[\d:]*)?)?u$/;
/** The number pad in a terminal's application mode: `ESC O` and one letter. */
const APPLICATION_KEYPAD_EVENT = /^\u001bO([j-yMX])$/;
/** Shift+Up and Shift+Down, also while they are held down. */
const SHIFT_ARROW = /^\u001b\[1;2(?::[12])?([AB])$/;
/** The terminal says that its window got or lost the focus. An earlier program may have left this report switched on. */
const FOCUS_REPORT = /^\u001b\[[IO]$/;

function isKittyCtrlCEvent(event: string): boolean {
  const match = CTRL_C_KITTY.exec(event);
  if (match === null) {
    return false;
  }
  const modifier = Number(match[1]);
  const eventType = match[2] !== undefined ? Number(match[2]) : 1;
  if (!Number.isInteger(modifier) || modifier < 1 || eventType === 3) {
    return false;
  }
  return ((modifier - 1) & ~KITTY_LOCK_MODIFIER_MASK) === 4;
}

/**
 * True when `event` is a Kitty keyboard protocol key-release report (`:3` event type). Ink 6.8's
 * `useInput` does not filter release events, so without dropping them here a terminal with event-type
 * reporting enabled would double-insert newlines on Shift+Enter release or exit on a single Ctrl-C.
 */
export function isKittyKeyReleaseEvent(event: string): boolean {
  return KITTY_RELEASE_EVENT.test(event);
}

/**
 * Rewrite an xterm `modifyOtherKeys` report (`ESC[27;<mod>;<codepoint>~`) into the equivalent Kitty
 * CSI-u sequence (`ESC[<codepoint>;<mod>u`), which Ink 6.8 parses natively into `return`, `shift`,
 * `ctrl`, `meta`, `tab`, `delete`, and printable `input`. Prevents modified keys like Shift+Space
 * (`ESC[27;2;32~`) or Shift+Backspace (`ESC[27;2;127~`) from leaking into the composer as literal text
 * when `modifyOtherKeys` is enabled. Pure.
 */
export function modifyOtherKeysAsKitty(event: string): string | undefined {
  const match = regExpExec(MODIFY_OTHER_KEYS_EVENT, event);
  if (match === null) {
    return undefined;
  }
  const modifier = Number(match[1]);
  const codepoint = Number(match[2]);
  if (
    !Number.isInteger(modifier) || modifier < 1
    || !Number.isInteger(codepoint) || codepoint < 0 || codepoint > 0x10_ffff
    || (codepoint >= 0xd8_00 && codepoint <= 0xdf_ff)
  ) {
    return undefined;
  }
  return `${ESC}[${codepoint};${modifier}u`;
}

/** The kitty protocol numbers the number pad from 57399: ten digits, then these signs, then Enter at 57414. */
const KEYPAD_SIGNS = "0123456789./*-+\r=,";
const KEYPAD_FIRST = 57399;
/** What comes after them: the keys that a number pad has while NumLock is off. */
const KEYPAD_MOVES: Readonly<Record<number, string>> = {
  57417: "D", 57418: "C", 57419: "A", 57420: "B", 57421: "5~", 57422: "6~", 57423: "H", 57424: "F", 57425: "2~", 57426: "3~"
};
/** The letters of the application mode: `j` to `y` are the signs from `*`, `M` is Enter and `X` is `=`. */
const APPLICATION_KEYPAD: Readonly<Record<string, string>> = { M: "\r", X: "=", j: "*", k: "+", l: ",", m: "-", n: ".", o: "/" };

/**
 * A key of the number pad as the key it stands for. Ink knows these codes but gives them no text, so a digit of the
 * number pad did nothing at all in iTerm2 and Alacritty. Modifiers and the event type stay.
 */
export function normalizeKeypad(event: string): string | undefined {
  const application = regExpExec(APPLICATION_KEYPAD_EVENT, event)?.[1];
  if (application !== undefined) {
    return Object.hasOwn(APPLICATION_KEYPAD, application) ? APPLICATION_KEYPAD[application] : String(application.charCodeAt(0) - 0x70);
  }
  const match = regExpExec(KITTY_KEYPAD_EVENT, event);
  if (match === null) {
    return undefined;
  }
  const code = Number(match[1]);
  const modifiers = `;${match[2] || "1"}${match[3] ?? ""}`;
  const sign = code >= KEYPAD_FIRST ? KEYPAD_SIGNS[code - KEYPAD_FIRST] : undefined;
  if (sign !== undefined) {
    return `${ESC}[${sign.charCodeAt(0)}${match[2] === undefined ? "" : modifiers}u`;
  }
  const move = Object.hasOwn(KEYPAD_MOVES, code) ? KEYPAD_MOVES[code]! : undefined;
  if (move === undefined) {
    return match[2] === "" ? `${ESC}[${code}${modifiers}u` : undefined;
  }
  const plain = match[2] === undefined || (Number(match[2]) - 1 & ~KITTY_LOCK_MODIFIER_MASK) <= 0;
  if (move.endsWith("~")) return `${ESC}[${move.slice(0, -1)}${plain ? "" : modifiers}~`;
  return plain ? `${ESC}[${move}` : `${ESC}[1${modifiers}${move}`;
}

const LEGACY_ENTER_EVENT = /^\u001b\[13;(\d+)(?::\d+)?~$/;

/**
 * Rewrite the legacy Shift/Alt+Enter report `ESC[13;<mod>~` into the kitty report `ESC[13;<mod>u`. Ink
 * names `ESC[13~` F3 and blanks the input, so the newline key was dropped. Only the modifiers the
 * composer reads as a newline are rewritten; plain F3 and other chords are left alone. Pure.
 */
export function legacyShiftEnterAsKitty(event: string): string | undefined {
  const match = regExpExec(LEGACY_ENTER_EVENT, event);
  if (match === null || !isComposerNewlineSequence(event)) {
    return undefined;
  }
  return `${ESC}[13;${match[1]}u`;
}

// ── Rule 6: an Esc that arrived in the same read as the next key ─────────────────────────────────
//
// A terminal using the legacy key encoding sends Alt+f as ESC then `f`, and a lone Esc as ESC alone.
// When the event loop stalls (launch, the first turn) or a link batches keys, Esc and the next key land
// in ONE stdin read, and Ink 6.8's parser joins them into one Alt+key event. Most Alt chords are not
// bound, so the Composer, vim NORMAL and every overlay ignore the event: the letter AND the Esc (stop
// the turn, close the card, clear the draft) both vanished. A merged read carries no timing, so the
// binding decides, as in vim and Neovim: when the chord would act (`metaChordIsLive`), it stays Alt+key;
// otherwise the guard delivers Esc now and the key after ESC_SPLIT_CHAR_DELAY_MS. The App defers every
// Esc action by COMPOSER_ALT_ENTER_MS, so the key lands after those timers, exactly like Esc, a pause,
// then the key. The kitty keyboard protocol never merges (Esc is `ESC[27u`), so it is unaffected.

/** What `filter` returns for a merged ESC + key that is no live chord: deliver Esc, then `char`. */
export interface SplitEscape {
  readonly kind: "split-escape";
  readonly char: string;
}

export interface TerminalInputGuardOptions {
  /**
   * Does typed text go to a draft right now? Asked for text read together with a Ctrl-C. Anywhere else a letter is a
   * command or an answer, so there only the Ctrl-C is delivered. Omitted: no.
   */
  readonly takesText?: () => boolean;
  /**
   * Rule 6: would Alt+`ch` act right now? Asked only for a legacy ESC + printable ASCII event. False
   * splits it into Esc then `ch`. Omitted: every chord is live (the event passes as before).
   */
  readonly metaChordIsLive?: (ch: string) => boolean;
  /** Whether what {@link isAsked} tells of is only the menu above the message box, which keeps the keys and its text. */
  readonly isBoxMenu?: () => boolean;
}

export interface TerminalInputGuard {
  /** Only the menu above the message box is open: no question, no search and no list in the place of the box. */
  isBoxMenu(): boolean;
}

/**
 * Consent safety. The held key was typed as part of ESC + key, and the Esc delivered ahead of it can
 * leave an ARMED approval card under it: the Esc was spent handing a card the keys (its arrival
 * barrier), closing the card's full view, or abandoning a submit the controller never acknowledged.
 * A `1` landing there would grant the command. So while the held key is broadcast, consent surfaces
 * (the approval card, the trust prompt) read it through {@link asConsentKey}: still Alt+key, which
 * never decides. Listeners run synchronously inside the
 * broadcast, so the flag never reaches any other key.
 */
let deliveringHeldSplitKey = false;

function asHeldSplitKey(send: () => void): void {
  const outer = deliveringHeldSplitKey;
  deliveringHeldSplitKey = true;
  try {
    send();
  } finally {
    deliveringHeldSplitKey = outer;
  }
}

/** What the handlers get now is the text of a paste. Ink says of a line end or a tab alone that it is that key. */
let isPasted = false;
const CONTROL_ALONE = /^[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]$/u;
const NO_KEY = {
  ctrl: false, shift: false, meta: false, return: false, escape: false, tab: false, backspace: false, delete: false,
  upArrow: false, downArrow: false, leftArrow: false, rightArrow: false, pageUp: false, pageDown: false, home: false, end: false,
} as const;

/** Whether the handlers get the text of a paste now: it answers no question. */
export const isPasteText = (): boolean => isPasted;

/** The key as a consent surface must judge it: the held key of a split Esc keeps its Alt (meta) flag. */
export function asConsentKey<K extends { readonly meta?: boolean }>(key: K): K {
  return deliveringHeldSplitKey ? { ...key, meta: true } : key;
}

/**
 * {@link asConsentKey} for a prompt that Enter answers, where Alt+Enter is an Esc: Esc and Enter read together are the
 * same bytes. Several Enters in one read, or one that
 * arrives as a line feed ({@link isEnterRun}), are a held Enter and not text. What is pasted is text, also a line end alone.
 */
export function asAnswerKey<K extends { readonly meta?: boolean; readonly return?: boolean; readonly escape?: boolean }>(key: K, input: string): K {
  if (isPasted) return { ...key, ...NO_KEY };
  if (!deliveringHeldSplitKey && key.return === true && key.meta === true) {
    return { ...key, return: false, meta: false, escape: true };
  }
  return asConsentKey(isEnterRun(input) ? { ...key, return: true } : key);
}

/** How long a split character waits behind its Esc: past the App's Esc deferral, tied to it. */
export const ESC_SPLIT_CHAR_DELAY_MS = COMPOSER_ALT_ENTER_MS + 5;

/** ESC + one printable ASCII character (space included): the legacy Alt+key form. */
const COALESCED_ESCAPE_EVENT = /^\u001b([ -~])$/;
/**
 * Never split: after ESC these open CSI (`[`) or SS3 (`O`), or start/end a control string (OSC `]`,
 * ST `\`, DCS `P`, SOS `X`, PM `^`, APC `_`), so a split could turn a late terminal reply into an Esc.
 */
const NEVER_SPLIT: ReadonlySet<string> = new Set(["[", "O", "]", "\\", "P", "X", "^", "_"]);

/**
 * The key of a legacy ESC + key event that may be split into Esc then the key, or `undefined` for
 * everything else (CSI/SS3/kitty reports, ESC+CR, ESC+DEL, ESC+ESC, non-ASCII, the never-split set). Pure.
 */
export function splitCoalescedEscape(event: string): string | undefined {
  const match = COALESCED_ESCAPE_EVENT.exec(event);
  if (match === null || NEVER_SPLIT.has(match[1]!)) {
    return undefined;
  }
  return match[1];
}

// Imported last (imports are hoisted) so the lines above keep the numbers the docs cite.
import { regExpExec, regExpTest } from "../../own-fields.js";
import { questionKey } from "../answer-words.js";
import type { FindDoor } from "./find-door.js";
import { HELD_ENTER_MS, isEnterPress, isOneKey, isOnePress, keyRuns, pastedAt, REPEAT_MS, SECOND_TAP_MS, sincePressed } from "./held-key.js";
import { createReadingClock } from "./reading-clock.js";
import { heardPlace } from "./sign-widths.js";
import { msSince, TYPING_PAUSE_MS } from "./typing-pause.js";

let lastInputAt = 0;
let quietBefore = Number.POSITIVE_INFINITY;

/** The key that the handlers got last. `since`: reading time since it was pressed before that, see {@link KeyRuns.sincePressed}. */
let latest: { readonly key: string; readonly since: number } | undefined;
let isPressedAgain = false;

/**
 * A key that a form, a list or a menu did not use because it came too early, or because it is held down; the screen says
 * so. `at`: when it came last. `mayBeHeld`: it came again sooner than somebody presses who has read that.
 */
let unused: { readonly key: string; at: number; mayBeHeld: boolean } | undefined;
/** After this long every question takes the key by itself. */
const UNUSED_COUNTS_MS = 5_000;

/** The key that the handlers get now was not used, and the screen says so: the next press of it counts. */
export function nextPressCounts(): void {
  if (latest === undefined) return;
  if (unused?.key === latest.key) unused.at = Date.now();
  else unused = { key: latest.key, at: Date.now(), mayBeHeld: latest.since < FIRST_REPEAT_MS };
}

/** Whether the key that the handlers get now may be one that is held down since it was not used. */
export const mayStillBeHeld = (): boolean => !isPressedAgain && unused?.key === latest?.key && unused?.mayBeHeld === true;

/** Whether the key that the handlers get now was pressed again after the screen said that it was not used. */
export const wasPressedAgain = (): boolean => isPressedAgain;

/**
 * Whether a key that comes again was let go in between. A key that is held down comes again too: the first time after up to
 * a second, then at least twice a second. So within that second it counts only when it does not come again at once
 * (`"wait"`: for {@link REPEAT_MS}), and one that may be held down has to be let go first. `since`: reading time since it
 * came before.
 */
function wasLetGo(one: { mayBeHeld: boolean }, event: string, since: number): boolean | "wait" {
  if (since >= FIRST_REPEAT_MS) return true;
  if (!isOnePress(event) || since < SECOND_TAP_MS) one.mayBeHeld = true;
  if (one.mayBeHeld) return isOnePress(event) && since >= REPEAT_MS;
  return "wait";
}

/** Whether this is another press of the key that was not used. */
function pressedAgain(event: string, since: number): boolean | "wait" {
  const key = pressedKey(event);
  if (unused === undefined || key === undefined) return false;
  if (key !== unused.key || msSince(unused.at) > UNUSED_COUNTS_MS) {
    unused = undefined;
    return false;
  }
  return wasLetGo(unused, event, since);
}

/** When text was last typed for something that is no question of Omega. An Enter ends it. */
let typedAt = Number.NEGATIVE_INFINITY;
let typedBefore = typedAt;

/** A key or a paste goes to the key handlers now; the terminal's own reports do not count. */
function notePerson(event: string): void {
  const now = Date.now();
  quietBefore = now - lastInputAt;
  lastInputAt = now;
  typedBefore = typedAt;
  if (isEnterRun(event.slice(-1))) typedAt = Number.NEGATIVE_INFINITY;
  else if (!event.startsWith(ESC)) typedAt = now;
}

/** The key that the handlers get now was for a question of Omega, not for a message. */
export function questionTookKey(): void {
  typedAt = typedBefore;
}

/** When text was last typed for something that is no question of Omega (`-Infinity`: that text was sent, or there is none). */
export const typedElsewhereAt = (): number => typedAt;

/** The questions of Omega that are on the screen now. */
let questions = 0;
/** When one came up or went away last, by a clock that nobody sets. */
let questionAt = Number.NEGATIVE_INFINITY;
export const lastQuestionAt = (): number => questionAt;

/** A question is on the screen until the function this returns is called. */
export function questionOnScreen(): () => void {
  questions += 1;
  questionAt = performance.now();
  unused = undefined;
  dropWaiting?.(); // it was pressed before the question: that one says that it was not used
  return () => {
    questions -= 1;
    questionAt = performance.now();
  };
}

export const questionIsOnScreen = (): boolean => questions > 0;

/** Takes away a press that still waits; a question that comes up then says so ({@link missedAnswerKey}). */
let dropWaiting: (() => void) | undefined;

/** The key that answered a question, and when it was pressed last. `mayBeHeld`: an Enter that answered can still be down. */
let answer: { readonly key: string; at: number; again: string | undefined; mayBeHeld: boolean } | undefined;
/** Time since that answer in which the app read keys: a second tap that waited while it was busy is still one. */
const sinceAnswer = createReadingClock(FIRST_REPEAT_MS, () => Date.now());

/** `key` (as {@link pressedKey} names it) answered a question. */
export function answeredWithKey(key: string): void {
  answer = { key: sameOnAnyPad(key), at: Date.now(), again: undefined, mayBeHeld: false };
  sinceAnswer.restart();
  answeredLast = answer.key;
  answeredLastAt = answer.at;
  missed = undefined;
}

let answeredLast: string | undefined;
/** When that key was pressed last, also behind the answer. */
let answeredLastAt = Number.NEGATIVE_INFINITY;
/** The key that answered the latest question, as a question names its keys, when it was pressed at most `withinMs` ago. */
export const lastAnsweringKey = (withinMs: number): string | undefined =>
  msSince(answeredLastAt) > withinMs ? undefined : answeredLast === "enter" ? "Enter" : answeredLast;

/** The latest press that was dropped behind an answer. */
let missed: { readonly key: string; readonly at: number } | undefined;

/** That press, for a question that comes up right after it. */
export function missedAnswerKey(): string | undefined {
  const key = missed !== undefined && msSince(missed.at) < FIRST_REPEAT_MS ? missed.key : undefined;
  missed = undefined;
  return key;
}

/** The 1 of the number pad, of the upper row and of another script are one key here. */
function sameOnAnyPad(key: string): string {
  const code = regExpExec(/^\u001b\[(\d+)u$/, key)?.[1];
  return questionKey(code === undefined ? key : String.fromCodePoint(Number(code)));
}

/**
 * Presses of the key that answered a question, held down or pressed again, are not text for the message line that comes
 * back. Returns true for such a press. When other text follows it at once it did begin a text: it is returned then, to be
 * delivered first.
 *
 * An Enter behind an answer sends what waits in the message line, but not when it is the second tap of the answer
 * ({@link SECOND_TAP_MS}, from the answer: a press never starts that time again) or an Enter that is held down. Only when an
 * Enter gave the answer can the next one be the same press, see {@link wasLetGo}. `since`: reading time since the same key
 * was pressed before.
 */
function answerRepeats(event: string, since: number): string | true | "wait" | undefined {
  if (answer === undefined || questions > 0) return undefined;
  const now = Date.now();
  if (isEnterPress(event)) {
    const isNew = answer.key === "enter" ? wasLetGo(answer, event, Math.min(since, sinceAnswer.elapsed())) : since >= (isOnePress(event) ? HELD_ENTER_MS : FIRST_REPEAT_MS);
    if (sinceAnswer.elapsed() < SECOND_TAP_MS || isNew === false) {
      answer.again = undefined;
      if (answer.key === "enter") answeredLastAt = now;
      missed = { key: "Enter", at: now };
      return true;
    }
    if (isNew === "wait") return "wait";
    answer = undefined;
    return undefined;
  }
  const key = sameOnAnyPad(pressedKey(event) ?? "");
  if (key !== ESC && key === answer.key && isOneKey(event) && msSince(answer.at, now) < FIRST_REPEAT_MS) {
    answer.at = answeredLastAt = now;
    missed = { key, at: now };
    answer.again = event;
    return true;
  }
  const { again, at } = answer;
  answer = undefined;
  return again !== undefined && msSince(at, now) < TYPING_PAUSE_MS && !event.startsWith(ESC) && !isEnterRun(event) ? again : undefined;
}

/** When the last key or paste came, whoever got it: the message box, a form or a card. */
export const terminalInputAt = (): number => lastInputAt;

/** How long nothing had come before the key that the handlers get now (ms). */
export const terminalQuietBefore = (): number => quietBefore;

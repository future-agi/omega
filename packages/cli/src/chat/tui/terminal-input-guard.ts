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
 *  2. A PASTE CARRIES TERMINAL OUTPUT. Inside a bracketed paste every escape sequence is clipboard
 *     content, never a key. Ink still splits them out as key events and strips their ESC, so the
 *     composer received `[31m` as literal draft text. The guard drops escape sequences between the
 *     paste markers (the markers themselves pass, because the composer's paste decoder needs them).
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
 * The decision logic is a pure state machine ({@link createTerminalInputGuard}) so every rule is
 * tested without Ink; {@link installTerminalInputGuard} is the thin emitter hook.
 */

import { createTerminalReplyFilter } from "./terminal-input.js";

const ESC = "\u001b";

/** Bracketed-paste markers as Ink emits them: each is its own event, ESC still attached. */
const PASTE_START_EVENT = `${ESC}[200~`;
const PASTE_END_EVENT = `${ESC}[201~`;

/**
 * A paste whose end marker never arrives must not swallow escape sequences (arrows, Esc) forever. A
 * terminal delivers a paste as one burst, so a gap this long means the paste is over.
 */
export const PASTE_STALE_MS = 1_000;

/** Ctrl-C as a legacy control byte, and as a kitty-keyboard CSI-u report (`c` = 99, ctrl = 5). */
const CTRL_C_LEGACY = "\u0003";
const CTRL_C_KITTY = /^\u001b\[99;5(?::\d+)?u$/;

/** An SGR colour/attribute sequence. The SGR MOUSE report (`ESC[<…m`) is a real input and is kept. */
const SGR_SEQUENCE = /^\u001b\[[0-9;:]*m$/;
/** An SGR mouse report (press `M` / release `m`). */
const SGR_MOUSE_EVENT = /^\u001b\[<\d+;\d+;\d+[Mm]$/;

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

/** Is this key event Ctrl-C (legacy byte or kitty report)? Pure. */
export function isCtrlCEvent(event: string): boolean {
  return event === CTRL_C_LEGACY || CTRL_C_KITTY.test(event);
}

export interface TerminalInputGuardOptions {
  /** A second Ctrl-C within this window of the first exits. */
  readonly exitWindowMs: number;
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
  /** Injectable clock; defaults to `Date.now`, read at each event (so a mocked clock is honoured). */
  readonly now?: () => number;
}

export interface TerminalInputGuard {
  /** The event to broadcast (possibly unchanged), or `undefined` to drop it. */
  filter(event: string): string | undefined;
  /**
   * Forget the armed Ctrl-C. A handler calls this when the press it just saw did something ELSE —
   * idle Ctrl-C with a draft clears the draft — so the next press is a first press again and cannot
   * exit with work the person was never warned about.
   */
  disarm(): void;
}

export function createTerminalInputGuard(options: TerminalInputGuardOptions): TerminalInputGuard {
  const now = options.now ?? (() => Date.now());
  const replies = createTerminalReplyFilter({ now });
  let pasting = false;
  let lastEventAt = 0;
  let lastCtrlCAt: number | undefined;

  return {
    filter(raw) {
      // Rule 5, outside a paste only: what is pasted is the user's text, whatever it looks like.
      const event = pasting ? raw : replies.filter(raw);
      if (event === undefined) {
        return undefined; // a terminal's late answer to the background query
      }
      const at = now();
      if (pasting && at - lastEventAt > PASTE_STALE_MS) {
        pasting = false; // the end marker was lost; stop treating keys as clipboard content
      }
      lastEventAt = at;

      if (event === PASTE_START_EVENT) {
        pasting = true;
        return event;
      }
      if (event === PASTE_END_EVENT) {
        pasting = false;
        return event;
      }
      if (pasting) {
        // Clipboard content: text passes, every escape sequence is dropped (it is colour or cursor
        // control from a copied terminal, never a key the user pressed).
        return event.startsWith(ESC) ? undefined : event;
      }

      if (isCtrlCEvent(event)) {
        if (lastCtrlCAt !== undefined && at - lastCtrlCAt < options.exitWindowMs) {
          lastCtrlCAt = undefined;
          options.onExit();
          return undefined;
        }
        lastCtrlCAt = at;
        options.onArmed?.();
        return event;
      }

      if (SGR_MOUSE_EVENT.test(event) && options.onMouse?.(event) === true) {
        return undefined;
      }
      if (crashesInkKeyParser(event) || SGR_SEQUENCE.test(event)) {
        return undefined;
      }
      return metaPunctuationAsKitty(event) ?? event;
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
 * uninstaller, which restores the original `emit`.
 */
export function installTerminalInputGuard(
  emitter: GuardableEmitter,
  guard: TerminalInputGuard,
  onListenerError: (error: unknown) => void,
): () => void {
  const originalEmit = emitter.emit;
  const guardedEmit = function (this: GuardableEmitter, event: string | symbol, ...args: unknown[]): boolean {
    if (event !== "input") {
      return originalEmit.call(this, event, ...args);
    }
    const filtered = guard.filter(typeof args[0] === "string" ? args[0] : String(args[0] ?? ""));
    if (filtered === undefined) {
      return false;
    }
    const listeners = emitter.rawListeners("input");
    for (const listener of listeners) {
      try {
        listener.call(this, filtered);
      } catch (error) {
        onListenerError(error);
      }
    }
    return listeners.length > 0;
  };
  emitter.emit = guardedEmit;
  return () => {
    if (emitter.emit === guardedEmit) {
      emitter.emit = originalEmit;
    }
  };
}

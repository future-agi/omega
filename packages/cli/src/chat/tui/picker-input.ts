import { regExpExec } from "../../own-fields.js";
import { createContext, useContext, useEffect, useReducer, useRef, useState } from "react";
import { useInput, type Key } from "ink";
import { replaceControlCharsWithSpaces } from "../terminal-text-sanitizer.js";
import { PASTE_FLUSH_MS, pastedText } from "./terminal-input.js";
import { PASTE_STALE_MS } from "./terminal-input-guard.js";

/**
 * The keys of a list that is searched or walked and then answered with Enter (command palette, model,
 * session and tool pickers, resource manager, live previews).
 *
 * A terminal hands over what was typed between two reads as ONE read: on a slow link or a busy machine
 * that is easily `review` and the Enter after it, or two arrows and Enter. Ink splits a read at escape
 * sequences only and calls the handler for every part before React draws. {@link usePickerInput} hands
 * a list one key at a time, in order. The list keeps what a key changes in `useLiveState` and works out
 * its rows from the live copy inside the handler, so Enter acts on the row the keys before it selected.
 */

/** What the handler of a picker says about a key. Anything else: go on with the next one. */
export type PickerKeyOutcome =
  /** The picker is answered (picked or cancelled). No later Enter or text may answer it again. */
  | "closed"
  /** Not a key of this picker, or one that opened something new: drop the rest of the same text. */
  | "drop"
  /** Pasted text that this page has no field for: it is kept for the message. */
  | "for-message"
  | undefined
  | void;

/** Takes what was pasted into a page that has no field for it: it stands in the message box when the page is closed. */
export const KeepsPaste = createContext<((text: string) => void) | undefined>(undefined);

/** The markers around a bracketed paste, as Ink hands them over (ESC stripped). */
const PASTE_START_INPUT = "[200~";
const PASTE_END_INPUT = "[201~";

/** How long after a block of pasted lines the next chunks may still be a part of it (ms); see `breaksAreText`. */
const PASTED_BLOCK_MS = 150;

const TEXT_KEY: Key = {
  upArrow: false,
  downArrow: false,
  leftArrow: false,
  rightArrow: false,
  pageDown: false,
  pageUp: false,
  home: false,
  end: false,
  return: false,
  escape: false,
  ctrl: false,
  shift: false,
  tab: false,
  backspace: false,
  delete: false,
  meta: false,
  super: false,
  hyper: false,
  capsLock: false,
  numLock: false,
};
const ENTER_KEY: Key = { ...TEXT_KEY, return: true };
const ERASE_KEY: Key = { ...TEXT_KEY, backspace: true };
const TAB_KEY: Key = { ...TEXT_KEY, tab: true };
const ESCAPE_KEY: Key = { ...TEXT_KEY, escape: true };
const CTRL_KEY: Key = { ...TEXT_KEY, ctrl: true };

/** A control key inside typed text: Ctrl and a letter, or Esc. Backspace, Tab and line breaks are not among them. */
const CONTROL_KEY = /[\u0000-\u0007\u000b\u000c\u000e-\u001f]/u;

/** How a picker takes its keys; `isActive` is Ink's own. */
export interface PickerInputOptions {
  readonly isActive?: boolean;
  /**
   * True while the owner has a one-line text open that Enter sends, or a search whose Enter runs
   * something. A terminal without bracketed paste hands a pasted block over as typed text, with the line
   * breaks as Enter. So text with a line break BEFORE its end is then one paste (`pasted` is true), and
   * its breaks never press Enter, nor do the ones that follow within {@link PASTED_BLOCK_MS}. Text that
   * only ends with a break is that text and Enter.
   */
  readonly breaksAreText?: () => boolean;
  /**
   * For a field that hides what it holds. A key copied with its line break must not send itself, so an
   * Enter in the same text as other characters is no key: only one that comes alone is pressed. The field gets it as the line break that it is,
   * since the spaces of an indented text stand around it.
   */
  readonly enterComesAlone?: boolean;
  /** The terminal has said that a paste is over. */
  readonly onPasteEnd?: () => void;
  /**
   * For a page without a field: typed text is the begin of a message and goes here, and the owner closes the page. No letter and no
   * digit is a key of the page then, and an Enter behind text chooses nothing. A paste comes whole, with its lines.
   */
  readonly onText?: ((text: string, isPaste: boolean) => void) | undefined;
  /**
   * For a list whose only field is its filter: a paste comes here whole, with its lines, and no part of it is a key. What to do with it, look
   * for it or keep it for the message, the list decides.
   */
  readonly onPaste?: ((text: string) => void) | undefined;
  /**
   * Letters that are keys of such a page all the same. They act when they are pressed; the first other letter right behind them says
   * that a word was meant, and they go to `onText` with it. So never one that changes or deletes something.
   */
  readonly letters?: string;
}

/** A person who writes a word presses its letters less than this apart (ms). */
const LETTERS_APART_MS = 1_000;
/** How long a paste may pause before what is there is taken for all of it, when its end does not come (ms). */
const PASTE_PAUSE_MS = PASTE_FLUSH_MS + 1_000;

/** What typed text does on a page without a field: `true` when it went to the message, "drop" for a key behind it. */
function useTextForMessage(options: PickerInputOptions): {
  readonly takes: (text: string, key: Key, pasted: boolean) => true | "drop" | undefined;
  readonly endPaste: () => void;
} {
  const latest = useRef(options);
  latest.current = options;
  const isTyping = useRef(false);
  /** Something longer than a key came that the page could not use: an Enter behind it was for that, until an arrow is pressed. */
  const isLost = useRef(false);
  const letters = useRef({ typed: "", at: Number.NEGATIVE_INFINITY });
  const paste = useRef<{ text: string; pause?: NodeJS.Timeout }>({ text: "" });
  const [taker] = useState(() => {
    const give = (text: string, isPaste: boolean): true => {
      isTyping.current = true;
      latest.current.onText?.(text, isPaste);
      return true;
    };
    const endPaste = (): void => {
      clearTimeout(paste.current.pause);
      const text = pastedText(paste.current.text);
      paste.current = { text: "" };
      if (text.trim() === "") return;
      if (latest.current.onPaste !== undefined) latest.current.onPaste(text);
      else give(text, true);
    };
    const takes = (text: string, key: Key, pasted: boolean): true | "drop" | undefined => {
      const { onText, onPaste, letters: keys = "", breaksAreText } = latest.current;
      const isPage = onText !== undefined && breaksAreText?.() !== true;
      if (!isPage && (onPaste === undefined || (!pasted && paste.current.text === "")))
        return undefined;
      if (pasted) {
        clearTimeout(paste.current.pause);
        paste.current = {
          text: paste.current.text + text,
          pause: setTimeout(endPaste, PASTE_PAUSE_MS),
        };
        return true;
      }
      if (paste.current.text !== "") endPaste();
      if (!isPage) return undefined;
      const before = letters.current;
      letters.current = { typed: "", at: Number.NEGATIVE_INFINITY };
      if (key.upArrow || key.downArrow) isLost.current = false;
      if (key.ctrl || key.meta || key.return || isKeySequence(text) || !PRINTED.test(text)) {
        const isMore = text.length > 1 && !key.ctrl && !key.meta && !isKeySequence(text);
        if (isMore && !isTyping.current) isLost.current = true;
        return isTyping.current || isLost.current ? "drop" : undefined;
      }
      // A terminal without marks for a paste, or a program, sends a text with its line feed or a tab in it as one piece.
      text = text
        .replace(/\n+$/u, "")
        .replace(/\t/gu, " ")
        .replace(/\p{Cc}/gu, "");
      if (isTyping.current) return give(text, false);
      const now = performance.now();
      const typed = now - before.at < LETTERS_APART_MS ? before.typed : "";
      if (text.length === 1 && (keys.includes(text) || text === " ")) {
        letters.current = { typed: typed + text, at: now };
        return undefined;
      }
      return text.trim() === "" ? undefined : give((typed + text).trimStart(), false);
    };
    return { takes, endPaste };
  });
  useEffect(() => () => clearTimeout(paste.current.pause), []);
  return taker;
}

/**
 * Ink's `useInput` for a picker: `handle` gets one key at a time, in the order they were typed.
 *
 * - Text that carries Enter or Backspace is replayed as those keys ({@link splitPickerChunk}). A `/` in
 *   front of text, a Tab with no text beside it, and a run of `j` or `k`, are keys of their own too, as
 *   they are when typed slowly.
 * - A control key inside typed text (Ctrl-C, Ctrl-D, Esc) is that key, and the last one of its read: an
 *   Enter or text behind it does nothing. Alt and Enter, which is how Esc and Enter look in one read, is
 *   Esc.
 * - A bracketed paste is text, never keys: `pasted` is true, and an Enter, an arrow or a Ctrl chord
 *   inside it is dropped. A paste whose end never comes is over after {@link PASTE_STALE_MS}. A page without a
 *   field answers `"for-message"`, and the text is kept ({@link KeepsPaste}).
 * - Once `handle` says "closed", Enter and text are ignored until React has drawn the answer: a second
 *   Enter in the same read must not run the picked command twice. Keys that only move or leave still
 *   work, and a picker whose owner keeps it open is drawn again right away, and listens again.
 */
export function usePickerInput(
  handle: (ch: string, key: Key, pasted: boolean) => PickerKeyOutcome,
  options: PickerInputOptions = {},
): void {
  // Ink subscribes a new handler in a passive effect after the render, so the subscribed one asks for the latest.
  const latest = useRef(handle);
  latest.current = handle;
  const answered = useRef(false);
  answered.current = false;
  const [, drawAgain] = useReducer((drawn: number) => drawn + 1, 0);
  const pasteEventAt = useRef<number | undefined>(undefined);
  const keepsPaste = useContext(KeepsPaste);
  const breaksAreText = useRef(options.breaksAreText);
  breaksAreText.current = options.breaksAreText;
  const { takes, endPaste } = useTextForMessage(options);
  const isPage = useRef(false);
  isPage.current = options.onText !== undefined || options.onPaste !== undefined;
  const blockEnd = useRef<NodeJS.Timeout | undefined>(undefined);
  useEffect(() => () => clearTimeout(blockEnd.current), []);
  const enterComesAlone = options.enterComesAlone === true;
  const blockAt = useRef<number | undefined>(undefined);
  const readEnded = useRef(false);
  useInput((input, key) => {
    if (key.eventType === "release") return;
    const ch = input ?? "";
    const at = Date.now();
    if (ch === PASTE_START_INPUT) {
      pasteEventAt.current = at;
      return;
    }
    if (ch === PASTE_END_INPUT) {
      pasteEventAt.current = undefined;
      endPaste();
      options.onPasteEnd?.();
      return;
    }
    const pasting =
      pasteEventAt.current !== undefined && at - pasteEventAt.current <= PASTE_STALE_MS;
    pasteEventAt.current = pasting ? at : undefined;
    if (readEnded.current) return;
    if (answered.current && (key.return || !isListKey(ch))) return;
    const press = (text: string, pressed: Key, pasted = false): PickerKeyOutcome => {
      const taken = takes(text, pressed, pasted);
      if (taken !== undefined) return taken === "drop" ? "drop" : undefined;
      const outcome = latest.current(text, pressed, pasted);
      if (outcome === "closed") {
        answered.current = true;
        drawAgain();
      }
      return outcome;
    };
    /** The keys that typed text stands for, one after the other, until one of them ends it. */
    const replay = (typed: string): PickerKeyOutcome => {
      for (const step of chunkSteps(typed)) {
        if (step.kind === "enter" && enterComesAlone) {
          press("\n", TEXT_KEY);
          continue;
        }
        const texts = step.kind === "text" ? textKeys(step.text) : [""];
        for (const text of texts) {
          const outcome =
            step.kind === "enter"
              ? press("", ENTER_KEY)
              : step.kind === "erase"
                ? press("", ERASE_KEY)
                : text === "\t"
                  ? press("", TAB_KEY)
                  : press(text, TEXT_KEY);
          if (outcome === "closed" || outcome === "drop") return outcome;
        }
      }
      return undefined;
    };
    /** Nothing that comes in the same read is a key any more. */
    const endRead = (): void => {
      readEnded.current = true;
      queueMicrotask(() => {
        readEnded.current = false;
      });
    };
    if (pasting) {
      const isText =
        !key.return && !key.ctrl && !key.meta && !key.escape && !key.tab && ch.length > 0;
      if (key.return && enterComesAlone) press("\n", TEXT_KEY, true);
      if (isText && press(ch, TEXT_KEY, true) === "for-message") keepsPaste?.(pastedText(ch));
      return;
    }
    // Esc and the key after it look like that key with Alt when they come in one read. No list has an
    // Alt key: with Enter it is Esc, with text it does nothing (the input guard has split off the Esc of
    // an unbound key already), and what follows it does nothing either.
    if (key.meta && !key.escape && (key.return || ch.length > 0)) {
      endRead();
      if (key.return) press("", ESCAPE_KEY);
      return;
    }
    const control = key.ctrl ? undefined : regExpExec(CONTROL_KEY, ch);
    if (control !== undefined && control !== null) {
      endRead();
      const before = ch.slice(0, control.index);
      // A line break in front of the control key does not send the text: the control key has the last word.
      const outcome =
        (isPage.current || breaksAreText.current?.() === true) && /[\r\n]/u.test(before)
          ? press(before, TEXT_KEY, true)
          : replay(before);
      const code = control[0].charCodeAt(0);
      if (outcome === "closed") return;
      if (code === 0x1b) press("", ESCAPE_KEY);
      else if (code >= 1 && code <= 26) press(String.fromCharCode(code + 0x60), CTRL_KEY);
      return;
    }
    const inBlock = blockAt.current !== undefined && at - blockAt.current <= PASTED_BLOCK_MS;
    if (
      (isPage.current || breaksAreText.current?.() === true) &&
      (hasInnerBreak(ch) || (inBlock && (key.return || /[\r\n]/u.test(ch))))
    ) {
      blockAt.current = at;
      if (!key.return) press(ch, TEXT_KEY, true);
      clearTimeout(blockEnd.current);
      blockEnd.current = setTimeout(endPaste, PASTED_BLOCK_MS);
      return;
    }
    if (!inBlock) blockAt.current = undefined;
    else if (Array.from(ch).length > 1) blockAt.current = at;
    if (key.ctrl || key.meta || Array.from(ch).length < 2) press(ch, key);
    else replay(ch);
  }, options);
}

/**
 * For a page with a key handler of its own that has no field: true for every part of a paste, which is kept for the
 * message. No letter in it is a key of the page.
 */
export function usePasteForMessage(): (input: string) => boolean {
  const keepsPaste = useContext(KeepsPaste);
  const isOpen = useRef(false);
  return (input) => {
    if (input === PASTE_START_INPUT || input === PASTE_END_INPUT) {
      isOpen.current = input === PASTE_START_INPUT;
      return true;
    }
    if (isOpen.current && input.length > 0) keepsPaste?.(pastedText(input));
    return isOpen.current;
  };
}

/** Does the text go on after a line break? Typed text ends with its Enter; a pasted block goes on. */
function hasInnerBreak(ch: string): boolean {
  return /[\r\n][^\r\n]/u.test(ch);
}

/** Is `ch` a key of a list that is not being searched (`j`, `k`, or a named key, which has no text)? Other text is not for it. */
export function isListKey(ch: string): boolean {
  return ch.length === 0 || ch === "j" || ch === "k";
}

/** The keys that typed text stands for in a picker: a leading `/`, each `j`, `k` or Tab of a run, else the text. */
function textKeys(text: string): readonly string[] {
  if (/^(?:[jk]{2,}|\t+)$/u.test(text)) return Array.from(text);
  return text.length > 1 && text.startsWith("/") ? ["/", text.slice(1)] : [text];
}

/** A CSI sequence whose ESC Ink already stripped (`[200~`, `[1;5P`): a key Ink did not name, not text. */
const STRIPPED_CSI_SEQUENCE = /^\[[0-?]*[ -/]*[@-~]$/u;
/** A report of the terminal: the wheel, a click, the focus, or a key that Ink has no name for. */
const REPORT = /^\[(?:[<=>?]?\d[\d;:]*[A-Za-z~]|[IO])$/u;
/** Whether `chunk` is such a report, and no text. */
const isKeySequence = (chunk: string): boolean => REPORT.test(chunk);
/** Something of it can be seen, or it is a blank. */
const PRINTED = /[^\p{Cc}]/u;
/** Bracketed-paste markers after Ink has stripped the ESC that introduced them. */
const NAKED_PASTE_MARKER = /\[20[01]~/gu;

/**
 * The text an input chunk adds to the picker's filter, or undefined when it adds none (pure).
 *
 * A terminal delivers a paste, and fast typing, as ONE chunk. It adds its text: paste markers and
 * control characters are removed and whitespace runs become one space (the filter is one line). A lone
 * control character, or a key sequence Ink left unnamed, adds nothing.
 */
export function filterChunkText(chunk: string): string | undefined {
  if (chunk.length === 0 || STRIPPED_CSI_SEQUENCE.test(chunk)) {
    return undefined;
  }
  if (Array.from(chunk).length === 1) {
    return replaceControlCharsWithSpaces(chunk) === chunk ? chunk : undefined;
  }
  const text = replaceControlCharsWithSpaces(chunk.replace(NAKED_PASTE_MARKER, "")).replace(
    /\s+/gu,
    " ",
  );
  return text.trim().length > 0 ? text : undefined;
}

/** One key an input chunk stands for, replayed in order by the picker ({@link splitPickerChunk}). */
export type PickerChunkStep =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "enter" }
  | { readonly kind: "erase" };

/**
 * Split a chunk that carries Enter or backspaces among other characters into the keys it stands
 * for, in order (pure), or undefined when it is a single key or carries neither. Under load a
 * terminal delivers what was typed between two reads as one chunk (`launch` and the Enter after it,
 * `ab` and two backspaces), and Ink hands it to the picker whole, so each part is replayed as the
 * key it was. Only CR is Enter; a line feed stays text. A bracketed paste is never split (the
 * picker does not call this inside one): Enter inside pasted text is text.
 */
export function splitPickerChunk(chunk: string): readonly PickerChunkStep[] | undefined {
  if (Array.from(chunk).length < 2 || !/[\r\u0008\u007f]/u.test(chunk)) {
    return undefined;
  }
  return chunkSteps(chunk);
}

function chunkSteps(chunk: string): readonly PickerChunkStep[] {
  const steps: PickerChunkStep[] = [];
  for (const part of chunk.split(/([\r\u0008\u007f])/u)) {
    if (part.length === 0) {
      continue;
    }
    steps.push(
      part === "\r"
        ? { kind: "enter" }
        : part === "\u0008" || part === "\u007f"
          ? { kind: "erase" }
          : { kind: "text", text: part },
    );
  }
  return steps;
}

import { answerInWords, questionKey } from "../answer-words.js";
import { KEY_ALONE_MS, msSince, TYPING_PAUSE_MS } from "./typing-pause.js";

/**
 * Which key answers a question of Omega, and when.
 *
 * A question comes up while a person may be typing, and it stands where the message line was. Five rules:
 *
 *  1. A question takes keys once it has stood for a moment ({@link QUESTION_NEW_MS}). An earlier key is not used, and
 *     the question says so. No yes goes out before it has stood for two moments.
 *  2. Text that was being typed when the question came goes on into the message, until the person pauses
 *     ({@link TYPING_STOPS_MS}).
 *  3. A key of the question (1, 2, 3) counts when nothing follows it for a moment. "1 more thing" is a sentence. The key
 *     that answered the question before waits a little longer ({@link SAME_KEY_AGAIN_MS}).
 *  4. Any other text stands on the question itself, and Enter answers with it: "yes" is yes for this one time, "no" is
 *     no, a sentence is a no that Omega gets to read. While it stands there, no key but Esc answers.
 *  5. A key that is held down is one press. It counts where it began.
 */

/** Nobody can have aimed a key at a question that has stood for less than this (ms). */
export const QUESTION_NEW_MS = 300;
/** The same for a question that came up over another window of Omega. A digit picks a row there, and must not answer here. */
export const QUESTION_OVER_WINDOW_MS = 1_500;
/** The key that answered one question answers the next one only when that has stood this long (ms): nobody reads faster. */
export const SAME_KEY_AGAIN_MS = 800;
/** A pause this long (ms) ends the text that was being typed when the question came. */
export const TYPING_STOPS_MS = 800;

/** The key flags of Ink that a question reads. */
export interface ConsentKey {
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly leftArrow?: boolean;
  readonly rightArrow?: boolean;
  readonly return?: boolean;
  readonly escape?: boolean;
  readonly tab?: boolean;
  readonly shift?: boolean;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
  readonly backspace?: boolean;
  readonly delete?: boolean;
}

/** Why a key was not used. The question says it in words. */
export type KeyNotUsed = "new" | "arrow" | "typing" | "held" | "text" | "alt";

/** What a key means at a question. */
export type QuestionInput =
  /** One of the question's own keys, pressed alone. */
  | { readonly kind: "key"; readonly key: string }
  /** Enter, with nothing typed: the marked choice. */
  | { readonly kind: "enter" }
  /** Enter after text. */
  | { readonly kind: "words"; readonly text: string }
  | { readonly kind: "esc" }
  | { readonly kind: "move"; readonly delta: -1 | 1 }
  /** The text on the question changed, or a key waits to be alone. */
  | { readonly kind: "line" }
  /** Text for the message, not for the question. */
  | { readonly kind: "message"; readonly text: string; readonly pasted?: boolean }
  /** Backspace in that message. */
  | { readonly kind: "erase" }
  | { readonly kind: "unused"; readonly key: string; readonly why: KeyNotUsed };

export interface QuestionHost {
  /** How long the question has stood (ms). */
  readonly shownMs: () => number;
  /** From when on it takes keys: {@link QUESTION_NEW_MS} or more. */
  readonly newForMs: () => number;
  /** Whether text begun before the question is still being typed. */
  readonly typing: () => boolean;
  /** More of that text came. */
  readonly typedOn: () => void;
  /** Whether a message that was begun before the question still waits to be sent. */
  readonly begun: () => boolean;
  /** Reading time since the same key was pressed before, with no other key in between (ms). */
  readonly sinceSameKey: () => number | undefined;
  /** The key that answered the question before this one. */
  readonly answeredLast?: () => string | undefined;
  /** Whether `key` is one of the question's own keys now. */
  readonly isKey: (key: string) => boolean;
  /** Returns true when this answered the question: nothing that is left of the read counts. */
  readonly on: (input: QuestionInput) => boolean;
}

/** A key pressed again after longer than this was let go in between. */
const FIRST_REPEAT_MS = 1_000;
/** A paste whose end never came is over after this. */
const PASTE_STALE_MS = 1_000;
export const ENTER_KEY = "Enter";
const DIGIT = /^\d$/u;

/** The keys of one question: what was typed on it, and the key that waits to be alone. */
export class QuestionKeys {
  /** What stands on the question. */
  line = "";
  private lineAt = 0;
  private waiting: { readonly key: string; readonly text: string; readonly mayBeHeld: boolean } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The key that was pressed last, and whether it began at this question. */
  private down: { readonly key: string; readonly counts: boolean } | undefined;
  /** The key before this one in the same read. */
  private inRead: string | undefined;
  /** An arrow came too early and moved nothing, so the Enter behind it does not take what is marked. */
  private missedMove = false;
  /** The latest key for the window under this question. Another key right behind it is meant for that window too. */
  private forWindow: { readonly key: string; readonly at: number } | undefined;
  /** A digit that came too early: the start of a sentence when more follows it. */
  private early: { readonly text: string; readonly at: number } | undefined;
  private pastingAt: number | undefined;
  private answered = false;

  constructor(private readonly host: QuestionHost) {}

  /** The key that waits to be alone, for the screen. */
  pressed(): string | undefined {
    return this.waiting?.key;
  }

  /** The answer did not go out: the question takes keys again. */
  reopen(): void {
    this.answered = false;
  }

  /** A key that waits to be alone does not count: something else ended the question or took the keyboard. */
  dropWaiting(): void {
    if (this.waiting === undefined) return;
    this.stopWaiting();
    this.host.on({ kind: "line" }); // the question no longer shows it
  }

  /** Forget everything, and return the text that was not used. */
  clear(): string {
    const text = this.line + (this.waiting?.text ?? "");
    this.line = "";
    this.stopWaiting();
    this.down = undefined;
    this.missedMove = false;
    this.forWindow = undefined;
    this.early = undefined;
    this.pastingAt = undefined;
    this.answered = false;
    return text;
  }

  /** One event as Ink gives it. Keys that came in one read are one event, and are taken one after the other. */
  press(input: string, key: ConsentKey): void {
    this.inRead = undefined;
    for (const part of this.partsOf(input, key)) {
      if (this.answered) return;
      this.take(part);
      this.inRead = pressedKeyOf(part);
    }
  }

  private *partsOf(input: string, key: ConsentKey): Generator<Part> {
    if (key.escape === true) yield { kind: "esc" };
    else if (key.return === true) {
      if (key.meta === true) return;
      for (let enter = 0; enter < Math.max(1, input.length); enter += 1) yield { kind: "enter" };
    } else if (key.ctrl === true) {
      if (input === "u") yield { kind: "clear" };
    } else if (key.backspace === true || key.delete === true) yield { kind: "erase" };
    else if (key.upArrow === true || key.leftArrow === true) yield { kind: "move", delta: -1 };
    else if (key.tab === true) yield { kind: "move", delta: key.shift === true ? -1 : 1 };
    else if (key.downArrow === true || key.rightArrow === true) yield { kind: "move", delta: 1 };
    else yield* this.partsOfText(input, key.meta === true);
  }

  private *partsOfText(input: string, alt: boolean): Generator<Part> {
    if (this.pastingAt !== undefined && msSince(this.pastingAt) > PASTE_STALE_MS) this.pastingAt = undefined;
    const marks = input.split(/\u001b?(\[20[01]~)/u);
    if (this.pastingAt !== undefined || marks.length > 1) {
      for (const mark of marks) {
        if (mark === "[201~") this.pastingAt = undefined;
        else if (mark === "[200~" || this.pastingAt !== undefined) this.pastingAt = Date.now();
        if (!/^\[20[01]~$/u.test(mark)) yield* textPart(mark, "paste");
      }
      return;
    }
    if (alt) {
      if (printableRun(input) !== undefined) yield { kind: "alt", key: input };
      return;
    }
    const signs = Array.from(input);
    // Digits and Enter that came together are keys pressed one after the other.
    if (signs.length === 1 || /^[\p{Nd}\r\n]+$/u.test(input)) {
      for (const sign of signs) {
        if (sign === "\r" || sign === "\n") yield { kind: "enter" };
        else if (printableRun(sign) !== undefined) yield { kind: "press", key: questionKey(sign), text: sign };
      }
      return;
    }
    const [text, ...ends] = input.split(/\r\n|\r|\n/u);
    if (ends.length === 0 || ends.some((end) => end !== "")) yield* textPart(input, "text");
    else {
      yield* textPart(text ?? "", "text");
      yield { kind: "enter" };
    }
  }

  private take(part: Part): void {
    if (part.kind === "alt") return this.tell({ kind: "unused", key: `Alt+${part.key}`, why: "alt" });
    if (isText(part)) {
      const begun = this.begunText(part);
      if (begun !== undefined) return this.toMessage(begun + part.text);
    }
    if (this.host.shownMs() < this.host.newForMs() || this.stillAtWindow(part) || this.answeredAnother(part)) return this.tooEarly(part);
    this.forWindow = undefined;
    if (part.kind === "esc") {
      this.stopWaiting();
      return this.tell({ kind: "esc" });
    }
    if (this.host.typing()) return this.stillTyping(part);
    switch (part.kind) {
      case "press":
        return this.pressKey(part.key, part.text);
      case "enter":
        return this.pressKey(ENTER_KEY, "");
      case "paste":
        // A paste with nothing typed before it is for the message.
        if (this.line.length === 0 && this.waiting === undefined) return this.tell({ kind: "message", text: part.text, pasted: true });
        return this.write(part.text);
      case "text":
        return this.write(part.text);
      case "clear":
        this.stopWaiting();
        return this.setLine("");
      case "erase":
        this.stopWaiting();
        return this.setLine(signsOf(this.line).slice(0, -1).join(""));
      case "move":
        this.dropWaiting(); // an arrow takes back a key that still waits, as the question says
        this.missedMove = false;
        return this.tell(
          this.line.trim().length > 0
            ? { kind: "unused", key: "", why: "text" }
            : { kind: "move", delta: part.delta },
        );
    }
  }

  private pressKey(key: string, text: string): void {
    const waited = this.waiting;
    const since = this.inRead === key ? 0 : this.host.sinceSameKey();
    const isKey = key === ENTER_KEY || this.host.isKey(key);
    if (since !== undefined && since < TYPING_PAUSE_MS && isKey && (key === ENTER_KEY || this.line.length === 0)) {
      // The same press goes on. It counts when it began at this question and was not held down since before.
      if (this.down?.key === key && this.down.counts && waited?.mayBeHeld !== true) {
        if (waited !== undefined) this.wait(key, waited.text + text, false);
        return;
      }
      this.stopWaiting();
      this.down = { key, counts: false };
      return this.tell({ kind: "unused", key, why: "held" });
    }
    const mayBeHeld = since !== undefined && since < FIRST_REPEAT_MS;
    this.down = { key, counts: true };
    if (key === ENTER_KEY) return this.enter(mayBeHeld);
    if (waited !== undefined && DIGIT.test(waited.key) && DIGIT.test(key)) {
      const both = waited.text + text; // "12 files" is a sentence: what follows gets both
      if (this.inRead !== undefined) return this.wait(waited.key, both, waited.mayBeHeld); // "12" in one read
      if (key !== waited.key) return this.wait(key, both, mayBeHeld); // another choice
      // The same key again can be a number, "111 lines", so it waits its whole time again.
      return this.wait(key, both, waited.mayBeHeld);
    }
    if (DIGIT.test(key) && this.lineIsNoSentence()) this.line = "";
    if (!isKey || waited !== undefined || this.line.length > 0) return this.write(text);
    this.wait(key, text, mayBeHeld);
  }

  /** Whether the question has stood for the second moment too, before which no yes goes out. */
  private settled(): boolean {
    return this.host.shownMs() >= this.host.newForMs() + TYPING_PAUSE_MS;
  }

  private enter(mayBeHeld: boolean): void {
    const waited = this.waiting;
    const settled = this.settled();
    if (waited !== undefined && waited.key !== ENTER_KEY) {
      // Behind a message that was begun before the question, "1" and Enter are the end of that message.
      if (!this.host.begun() && !settled) return this.wait(waited.key, waited.text, waited.mayBeHeld, TYPING_PAUSE_MS);
      this.stopWaiting();
      return this.tell(this.host.begun() ? { kind: "words", text: waited.text } : { kind: "key", key: waited.key });
    }
    this.stopWaiting();
    const words = this.line.trim().length > 0;
    if (!words) this.line = "";
    if (!words && this.missedMove) {
      this.missedMove = false;
      return this.tell({ kind: "unused", key: ENTER_KEY, why: "arrow" });
    }
    if (!settled || (!words && mayBeHeld)) return this.wait(ENTER_KEY, "", mayBeHeld);
    this.answerWithLine();
  }

  private answerWithLine(): void {
    this.tell(this.line.trim().length > 0 ? { kind: "words", text: this.line } : { kind: "enter" });
  }

  /** Signs without a letter, or a finished "y" or "n": after a pause a digit is a key again. */
  private lineIsNoSentence(): boolean {
    if (msSince(this.lineAt) < TYPING_PAUSE_MS) return false;
    return !/[\p{L}\p{N}]/u.test(this.line) || (answerInWords(this.line) !== undefined && !/\s$/u.test(this.line));
  }

  private wait(key: string, text: string, mayBeHeld: boolean, ms = key === ENTER_KEY ? TYPING_PAUSE_MS : KEY_ALONE_MS): void {
    this.stopWaiting();
    const waiting = { key, text, mayBeHeld };
    this.waiting = waiting;
    // On a busy machine the time can be over while the next key is still unread, so read once more first.
    this.timer = setTimeout(() => setImmediate(() => {
      if (this.waiting !== waiting) return;
      this.stopWaiting();
      if (key === ENTER_KEY) this.answerWithLine();
      else this.tell({ kind: "key", key });
    }), ms);
    this.host.on({ kind: "line" });
  }

  private stopWaiting(): void {
    clearTimeout(this.timer);
    this.waiting = undefined;
  }

  private write(text: string): void {
    const before = this.waiting?.text ?? "";
    this.stopWaiting();
    this.setLine(this.line + before + text);
  }

  private setLine(line: string): void {
    this.line = line;
    this.lineAt = Date.now();
    this.host.on({ kind: "line" });
  }

  /** The same key pressed again is a new try at this question. */
  private stillAtWindow(part: Part): boolean {
    const last = this.forWindow;
    return last !== undefined && part.kind !== "esc" && msSince(last.at) < TYPING_STOPS_MS && last.key !== (pressedKeyOf(part) ?? part.kind);
  }

  /** The press of the key that answered the question before, too soon after this one came up. */
  private answeredAnother(part: Part): boolean {
    const key = pressedKeyOf(part);
    // An Enter behind a word or a digit that was typed at this question is meant for it, whatever answered the last one.
    if (key === ENTER_KEY && (this.line.length > 0 || this.waiting !== undefined)) return false;
    return key !== undefined && this.host.shownMs() < SAME_KEY_AGAIN_MS && key === this.host.answeredLast?.();
  }

  private tooEarly(part: Part): void {
    if (part.kind === "erase") return this.tell({ kind: "erase" });
    if (this.host.newForMs() > QUESTION_NEW_MS) this.forWindow = { key: pressedKeyOf(part) ?? part.kind, at: Date.now() };
    this.notHere(part);
    if (isText(part)) {
      if (this.host.typing() || part.kind !== "press" || !DIGIT.test(part.key)) return this.toMessage(part.text);
      this.early = { text: part.text, at: Date.now() };
    }
    this.tell({ kind: "unused", key: pressedKeyOf(part) ?? (part.kind === "esc" ? "Esc" : ""), why: "new" });
  }

  private stillTyping(part: Part): void {
    this.notHere(part);
    if (isText(part)) return this.toMessage(part.text);
    if (part.kind !== "erase") return this.tell({ kind: "unused", key: pressedKeyOf(part) ?? "", why: "typing" });
    this.host.typedOn();
    this.tell({ kind: "erase" });
  }

  /** This press does not count, however long it is held. */
  private notHere(part: Part): void {
    if (part.kind === "move") this.missedMove = true;
    const key = pressedKeyOf(part);
    if (key !== undefined) this.down = { key, counts: false };
  }

  private toMessage(text: string): void {
    this.early = undefined;
    this.host.typedOn();
    this.tell({ kind: "message", text });
  }

  /** The digit that came too early, when `part` goes on with the sentence it began. The same digit again is a new try. */
  private begunText(part: Extract<Part, { readonly text: string }>): string | undefined {
    const early = this.early;
    if (early === undefined || msSince(early.at) >= KEY_ALONE_MS || early.text === part.text) return undefined;
    return early.text;
  }

  private tell(input: QuestionInput): void {
    if (this.host.on(input)) this.answered = true;
  }
}

type Part =
  | { readonly kind: "press"; readonly key: string; readonly text: string }
  | { readonly kind: "text" | "paste"; readonly text: string }
  | { readonly kind: "move"; readonly delta: -1 | 1 }
  | { readonly kind: "alt"; readonly key: string }
  | { readonly kind: "enter" | "esc" | "erase" | "clear" };

function isText(part: Part): part is Extract<Part, { readonly text: string }> {
  return part.kind === "text" || part.kind === "paste" || part.kind === "press";
}

function pressedKeyOf(part: Part): string | undefined {
  return part.kind === "press" ? part.key : part.kind === "enter" ? ENTER_KEY : undefined;
}

function* textPart(raw: string, kind: "text" | "paste"): Generator<Part> {
  const text = printableRun(raw);
  if (text !== undefined) yield { kind, text };
}

/** What a person sees as single signs. */
function signsOf(text: string): string[] {
  return Array.from(new Intl.Segmenter().segment(text), ({ segment }) => segment);
}

/** How long a form or a list of Omega stands before a key answers its own question (ms). */
export const CONSENT_SHORTCUT_ARM_MS = 600;

/**
 * Whether such a question takes a key now. `again`: the screen said that this key was not used, and it was pressed again
 * (`wasPressedAgain`). That is meant, once the question has stood for as long as any other ({@link QUESTION_NEW_MS}).
 */
export function consentShortcutsArmed(arm: { readonly shownMs: number; readonly keyHeld?: boolean; readonly again?: boolean }): boolean {
  if (arm.again === true) return arm.shownMs >= QUESTION_NEW_MS;
  return arm.shownMs >= CONSENT_SHORTCUT_ARM_MS && arm.keyHeld !== true;
}

/** The escape byte that introduces every terminal control sequence. */
const ESC = "\u001b";

/** The text of a read, without control bytes. A read with an escape sequence in it is no text. */
export function printableRun(input: string): string | undefined {
  if (input.length === 0 || input.includes(ESC)) return undefined;
  let text = "";
  for (const sign of input.replace(/\r\n?/gu, "\n")) {
    const code = sign.codePointAt(0)!;
    if (sign === "\n" || (code >= 0x20 && code !== 0x7f)) text += sign;
  }
  return text.length > 0 ? text : undefined;
}

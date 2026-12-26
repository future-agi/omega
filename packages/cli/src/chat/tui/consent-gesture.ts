import { answerInWords, questionKey, saysNo, saysStop } from "../answer-words.js";
import { KEY_ALONE_MS, msSince, TYPING_PAUSE_MS } from "./typing-pause.js";

/**
 * Which key answers a question of Omega, and when.
 *
 * A question comes up while a person may be typing, and it stands where the message line was. Five rules:
 *
 *  1. A question takes keys once it has stood for a moment ({@link QUESTION_NEW_MS}). An earlier key is not used, and
 *     the question says so. No yes goes out before it has stood for two moments.
 *  2. Text that was being typed when the question came goes on into the message, until the person pauses
 *     ({@link TYPING_STOPS_MS}). A digit in it that is an answer on the approval card is one when it is pressed again.
 *  3. A key of the question (1, 2, 3) counts when nothing follows it for a moment. "1 more thing" is a sentence. The key
 *     that answered the question before waits a little longer ({@link SAME_KEY_AGAIN_MS}) when this one came right
 *     behind that answer.
 *  4. Any other text stands on the question itself, and Enter answers with it: "yes" is yes for this one time, "no" is
 *     no, a sentence is a no that Omega gets to read. While it stands there, no key but Esc answers.
 *  5. A key that is held down is one press. It counts where it began, and never at the question behind that one.
 *  6. The same key pressed again and again is heard: the time runs from its first press ({@link TAP_PAUSE_MS}).
 *  7. One digit and Enter answers at once. When a message waits in the box, they can be its end: the question asks for a
 *     second Enter then, and what goes on after the first one goes into the message with the digit.
 *  8. While a message is being written, a digit alone does not answer: it can belong to the message. It stands on the
 *     question, which says how it is given all the same. That is over {@link WRITING_OVER_MS} after the last text.
 */

/** Nobody can have aimed a key at a question that has stood for less than this (ms). */
export const QUESTION_NEW_MS = 300;
/** The same for a question that came up over another window of Omega. A digit picks a row there, and must not answer here. */
export const QUESTION_OVER_WINDOW_MS = 1_500;
/** The key that answered one question answers the next one only when that has stood this long (ms): nobody reads faster. */
export const SAME_KEY_AGAIN_MS = 800;
/**
 * That holds for a question that came within this time (ms) behind the answer, where the key can be a second press of the
 * same moment. Later it is a key like every other: who says yes to each card with a 1 is heard at once.
 */
export const RIGHT_BEHIND_ANSWER_MS = 1_000;
/**
 * Somebody who presses a digit again because nothing happens yet does not start its time again: it counts once nothing
 * followed for this long (ms). "111 lines" at an ordinary speed stays a sentence. Typed slower than that nothing tells it
 * from tapping, and it is a key. Only for a digit that the question names in {@link QuestionHost.heardSooner}: every other one
 * keeps its whole {@link KEY_ALONE_MS} behind the last press, so that "22 files" of somebody who types slowly is no answer.
 */
export const TAP_PAUSE_MS = 400;
/** Who taps faster than that is heard this long (ms) after the first press. */
export const TAPS_HEARD_MS = 2_000;
/** A pause this long (ms) ends the text that was being typed when the question came. */
export const TYPING_STOPS_MS = 800;
/** Who wrote a message and adds nothing to it for this long (ms) has turned to the question: a digit alone answers again. */
export const WRITING_OVER_MS = 3_000;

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
export type KeyNotUsed = "new" | "stop" | "arrow" | "side" | "typing" | "held" | "text" | "alt" | "pasted";

/** What a key means at a question. */
export type QuestionInput =
  /** One of the question's own keys, pressed alone. */
  | { readonly kind: "key"; readonly key: string }
  /** Enter, with nothing typed: the marked choice. */
  | { readonly kind: "enter" }
  /** Enter after text. */
  | { readonly kind: "words"; readonly text: string }
  /** Enter after an answer that can also be the end of a message that waits: it stands here, and a second Enter gives it. */
  | { readonly kind: "again"; readonly text: string }
  | { readonly kind: "esc" }
  | { readonly kind: "move"; readonly delta: -1 | 1 }
  /** The text on the question changed, or a key waits to be alone. */
  | { readonly kind: "line" }
  /** Text for the message, not for the question. `again`: it is a digit that is an answer here; the next press of it is for the question. */
  | { readonly kind: "message"; readonly text: string; readonly pasted?: boolean; readonly again?: string }
  /** Backspace in that message. */
  | { readonly kind: "erase" }
  | { readonly kind: "unused"; readonly key: string; readonly why: KeyNotUsed };

export interface QuestionHost {
  /** How long the question has stood (ms). */
  readonly shownMs: () => number;
  /**
   * How long ago the chat went on after a stop (ms), for a question that no key typed meanwhile may answer. Only a stop
   * takes a key away, never a pause: a laptop that slept, a busy machine.
   */
  readonly sinceStopMs?: () => number;
  /** The chat stood still just now, and the signal that says whether it was stopped may still come. */
  readonly mayHaveStopped?: () => boolean;
  /** From when on it takes keys: {@link QUESTION_NEW_MS} or more. */
  readonly newForMs: () => number;
  /** Whether text begun before the question is still being typed. */
  readonly typing: () => boolean;
  /** More of that text came. */
  readonly typedOn: () => void;
  /** Whether a message was being written until just now ({@link WRITING_OVER_MS}). A host without it hears a digit alone. */
  readonly writing?: () => boolean;
  /** A key landed here that can be a part of that message: {@link writing} starts anew. */
  readonly wroteOn?: () => void;
  /** Whether a message that was begun before the question still waits to be sent. */
  readonly begun: () => boolean;
  /**
   * A message waits, and Enter came behind `text`. True when that is an answer which a second Enter may give. Else, and for a
   * host without it, `text` is the end of the message.
   */
  readonly asksAgain?: (text: string) => boolean;
  /** Reading time since the same key was pressed before, with no other key in between (ms). */
  readonly sinceSameKey: () => number | undefined;
  /** The key that answered the question before this one, when that was at most `withinMs` ago. */
  readonly answeredLast?: (withinMs: number) => string | undefined;
  /** Whether `key` is one of the question's own keys now. */
  readonly isKey: (key: string) => boolean;
  /**
   * Whether this digit is an answer here, also for somebody who still types a message: the first press of it goes on in
   * the message, and the same digit again is for the question. Without this it stays text until the typing stops.
   */
  readonly answers?: (key: string) => boolean;
  /** Whether this digit counts sooner when it is tapped ({@link TAP_PAUSE_MS}): an answer for one time that can be taken back. */
  readonly heardSooner?: (key: string) => boolean;
  /** Returns true when this answered the question: nothing that is left of the read counts. */
  readonly on: (input: QuestionInput) => boolean;
}

/** The first repeat of a key that is held down comes this long (ms) after its press at most. */
const FIRST_REPEAT_MS = 1_000;
/** The later ones follow each other sooner than this (ms), also in the slowest setting. */
const REPEAT_MS = 500;
/** Keys that come this soon after a stop lay in the terminal before it ended: they were typed at the shell. */
const AFTER_STOP_MS = 300;
/** After a standstill an answer waits this long for the signal of a stop. Without one it counts. */
const STOP_SIGNAL_MS = 500;
/** A digit that went into the message is pressed again for the question after this long; "22" is typed faster. */
const MEANT_AGAIN_MS = 500;
/** A paste whose end never came is over after this. */
const PASTE_STALE_MS = 1_000;
export const ENTER_KEY = "Enter";
const DIGIT = /^\d$/u;

/** Takes a read apart into the keys and the text in it. */
export class KeyParts {
  private pastingAt: number | undefined;

  clear(): void {
    this.pastingAt = undefined;
  }

  /** One event as Ink gives it. `hasCursor`: left and right move about in a message that stands there. */
  *of(input: string, key: ConsentKey, hasCursor: boolean): Generator<KeyPart> {
    if (key.escape === true) yield { kind: "esc" };
    else if (key.return === true) {
      if (key.meta === true) return;
      if (this.isPasting()) return yield { kind: "pasted-end" }; // Ink takes a line end alone for the key, also between the marks
      for (let enter = 0; enter < Math.max(1, input.length); enter += 1) yield { kind: "enter" };
    } else if (key.ctrl === true) {
      if (input === "u") yield { kind: "clear" };
    } else if (key.backspace === true || key.delete === true) yield { kind: "erase" };
    else if ((key.leftArrow === true || key.rightArrow === true) && hasCursor) yield { kind: "cursor" };
    else if (key.upArrow === true || key.leftArrow === true) yield { kind: "move", delta: -1 };
    else if (key.tab === true) yield { kind: "move", delta: key.shift === true ? -1 : 1 };
    else if (key.downArrow === true || key.rightArrow === true) yield { kind: "move", delta: 1 };
    else yield* this.ofText(input, key.meta === true);
  }

  private isPasting(): boolean {
    if (this.pastingAt !== undefined && msSince(this.pastingAt) > PASTE_STALE_MS) this.pastingAt = undefined;
    return this.pastingAt !== undefined;
  }

  private *ofText(input: string, alt: boolean): Generator<KeyPart> {
    const marks = input.split(/\u001b?(\[20[01]~)/u);
    if (this.isPasting() || marks.length > 1) {
      for (const mark of marks) {
        if (mark === "[201~") this.pastingAt = undefined;
        else if (mark === "[200~" || this.pastingAt !== undefined) this.pastingAt = Date.now();
        // A line end alone is no answer and no text, and a person who pressed Enter must hear that it did nothing.
        if (/^[\r\n]+$/u.test(mark)) yield { kind: "pasted-end" };
        else if (!/^\[20[01]~$/u.test(mark)) yield* textPart(mark, "paste");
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
}

/** The keys of one question: what was typed on it, and the key that waits to be alone. */
export class QuestionKeys {
  /** What stands on the question. */
  line = "";
  /** What an Enter gave while a message waited: the next Enter answers with it. */
  private asked: string | undefined;
  /** The digit that stands on the question because a message was being written. The line holds it, and all digits before it. */
  private stands: string | undefined;
  private lineAt = 0;
  private waiting: { readonly key: string; readonly text: string; readonly mayBeHeld: boolean; readonly from: number } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The key that was pressed last at this question, whether that press counts, and whether it can be one that is held down. */
  private down: ({ readonly key: string; readonly counts: boolean } & Held) | undefined;
  /** The key before this one in the same read. */
  private inRead: string | undefined;
  /** An arrow came too early and moved nothing, so the Enter behind it does not take what is marked. */
  private missedMove = false;
  /** The latest key for the window under this question. Another key right behind it is meant for that window too. */
  private forWindow: { readonly key: string; readonly at: number } | undefined;
  /** A digit that came too early: the start of a sentence when more follows it. `text`: what the message has not got yet. */
  private early: { readonly key: string; readonly text: string; at: number } | undefined;
  /** A digit that went into the message although it is an answer here, and when it was pressed first. */
  private inMessage: { readonly key: string; readonly at: number } | undefined;
  private readonly parts = new KeyParts();
  private answered = false;

  constructor(private readonly host: QuestionHost) {}

  /** The key that waits to be alone, for the screen. */
  pressed(): string | undefined {
    return this.waiting?.key;
  }

  /** The digit that does not answer alone because a message was being written, for the screen. */
  standing(): string | undefined {
    return this.stands;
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
    this.asked = undefined;
    this.stands = undefined;
    this.stopWaiting();
    this.down = undefined;
    this.missedMove = false;
    this.forWindow = undefined;
    this.early = undefined;
    this.inMessage = undefined;
    this.parts.clear();
    this.answered = false;
    return text;
  }

  /** One event as Ink gives it. Keys that came in one read are one event, and are taken one after the other. */
  press(input: string, key: ConsentKey): void {
    this.inRead = undefined;
    for (const part of this.parts.of(input, key, this.host.begun() && !this.hasWords())) {
      if (this.answered) return;
      this.take(part);
      this.inRead = pressedKeyOf(part);
    }
  }

  private take(part: Part): void {
    if (part.kind === "pasted-end") return this.tell({ kind: "unused", key: ENTER_KEY, why: "pasted" });
    if (part.kind === "alt") {
      this.dropWaiting();
      return this.tell({ kind: "unused", key: `Alt+${part.key}`, why: "alt" });
    }
    if ((this.host.sinceStopMs?.() ?? AFTER_STOP_MS) < AFTER_STOP_MS) return this.typedAtTheShell(part);
    if (part.kind === "cursor") return this.inTheMessage();
    if (isText(part)) {
      const begun = this.begunText(part);
      if (begun !== undefined) return this.toMessage(begun + part.text);
    }
    const again = this.meantHere(part);
    if (!again && (this.host.shownMs() < this.host.newForMs() || this.stillAtWindow(part) || this.answeredAnother(part))) return this.tooEarly(part);
    this.forWindow = undefined;
    if (part.kind === "esc") {
      this.stopWaiting();
      return this.tell({ kind: "esc" });
    }
    // What goes on behind a digit that stands here is the message, and the digit was a part of it. So is another digit while
    // the message is being written, "2021"; the same one again is a new try.
    if (this.stands !== undefined && isText(part) && !this.triesAgain(part)) {
      this.notHere(part);
      return this.textToMessage(part, this.looseText());
    }
    // A key that waits or stands here was for this question, so what comes behind it is too.
    const here = again || this.waiting !== undefined || this.stands !== undefined;
    if (!here && this.host.typing()) return this.stillTyping(part);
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
        this.wroteHere();
        return this.setLine("");
      case "erase":
        this.stopWaiting();
        this.wroteHere();
        return this.setLine(signsOf(this.line).slice(0, -1).join(""));
      case "move":
        this.dropLoose(); // an arrow takes back a key that still waits or stands here, as the question says
        this.missedMove = false;
        return this.tell(
          this.line.trim().length > 0
            ? { kind: "unused", key: "", why: "text" }
            : { kind: "move", delta: part.delta },
        );
    }
  }

  /** Words that stand on the question itself: an answer that is being written, not a digit that is not decided yet. */
  private hasWords(): boolean {
    return this.stands === undefined && this.line.trim().length > 0;
  }

  /**
   * Left and right while a message is begun: somebody moves about in it. So nothing is marked here, a digit before it was a
   * part of the message, and the message is still being written.
   */
  private inTheMessage(): void {
    const digit = this.looseText();
    if (digit.length > 0) this.toMessage(digit);
    else {
      this.dropLoose();
      this.tell({ kind: "unused", key: "", why: "side" });
    }
    this.inMessage = undefined;
    this.host.typedOn();
    this.wroteHere();
  }

  /** Whether this digit is meant for the question, behind one that stands on it. */
  private triesAgain(part: Part): boolean {
    return part.kind === "press" && DIGIT.test(part.key) && this.inRead === undefined
      && (part.key === this.stands || this.host.writing?.() !== true);
  }

  private pressKey(key: string, text: string): void {
    const waited = this.waiting;
    const since = this.inRead === key ? 0 : this.host.sinceSameKey();
    const isKey = key === ENTER_KEY || this.host.isKey(key);
    const { goesOn, ...held } = this.behindLast(key, since);
    const { mayBeHeld } = held;
    if (goesOn && isKey && (key === ENTER_KEY || this.line.length === 0 || this.stands === key)) {
      // The same press goes on. It counts when it began at this question, once that could be read.
      if (!mayBeHeld) {
        if (waited !== undefined) this.waitOn(waited, text);
        else if (this.stands === key) this.setLine(this.line + text, key);
        return;
      }
      this.stopWaiting();
      if (this.stands === key) this.setLine("");
      this.down = { key, counts: false, ...held };
      return this.tell({ kind: "unused", key, why: "held" });
    }
    this.down = { key, counts: true, ...held };
    if (key === ENTER_KEY) return this.enter(mayBeHeld);
    if (waited !== undefined && DIGIT.test(waited.key) && DIGIT.test(key)) {
      const both = waited.text + text; // "12 files" is a sentence: what follows gets both
      if (this.inRead !== undefined) return this.wait(waited.key, both, waited.mayBeHeld); // "12" in one read
      if (key !== waited.key) return this.wait(key, both, mayBeHeld); // another choice
      return this.waitOn(waited, text);
    }
    // A digit behind one that stands here is another try. The text before it stays, for a message that goes on after all.
    if (this.stands !== undefined && DIGIT.test(key)) return this.digit(key, this.line + text, mayBeHeld);
    // The digit again behind an Enter that did not answer yet: it is meant for the question, and answers alone as ever.
    if (DIGIT.test(key) && (this.asked === key || this.lineIsNoSentence())) this.setLine("");
    if (!isKey || waited !== undefined || this.line.length > 0) return this.write(text);
    if (DIGIT.test(key)) return this.digit(key, text, mayBeHeld);
    this.wait(key, text, mayBeHeld);
  }

  /** A digit pressed alone: it waits and answers, or it stands here while a message is being written. */
  private digit(key: string, text: string, mayBeHeld: boolean): void {
    // Another digit came in the first moment of the question: "12" of a message. The same one again is a new try.
    const { early } = this;
    if (early !== undefined && early.key !== key && msSince(early.at) < WRITING_OVER_MS) this.wroteHere();
    if (this.host.begun() && this.host.writing?.() === true) {
      if (this.stands !== key) this.wroteHere(); // the same digit again is somebody who taps, and is heard in the end
      return this.setLine(text, key);
    }
    if (this.line.length > 0) this.setLine("");
    this.wait(key, text, mayBeHeld);
  }

  /** A key landed here while a message waits: it can go on with that message, "in the year 2021" with pauses in it. */
  private wroteHere(): void {
    if (this.host.begun()) this.host.wroteOn?.();
  }

  /** The same key again: a number, "111 lines", or somebody who taps. The text grows, and the first press is remembered. */
  private waitOn(waited: { readonly key: string; readonly text: string; readonly from: number }, text: string): void {
    const sinceFirst = msSince(waited.from);
    const pause = this.host.heardSooner?.(waited.key) === true ? TAP_PAUSE_MS : KEY_ALONE_MS;
    const ms = waited.key === ENTER_KEY
      ? TYPING_PAUSE_MS - sinceFirst
      : Math.min(Math.max(pause, KEY_ALONE_MS - sinceFirst), TAPS_HEARD_MS - sinceFirst);
    this.wait(waited.key, waited.text + text, false, Math.max(0, ms), waited.from);
  }

  /**
   * What a press is behind the last one of its key, `since` ms before it. A key that is held down comes again too: the first
   * time after up to a second, then quickly, in the slowest settings twice a second. An Enter that comes slower than quickly
   * is a press all the same: who goes through several cards taps it at that pace.
   */
  private behindLast(key: string, since = Number.POSITIVE_INFINITY): Held & { readonly goesOn: boolean } {
    const last = this.down?.key === key ? this.down : undefined;
    const goesOn = since < (last?.sinceBefore === true && key !== ENTER_KEY ? REPEAT_MS : TYPING_PAUSE_MS);
    // Behind a press that counts, a later one is a tap. Behind one that did not count, or that went to something else, the
    // key can still be down: then the next repeat says so.
    // The Enter that answers with what it gave before must not be that Enter, still down.
    const secondEnter = key === ENTER_KEY && this.asked !== undefined;
    const mayBeHeld = last?.counts === true && !secondEnter ? goesOn && last.mayBeHeld : since < FIRST_REPEAT_MS;
    return { goesOn, mayBeHeld, sinceBefore: last === undefined ? mayBeHeld : goesOn && last.sinceBefore };
  }

  /** Whether the question has stood for the second moment too, before which no yes goes out. */
  private settled(): boolean {
    return this.host.shownMs() >= this.host.newForMs() + TYPING_PAUSE_MS;
  }

  private enter(mayBeHeld: boolean): void {
    const waited = this.waiting;
    const settled = this.settled();
    const unsure = this.host.mayHaveStopped?.() === true;
    const pause = unsure ? STOP_SIGNAL_MS : TYPING_PAUSE_MS;
    if (waited !== undefined && waited.key !== ENTER_KEY) {
      const begun = this.host.begun();
      if (!begun && (!settled || unsure)) return this.wait(waited.key, waited.text, waited.mayBeHeld, pause);
      this.stopWaiting();
      return begun ? this.behindMessage(waited.text) : this.tell({ kind: "key", key: waited.key });
    }
    this.stopWaiting();
    const words = this.line.trim().length > 0;
    if (!words) this.line = "";
    if (!words && this.missedMove) {
      this.missedMove = false;
      return this.tell({ kind: "unused", key: ENTER_KEY, why: "arrow" });
    }
    if (!settled || unsure || ((!words || this.asked !== undefined) && mayBeHeld)) return this.wait(ENTER_KEY, "", mayBeHeld, pause);
    this.answerWithLine();
  }

  private answerWithLine(): void {
    if (this.line.trim().length === 0) return this.tell({ kind: "enter" });
    const asked = this.asked;
    if (asked === undefined && this.host.begun()) return this.behindMessage(this.line);
    this.tell(asked !== undefined && DIGIT.test(asked) ? { kind: "key", key: asked } : { kind: "words", text: this.line });
  }

  /** Enter behind `text` while a message waits: the end of that message, or an answer. Nothing tells which, so it is asked. */
  private behindMessage(text: string): void {
    const said = this.stands ?? text.trim();
    if (this.host.asksAgain?.(said) !== true) return this.tell({ kind: "words", text });
    this.setLine(text, this.stands);
    this.asked = said;
    this.tell({ kind: "again", text: said });
  }

  /** Signs without a letter, or a finished "y" or "n": after a pause a digit is a key again. */
  private lineIsNoSentence(): boolean {
    if (msSince(this.lineAt) < TYPING_PAUSE_MS) return false;
    return !/[\p{L}\p{N}]/u.test(this.line) || (answerInWords(this.line) !== undefined && !/\s$/u.test(this.line));
  }

  /** `from`: when the key was pressed first. */
  private wait(key: string, text: string, mayBeHeld: boolean, ms = key === ENTER_KEY ? TYPING_PAUSE_MS : KEY_ALONE_MS, from = Date.now()): void {
    this.stopWaiting();
    const waiting = { key, text, mayBeHeld, from };
    this.waiting = waiting;
    // On a busy machine the time can be over while the next key is still unread, so read once more first.
    this.timer = setTimeout(() => setImmediate(() => {
      if (this.waiting !== waiting) return;
      this.stopWaiting();
      const sinceStop = this.host.sinceStopMs?.() ?? Number.POSITIVE_INFINITY;
      if (Number.isFinite(sinceStop) && sinceStop <= msSince(from)) this.stopSignalCame(key);
      else if (key === ENTER_KEY) this.answerWithLine();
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
    this.wroteHere();
    this.setLine(this.line + before + text);
  }

  private setLine(line: string, stands?: string): void {
    this.line = line;
    this.asked = undefined;
    this.stands = stands;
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
    const shown = this.host.shownMs();
    return key !== undefined && shown < SAME_KEY_AGAIN_MS && key === this.host.answeredLast?.(shown + RIGHT_BEHIND_ANSWER_MS);
  }

  /** Nobody aimed it at this question. It changes nothing here, so the next key counts as ever. */
  private typedAtTheShell(part: Part): void {
    if ((part.kind === "text" || part.kind === "paste") && !isAnswer(part.text)) return this.tell({ kind: "message", text: part.text });
    this.tell({ kind: "unused", key: pressedKeyOf(part) ?? (part.kind === "esc" ? "Esc" : ""), why: "stop" });
  }

  /** The signal of a stop came behind an answer: what stands here was typed at the shell as well. */
  private stopSignalCame(key: string): void {
    const text = this.line;
    if (text.length > 0) this.setLine("");
    if (text.trim().length > 0 && !isAnswer(text)) this.tell({ kind: "message", text });
    this.tell({ kind: "unused", key, why: "stop" });
  }

  private tooEarly(part: Part): void {
    if (part.kind === "erase") {
      this.wroteHere(); // who corrects the message still writes it
      return this.tell({ kind: "erase" });
    }
    const waited = this.looseText();
    this.dropLoose(); // any other key takes it back, also one that is not used
    if (this.host.newForMs() > QUESTION_NEW_MS) this.forWindow = { key: pressedKeyOf(part) ?? part.kind, at: Date.now() };
    this.notHere(part);
    if (isText(part)) {
      if (this.host.typing()) return this.textToMessage(part, waited);
      if (part.kind !== "press" || !DIGIT.test(part.key)) return this.toMessage(waited + part.text);
      const before = this.early !== undefined && msSince(this.early.at) < KEY_ALONE_MS ? this.early.text : "";
      this.early = { key: part.key, text: before + waited + part.text, at: Date.now() };
    }
    this.tell({ kind: "unused", key: pressedKeyOf(part) ?? (part.kind === "esc" ? "Esc" : ""), why: "new" });
  }

  private stillTyping(part: Part): void {
    this.notHere(part);
    if (isText(part)) return this.textToMessage(part);
    if (part.kind !== "erase") return this.tell({ kind: "unused", key: pressedKeyOf(part) ?? "", why: "typing" });
    this.host.typedOn();
    this.tell({ kind: "erase" });
  }

  /** This press does not count, however long it is held. */
  private notHere(part: Part): void {
    if (part.kind === "move") this.missedMove = true;
    const key = pressedKeyOf(part);
    if (key === undefined) return;
    const { goesOn: _, ...held } = this.behindLast(key, this.inRead === key ? 0 : this.host.sinceSameKey());
    this.down = { key, counts: false, ...held };
  }

  /** The digit that waits or stands here, with those before it. */
  private looseText(): string {
    return this.waiting?.text ?? (this.stands === undefined ? "" : this.line);
  }

  private dropLoose(): void {
    this.dropWaiting();
    if (this.stands !== undefined) this.setLine("");
  }

  private toMessage(text: string, again?: string): void {
    this.dropLoose(); // it is a part of this text, or taken back by it
    this.early = undefined;
    if (again === undefined) this.inMessage = undefined;
    else if (this.inMessage?.key !== again) this.inMessage = { key: again, at: Date.now() };
    this.host.typedOn();
    this.tell({ kind: "message", text, ...(again === undefined ? {} : { again }) });
  }

  /** Text of somebody who still types a message. `before`: what waited in front of it. */
  private textToMessage(part: Extract<Part, { readonly text: string }>, before = ""): void {
    this.toMessage(before + part.text, part.kind === "press" && this.host.answers?.(part.key) === true ? part.key : undefined);
  }

  /** Whether this is the digit that went into the message, pressed once more: the person means the question. */
  private meantHere(part: Part): boolean {
    if (part.kind === "erase" || part.kind === "clear") this.inMessage = undefined; // who corrects the message still writes it
    const before = this.inMessage;
    if (before === undefined || !isText(part)) return false;
    if (part.kind !== "press" || part.key !== before.key) {
      this.inMessage = undefined;
      return false;
    }
    const since = this.inRead === part.key ? 0 : this.host.sinceSameKey();
    if ((since !== undefined && since < TYPING_PAUSE_MS) || msSince(before.at) < MEANT_AGAIN_MS || this.host.shownMs() < this.host.newForMs() || this.answeredAnother(part)) return false;
    this.inMessage = undefined;
    this.early = { key: part.key, text: "", at: Date.now() }; // "22 files" is a sentence all the same
    return true;
  }

  /**
   * What the message has not got of a sentence that began with a digit, when `part` goes on with it. The same digit again
   * is a new try, and while a digit waits another one takes its place.
   */
  private begunText(part: Extract<Part, { readonly text: string }>): string | undefined {
    const early = this.early;
    if (early === undefined || msSince(early.at) >= KEY_ALONE_MS) return undefined;
    if (part.kind === "press" && (part.key === early.key || (this.looseText().length > 0 && DIGIT.test(part.key)))) {
      early.at = Date.now();
      return undefined;
    }
    return early.text + this.looseText();
  }

  private tell(input: QuestionInput): void {
    if (input.kind === "words" || input.kind === "key") this.stands = undefined; // the question has it now
    if (this.host.on(input)) this.answered = true;
  }
}

/** `mayBeHeld`: the key may be down since an earlier press. `sinceBefore`: since before the question came. */
interface Held {
  readonly mayBeHeld: boolean;
  readonly sinceBefore: boolean;
}

/** Such a word is for a question. As the begin of a message it would take the Enter of the next answer. */
const isAnswer = (text: string): boolean => answerInWords(text) !== undefined || saysNo(text) || saysStop(text);

export type KeyPart =
  | { readonly kind: "press"; readonly key: string; readonly text: string }
  | { readonly kind: "text" | "paste"; readonly text: string }
  | { readonly kind: "move"; readonly delta: -1 | 1 }
  | { readonly kind: "alt"; readonly key: string }
  | { readonly kind: "enter" | "esc" | "erase" | "clear" | "cursor" | "pasted-end" };

type Part = KeyPart;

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

/** How long an Enter in an opened text waits for another one: the slowest keyboards repeat a held key about every 120 ms. */
const ENTER_ALONE_MS = 200;

/** An Enter that counts when no key follows it at once. A keyboard can be set to repeat a held key only after more than a second. */
export class LoneEnter {
  private timer: ReturnType<typeof setTimeout> | undefined;
  readonly drop = (): void => clearTimeout(this.timer);
  press(counts: () => void): void {
    this.drop();
    this.timer = setTimeout(counts, ENTER_ALONE_MS);
  }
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

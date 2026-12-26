/**
 * Who hears what is typed after Ctrl+F. Somebody who looks something up types on at once, also where the search cannot open or is not
 * drawn yet, and at a question every one of these letters would answer it. So from Ctrl+F on nothing reaches what stood there before.
 */

import { regExpTest } from "../../own-fields.js";

/** `waits`: something is open that the search cannot cover. `not here`: the key means nothing, or something else, here. */
export type FindAnswer = "opens" | "waits" | "not here";

export interface FindPlace {
  /** The chat scrolls itself and Ctrl+F was given to nothing else. */
  readonly isHere: () => boolean;
  /** Opens the search, or says that it cannot be opened now. */
  readonly open: () => FindAnswer;
}

/** The key itself: as the control character, or as terminals with the Kitty protocol send it, also with Caps Lock and Num Lock. */
const FIND_KEY = /^(?:\u0006|\u001b\[102;(?:5|69|133|197)(?::1)?u)$/u;
/** Enter or Esc: a word that went nowhere is over with it. */
const ENDS_A_WORD = /[\r\n]|^\u001b$|^\u001b\[(?:13|27|57414)(?:;[\d:]+)?u$/u;
/** The mouse says nothing about what is typed. */
const MOUSE_REPORT = /^\u001b\[(?:<|M)/u;
/** A word that went nowhere is over when nothing was typed for this long (ms). */
export const WORD_IS_OVER_MS = 2_000;
/** What waited behind the search hears no key for this long (ms): the last ones were meant for the search. */
export const BEHIND_IS_DEAF_MS = 1_000;
/** The search is drawn long before. If it never is, the keys may not be lost for good. */
const NEVER_DRAWN_MS = 5_000;

export class FindDoor {
  private state: "shut" | "opening" | "waits" | "closing" = "shut";
  /** The key, or the closing, that `state` counts from. */
  private since = 0;
  private typed = "";

  constructor(
    private readonly place: FindPlace,
    private readonly now: () => number = () => performance.now(),
  ) {}

  readonly isHere = (): boolean => this.place.isHere();

  /** Whether a key, or a pasted text, is for the search. Then nobody else may hear it. */
  readonly takes = (event: string, isPaste: boolean): boolean => {
    if (!isPaste && MOUSE_REPORT.test(event)) return false;
    const quiet = this.now() - this.since;
    const isFindKey = !isPaste && regExpTest(FIND_KEY, event);
    // Whoever presses it again at once types a word behind it again, so that has to be heard.
    if (this.state === "closing" && quiet < BEHIND_IS_DEAF_MS && !isFindKey) return true;
    if (this.state === "opening" && quiet < NEVER_DRAWN_MS) {
      if (isPaste) this.typeAhead(event.replace(/\s+/gu, " "));
      else if (!event.startsWith("\u001b")) this.typeAhead(event);
      return true;
    }
    if (this.state === "waits" && quiet < WORD_IS_OVER_MS) {
      const isKey = !isPaste && event.startsWith("\u001b") && !ENDS_A_WORD.test(event);
      if (!isKey) {
        this.since = this.now();
        if (!isPaste && ENDS_A_WORD.test(event)) this.state = "shut";
        return true;
      }
    }
    this.state = "shut";
    if (!isFindKey || !this.place.isHere()) return false;
    const answer = this.place.open();
    if (answer === "not here") return false;
    this.state = answer === "opens" ? "opening" : "waits";
    this.since = this.now();
    this.typed = "";
    return true;
  };

  /** The search has the keys now. What was typed on the way there. */
  opened(): string {
    this.state = "shut";
    const { typed } = this;
    this.typed = "";
    return typed;
  }

  /** The search was closed. `isWaiting`: something stands behind it that takes keys at once. */
  closed(isWaiting: boolean): void {
    this.state = isWaiting ? "closing" : "shut";
    this.since = this.now();
  }

  private typeAhead(text: string): void {
    for (const sign of text) {
      if (sign === "\u007f" || sign === "\b") this.typed = [...this.typed].slice(0, -1).join("");
      else if (sign >= " ") this.typed += sign;
    }
    this.typed = this.typed.trimStart();
  }
}

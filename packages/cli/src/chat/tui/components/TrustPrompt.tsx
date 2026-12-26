import { Box, Text, measureElement, useInput, useStdout, type DOMElement } from "ink";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { drawnApprovalText, hasUnseenText, sanitizeApprovalText } from "../../approval-visible-text.js";
import { APPROVAL_HIDDEN_TEXT_WARNING, hasHiddenApprovalText } from "../../terminal-text-sanitizer.js";
import { wrapWords } from "./approval-card-text.js";
import type { WithTheme } from "../types.js";
import type { DirectoryTrustDecision, DirectoryTrustResolution, TrustCeremonyModel } from "../../directory-trust.js";
import { trustResolutionAllowsRelaxations } from "../../directory-trust.js";
import { directoryTrustPreview } from "../../directory-trust-preview.js";
import { answerInWords, saysNo, saysStop } from "../../answer-words.js";
import {
  CONSENT_SHORTCUT_ARM_MS,
  ENTER_KEY,
  QUESTION_NEW_MS,
  QuestionKeys,
  type KeyNotUsed,
  type QuestionInput
} from "../consent-gesture.js";
import { usePaintAtOnce, usePromptClock } from "./use-shown-ms.js";

/**
 * W3-05 — the directory trust card: shown the first time the full-screen chat opens in a directory, and again on
 * `/trust`. A THIN shell over the pure {@link TrustCeremonyModel} (built + copy owned by `directory-trust.ts`): it
 * names the threat model, shows what stays in force either way, and takes ONE decision.
 *
 * ── THE LAUNCH CARD BLOCKS · AN UNDECIDED DIRECTORY IS REDUCED ──────────────────────────────────
 *
 * A directory with no verified decision is reduced (`directoryTrustAllowsRelaxations`, the one trust predicate), and
 * the launch card is shown before any of its content loads: App does not start the controller, which reads the
 * instruction files, `.omega/agents` specs, stored skills and the project config, before the card is answered. The
 * card offers two answers: "Yes" and "Not now, ask me before every step". `p` opens a one-time preview that lists
 * the files and settings by name ({@link directoryTrustPreview}) and decides nothing. A card that is dismissed (Esc,
 * Ctrl-C, a closed window) leaves the directory undecided, which is reduced.
 *
 * ── THE KEYS ─────────────────────────────────────────────────────────────────────────────────────
 *
 * When a key counts is the same for every question of Omega (`consent-gesture.ts`). Here:
 *
 *   - `1` trusts the directory and `2` does not. Enter takes the marked line, "yes" or "no" and Enter the same.
 *   - The answer is kept, at the start and behind `/trust`, except in the home folder. Space makes it count for this chat only, or
 *     keeps it after all; it answers nothing by itself.
 *   - Which answer is marked first is {@link trustCardOpensOn}.
 *   - Esc is "decide later": at launch nothing is decided, held or saved, so the directory stays undecided and the
 *     session runs reduced; on `/trust`, no change.
 *   - Any other text goes to the message line and waits there. With Enter behind it, it was sent: it goes out as soon as the card is
 *     answered, and the card says so.
 */
export interface TrustPromptProps extends WithTheme {
  readonly ceremony: TrustCeremonyModel;
  /** Terminal width — caps the card so it doesn't stretch into a full-width empty band. */
  readonly columns?: number;
  readonly rows?: number;
  readonly onDecide: (choice: TrustPromptChoice) => void;
  /** T4: text typed or pasted while this card is up. The card REPLACES the composer, so without this the sentence the
   *  user was writing is lost. `onStrayErase` is Backspace or Delete: it drops the last character of that same text.
   *  Absent ⇒ stray typing is inert. */
  readonly onStrayInput?: (text: string) => void;
  readonly onStrayErase?: () => void;
  /** What stands in the message line under the card. */
  readonly draft?: () => string;
  /** Enter came behind that text: it is a message that is to go out once the card is answered. */
  readonly onSent?: () => void;
  /** Such a message waits: what stands in the message line was sent. */
  readonly messageWaits?: boolean;
  /** A message that was sent before the question came. It stands nowhere else on the screen, and it says nothing about the message line. */
  readonly waiting?: string | undefined;
  /**
   * `/trust` mid-session: one line saying what applies now. Present ⇒ the card was opened on purpose, its title says
   * so, and Esc keeps what applies. Absent ⇒ the launch card, where Esc is "decide later".
   */
  readonly current?: string;
  /** Clock seam for the remember toggle's arming (ms). Defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * The card replaces a screen that was already taking keys (the first chat screen), and the program is still busy
   * starting. So it waits a little longer ({@link CONSENT_SHORTCUT_ARM_MS}), and only time in which keys were read counts.
   */
  readonly keysWereTaken?: boolean;
  /**
   * "remember" is on when the card opens. The launch card sets it: the same question every day taught people that their
   * answer does not count. `/trust` is about the running session, so there a saved choice changes only when asked.
   */
  readonly keepsAnswer?: boolean;
  /** Why the launch card does not keep the answer by itself, in the place of the "remember" row while that is off. */
  readonly notKept?: string | undefined;
  /** The answer that is marked until the person chooses, from {@link trustCardOpensOn}. Absent ⇒ `trusted`. */
  readonly opensOn?: DirectoryTrustDecision;
  /** `/trust`: the SAVED decision (`savedDirectoryTrustDecision`), which the remember row names. Absent ⇒ none saved. */
  readonly saved?: DirectoryTrustDecision | undefined;
  /**
   * What the folder brings (`buildDirectoryTrustInventory`): its instruction files, skills, MCP servers, hooks and
   * approval settings by name, grouped and counted, wrapped at the card's width. Absent ⇒ the card shows no list.
   * `maxInventoryRows` caps its rows, so a long list cannot push the choices off a short screen.
   */
  readonly inventory?: DirectoryTrustInventory | undefined; readonly maxInventoryRows?: number | undefined;
  /** What a program that this folder starts can reach on this computer. `unread`: not known yet, and until then a yes does not count. */
  readonly reach?: TrustReach | "unread";
  /** Whether the list of what the folder brings is there. While it is read nothing is marked, and no yes counts. `late`: the card says that it could not be read. */
  readonly folder?: "reading" | "read" | "late";
  /** One line more when the folder brings a setting that loosens Omega's questions. */
  readonly loosens?: string | undefined;
  /** The answers, in their order; at least one that trusts and one that does not. */
  readonly answers?: readonly TrustAnswer[];
  /** The `id` of the answer that is marked, where more than one of them trusts. The word "yes" means it as well. Absent ⇒ {@link opensOn}. */
  readonly marks?: string | undefined;
  /** What came into a trusted folder since the yes: it stands before everything else that starts by itself. */
  readonly leftOut?: string | undefined;
}

/** `held`: commands are held in the folder. `asks`: they cannot be held here, so each one asks. `free`: they are neither held nor asked about. */
export type TrustReach = "held" | "asks" | "free";
/** What a yes means, in the words that are true on this computer. */
export const TRUST_MEANS: Readonly<Record<TrustReach, readonly [string, string]>> = {
  held: ["It can then run this project's own tests and scripts without asking.", "They can change files here, read your other files and use the internet."],
  asks: ["Omega then follows this project's own instructions.", "It still asks before it runs a command."],
  free: ["It can then run this project's own tests and scripts without asking.", "They can read and change all your files and use the internet."],
};

/** One line that answers the question. `id` comes back with the choice, for a caller with more than the two answers. */
export interface TrustAnswer {
  readonly words: string;
  readonly decision: DirectoryTrustDecision;
  readonly id?: string;
}
export const TRUST_ANSWERS: readonly TrustAnswer[] = [
  { words: "Yes", decision: "trusted" },
  { words: "Not now, ask me before every step", decision: "reduced" },
];

/** What the card hands back: a decision (saved only when `remember`), or nothing decided (Esc, Ctrl-C, or `wrote`: a message was sent here). */
export type TrustPromptChoice =
  | { readonly kind: "later"; readonly wrote?: true }
  | { readonly kind: "decide"; readonly decision: DirectoryTrustDecision; readonly remember: boolean; readonly id?: string; /** The models.json providers a `trusted` answer covers. */ readonly providers?: readonly ProjectProviderEntry[] };

/** The outcome typing falls back to: the recoverable one. */
const SAFE_TRUST_DECISION: DirectoryTrustDecision = "reduced";

const indexOfAnswer = (answers: readonly TrustAnswer[], decision: DirectoryTrustDecision): number => Math.max(0, answers.findIndex((answer) => answer.decision === decision));
/** The answer with this `id`; one that is not there is the one that trusts nothing. Without an `id` the decision tells. */
const indexOfMarked = (answers: readonly TrustAnswer[], id: string | undefined, decision: DirectoryTrustDecision = "trusted"): number => {
  const at = id === undefined ? -1 : answers.findIndex((answer) => answer.id === id);
  return at >= 0 ? at : indexOfAnswer(answers, id === undefined ? decision : SAFE_TRUST_DECISION);
};

/** The card being opened, and the facts about the directory that decide where it opens (lead rulings 270 and 307). */
export type TrustCard =
  /** The launch card: it opens only on a directory with no verified decision, which is reduced. `mayMarkYes`: `yesMayBeMarked` (trust-answer-kept.ts). */
  | { readonly card: "launch"; readonly isKept: boolean; readonly mayMarkYes: boolean }
  /** The `/trust` card. `saved`: the SAVED decision (`savedDirectoryTrustDecision`); `now`: this session's (`resolveDirectoryTrust`). */
  | { readonly card: "command"; readonly saved: DirectoryTrustDecision | undefined; readonly now: Pick<DirectoryTrustResolution, "chainOk" | "decision"> };

/**
 * The answer that is marked when the question opens. At the start it is Yes only for a folder that brings nothing but files to read, and
 * where the answer is kept: a key that was held or pressed before the card could be read does not count. Everywhere else it is "Not now".
 * `/trust` marks what is in force, so one reflexive Enter behind it widens nothing.
 */
export function trustCardOpensOn(card: TrustCard): DirectoryTrustDecision {
  if (card.card === "launch") return card.isKept && card.mayMarkYes ? "trusted" : SAFE_TRUST_DECISION;
  return card.saved === "reduced" || !trustResolutionAllowsRelaxations(card.now) ? SAFE_TRUST_DECISION : "trusted";
}

/** What the `/trust` card shows on its `now` line, the option it opens on, and the saved decision its remember row names. */
export interface TrustCommandCard {
  readonly current: string;
  readonly opensOn: DirectoryTrustDecision;
  readonly saved: DirectoryTrustDecision | undefined;
}

/** The `/trust` card, read once when `/trust` opens it: what holds now, and the answer it opens on. */
export function trustCommandCard(resolution: DirectoryTrustResolution, saved: DirectoryTrustDecision | undefined): TrustCommandCard {
  const now = !resolution.chainOk ? "Omega cannot read its earlier answers, so it trusts no folder."
    : resolution.decision === undefined ? "Not answered yet, so Omega asks before every step."
    : `Now: ${resolution.decision === "trusted" ? "yes" : "no, Omega asks before every step"}${resolution.inHand === true ? ", for this chat only" : ""}.`;
  return { current: now, opensOn: trustCardOpensOn({ card: "command", saved, now: resolution }), saved };
}

/** Said when text at this card went to the message line. */
export const TRUST_TEXT_KEPT = "your text is kept for your next message";
/** The same line at 60 columns or fewer; it fits the 40-column short card on one row. */
export const TRUST_TEXT_KEPT_COMPACT = "text kept for your next message";
/** The last line of the card while words stand in the message line and no key was meant for the question since. */
export const TRUST_ENTER_SENDS = "Enter sends your message";
/** Said when a number or a word has moved the mark: neither of them answers. */
export const TRUST_ENTER_TAKES = "Press Enter to choose it.";
/** At a start nothing that comes before the question has stood for this long (ms) is for it: people type into the box that was there. */
const START_READABLE_MS = 1_200;
/** Behind the Enter that sent a message, the next one answers the question only after this long (ms). */
const SENT_ENTER_MS = 1_000;
/** A key that came before the card could be read. Fits the 40-column short card on one row. */
export const TRUST_TOO_EARLY = "too early: press it again";
/** What came later is only used after it could be read whole. */
export const TRUST_CAME_LATER_CUT = "Make the window larger to read all of it first.";
/** The same for a key that was typed while the chat was stopped from another window. */
export const TRUST_AFTER_STOP = "the chat was stopped: press it again";
/** The same for an Enter behind an arrow that came too early. */
export const TRUST_ARROW_EARLY = "the arrow was too early: press it again";
/** The same for a key that was held down since before that. */
export const TRUST_KEY_HELD = "let go, then press it again";
const TRUST_NOT_USED: Readonly<Record<KeyNotUsed, string>> = {
  new: TRUST_TOO_EARLY,
  stop: TRUST_AFTER_STOP,
  arrow: TRUST_ARROW_EARLY,
  side: "your text waits: use up and down",
  held: TRUST_KEY_HELD,
  typing: TRUST_TEXT_KEPT,
  text: "Enter answers with what you typed",
  alt: "press the key without Option or Alt"
};

export function TrustPrompt({ theme, ceremony, columns, rows, onDecide, onStrayInput, onStrayErase, draft, onSent, messageWaits = false, waiting, current, now = Date.now, opensOn, saved, inventory, maxInventoryRows, keysWereTaken = false, keepsAnswer = false, notKept, reach = "free", folder: reading = "read", loosens, answers = TRUST_ANSWERS, marks, leftOut }: TrustPromptProps) {
  const [sel, setSel] = useState(() => indexOfMarked(answers, marks, opensOn));
  /**
   * Which option Enter would confirm. A ref: `useInput` closes
   * over React state, so a move and the Enter that follows it inside one commit window would be judged against the
   * PREVIOUS highlight. The state above is the render mirror; this ref is what the decision reads. Both start on the
   * same opening index (the ref keeps the first render's `sel`).
   */
  const selRef = useRef(sel);
  /** Whether a key for the question came. Until then the mark is the card's own, and it follows {@link opensOn}. */
  const touchedRef = useRef(false);
  const [touched, setTouched] = useState(false);
  const touch = (): void => {
    touchedRef.current = true;
    setTouched(true);
  };
  const opening = indexOfMarked(answers, marks, opensOn);
  /** At a start nothing is marked before the folder is read. `/trust` marks what is in force, which is known. */
  const nothingMarked = reading === "reading" && current === undefined && !touched;
  useLayoutEffect(() => {
    if (touchedRef.current || selRef.current === opening) return;
    selRef.current = opening;
    setSel(opening);
  }, [opening]);
  const decisionPending = useRef(false);
  /** The card does not show the folder with the question ({@link TRUST_REFUSED_SMALL}). True until the first layout is measured. */
  const refusedRef = useRef(rows !== undefined);
  /** The window's size in which a row that was added (Remember, the preview) took trust back: until the next key the card says why. */
  const [takenBack, setTakenBack] = useState<string | undefined>(undefined);
  /** What stands on the card. */
  const [line, setLine] = useState("");
  /** A digit that still waits to be alone: its row is marked at once. */
  const [pressed, setPressed] = useState<string | undefined>(undefined);
  const [refusal, setRefusal] = useState<string | undefined>(undefined);
  /** "remember" — a REF for the decision, mirrored in state for the render. */
  const rememberRef = useRef(keepsAnswer);
  const [remember, setRemember] = useState(keepsAnswer);
  /** What the folder brings, while it is shown (names only, read when asked); undefined when it is not. */
  const [preview, setPreview] = useState<readonly string[] | undefined>(undefined);
  /** Whether the line under the answers is marked instead of one of them. A ref too: Enter must never answer from there. */
  const [onShow, setOnShow] = useState(false);
  const onShowRef = useRef(onShow);
  const markShow = (next: boolean): void => {
    onShowRef.current = next;
    setOnShow(next);
  };
  const decide = (choice: TrustPromptChoice): void => {
    if (decisionPending.current) return;
    decisionPending.current = true;
    keys.dropWaiting();
    const providers = choice.kind === "decide" && choice.decision === "trusted" ? providersOnScreen() : []; onDecide(providers.length > 0 ? { ...choice, providers } as TrustPromptChoice : choice);
  };
  /** What an Enter would answer now. */
  const answer = (): string => trustAnswer(selRef.current, rememberRef.current);
  const say = (text: string | undefined): false => {
    setRefusal(text);
    return false;
  };
  /** `remembered` is what the card showed for "remember"; a choice by its own key does not need to be the marked one. */
  const choose = (at: number, remembered: boolean): boolean => {
    const { decision, id } = answers[at] ?? answers[indexOfAnswer(answers, SAFE_TRUST_DECISION)]!;
    if (decision === "trusted" && (reach === "unread" || reading === "reading" || !shownInThisSize())) return say(TRUST_TOO_EARLY);
    if (decision === "trusted" && refusedRef.current) {
      setTakenBack(size); // the card says why
      return false;
    }
    if (decision === "trusted" && id !== marks && !isLeftOutWhole) return say(TRUST_CAME_LATER_CUT);
    // Trust, and an answer the person chose to save, is only what was on the screen.
    if ((decision === "trusted" || (rememberRef.current && !keepsAnswer)) && !remembered) return say(TRUST_TOO_EARLY);
    clock.answered();
    decide({ kind: "decide", decision, remember: rememberRef.current, ...(id !== undefined ? { id } : {}) });
    return true;
  };
  const rememberOnScreen = (): boolean => answerOnScreen()?.endsWith(` ${rememberRef.current}`) === true;
  const mark = (next: number): void => {
    if (answers[next]?.decision === "trusted" && refusedRef.current) {
      // The person wanted trust: the choice that is left is not saved for the next time.
      rememberRef.current = false;
      setRemember(false);
      setTakenBack(size); // Remember may have had the row that trust needs: say why trust was not chosen
      return;
    }
    selRef.current = next;
    setSel(next);
  };
  const keepOrNot = (): false => {
    rememberRef.current = !rememberRef.current;
    setRemember(rememberRef.current);
    return say(undefined);
  };
  const showOrHide = (): false => {
    setPreview((open) => (open === undefined ? directoryTrustPreview(ceremony.directory) : undefined));
    return say(undefined);
  };
  /**
   * Text went to the message line from here, and no key was meant for the question since. The Enter that comes then ends that text: it sends
   * it and answers nothing, whatever is marked.
   */
  const strayed = useRef(false);
  const sentAt = useRef(Number.NEGATIVE_INFINITY);
  /** When an Enter behind a word or a number moved the mark. */
  const markedAt = useRef(Number.NEGATIVE_INFINITY);
  /** The number that moved the mark last: when signs follow it, it was the begin of a sentence ("1. fix the login page"). */
  const lastDigit = useRef("");
  const withDigit = (words: string): string => {
    const digit = lastDigit.current;
    lastDigit.current = "";
    return digit.endsWith(" ") || /^[\p{P}\p{S}\s]/u.test(words) ? digit + words : words;
  };
  /** How long the card had stood unchanged when the Enter was pressed that still waits: a yes pressed too early is none, however late it is taken. */
  const stoodAtEnter = useRef<number | undefined>(undefined);
  /** When the number came that waits to be alone. */
  const digitSince = useRef(Number.NEGATIVE_INFINITY);
  const sent = (): false => {
    strayed.current = false;
    sentAt.current = Date.now();
    if (onSent === undefined) return say(TRUST_TEXT_KEPT);
    onSent();
    return say(undefined);
  };
  const newForMs = (): number => (keysWereTaken ? START_READABLE_MS : QUESTION_NEW_MS);
  const standsForMs = (): number => (keysWereTaken ? clock.readMs() : clock.shownMs());
  /**
   * Who sends a message at the question wants to go on, and said no yes: it goes out, and nothing is decided about the folder. That
   * widens nothing, so it needs no time to read either.
   */
  const send = (): boolean => {
    sent();
    if (onSent === undefined) return false;
    clock.answered();
    decide({ kind: "later", wrote: true });
    return true;
  };
  /** A number or a word only brings the mark to an answer. An Enter that came with it is not the one that takes it. */
  const markAnswer = (at: number, withEnter: boolean): false => {
    strayed.current = false;
    touch();
    markShow(false);
    mark(at);
    markedAt.current = withEnter ? Date.now() : Number.NEGATIVE_INFINITY;
    return say(selRef.current === at ? TRUST_ENTER_TAKES : undefined);
  };
  const onInput = (input: QuestionInput): boolean => {
    if (input.kind !== "message" && input.kind !== "erase") clock.tookKey();
    switch (input.kind) {
      case "line":
        if (keys.pressed() !== undefined && keys.pressed() !== ENTER_KEY) digitSince.current = Date.now();
        // Also a space or Backspace behind an arrow: the person goes on writing.
        if (keys.pressed() === undefined && !lineIsFree()) strayed.current = true;
        if (keys.line !== "") keys.line = withDigit(keys.line);
        setLine(keys.line);
        setPressed(keys.pressed());
        if (keys.pressed() === ENTER_KEY) stoodAtEnter.current = clock.unchangedMs();
        return keys.line.length > 0 || answers[Number(keys.pressed()) - 1] !== undefined ? say(undefined) : false;
      case "message":
        strayed.current = true;
        onStrayInput?.(withDigit(input.text));
        return say(onSent === undefined ? TRUST_TEXT_KEPT : undefined);
      case "erase":
        onStrayErase?.();
        return false;
      case "unused":
        if (input.why === "new" && /^\d$/u.test(input.key)) lastDigit.current = input.key;
        if (input.key === ENTER_KEY && (input.why === "typing" || input.why === "new") && (strayed.current || hasWords())) return send();
        return say(input.key === ENTER_KEY && hasWords() ? TRUST_TEXT_KEPT : TRUST_NOT_USED[input.why]);
      case "esc": {
        const rest = keys.clear();
        if (rest.trim().length > 0) onStrayInput?.(rest);
        clock.answered();
        decide({ kind: "later" });
        return true;
      }
      case "move": {
        strayed.current = false;
        touch();
        say(undefined);
        if (canShow && (onShowRef.current || (input.delta > 0 && selRef.current === answers.length - 1))) {
          markShow(input.delta > 0);
          return false;
        }
        mark(Math.min(Math.max(0, selRef.current + input.delta), answers.length - 1));
        return false;
      }
      case "enter":
        const stood = stoodAtEnter.current ?? Number.POSITIVE_INFINITY;
        stoodAtEnter.current = undefined;
        if (onShowRef.current) return showOrHide();
        if (msSince(sentAt.current) < SENT_ENTER_MS) return say(undefined); // the second Enter of somebody who presses it twice to send
        // Words of the person stand there, and no key was meant for the question: this Enter is for the words.
        if (enterSends()) return send();
        if (msSince(markedAt.current) < SENT_ENTER_MS) return false;
        if (nothingMarked) return say(TRUST_TOO_EARLY);
        if (answers[selRef.current]?.decision === "trusted" && stood < CONSENT_SHORTCUT_ARM_MS) return say(TRUST_TOO_EARLY);
        return choose(selRef.current, answerOnScreen() === answer());
      case "words": {
        // A message that was sent is finished: what stands behind it is an answer again.
        const isAnswer = lineIsFree();
        const said = !isAnswer ? undefined : saysNo(input.text) ? "no" : answerInWords(input.text);
        keys.line = "";
        setLine("");
        // "wait" and "cancel" are Esc in a word: no trust, and nothing is saved.
        if (isAnswer && saysStop(input.text)) {
          clock.answered();
          decide({ kind: "later" });
          return true;
        }
        if (said === "yes") return markAnswer(indexOfMarked(answers, marks, "trusted"), true);
        if (said === "no") return choose(indexOfAnswer(answers, "reduced"), rememberOnScreen());
        onStrayInput?.(input.text);
        return send();
      }
      case "again":
        return false; // only a card that asks for a second Enter gets this, and this one does not
      default:
        strayed.current = false;
        touch();
        setPressed(undefined);
        if (input.key === " ") {
          if (lastDigit.current !== "") lastDigit.current += " "; // "1 " and a rest, then the words
          return keepOrNot();
        }
        if (input.key.toLowerCase() === "p") return showOrHide();
        lastDigit.current = /^\d$/u.test(input.key) ? input.key : "";
        return answers[Number(input.key) - 1] !== undefined ? markAnswer(Number(input.key) - 1, msSince(digitSince.current) < KEY_ALONE_MS - 100) : say(`there is no ${input.key} here`);
    }
  };
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const hasWords = (): boolean => (draftRef.current?.() ?? "").trim().length > 0;
  /**
   * One rule for signs and Enter. While words of the person stand in the message line, every sign is one of theirs ("is this 1") and Enter
   * sends them; only an arrow behind the last sign gives Enter back to the question. On an empty line a number and "yes" move the mark too.
   * So an Enter trusts the folder on an empty line with Yes marked, or behind an arrow, and in no other way.
   */
  const lineIsFree = (): boolean => waitsRef.current || !hasWords();
  const enterSends = (): boolean => onSent !== undefined && (!lineIsFree() || messageWaits || waiting !== undefined) && (strayed.current || !touchedRef.current);
  const waitsRef = useRef(messageWaits);
  waitsRef.current = messageWaits;
  const latest = useRef(onInput);
  latest.current = onInput;
  const stops = useStops();
  const keysRef = useRef<QuestionKeys>(undefined);
  keysRef.current ??= new QuestionKeys({
    shownMs: standsForMs,
    sinceStopMs: stops.sinceStopMs,
    mayHaveStopped: stops.mayHaveStopped,
    newForMs,
    typing: () => clock.typing(),
    typedOn: () => clock.typedOn(),
    begun: () => !lineIsFree(),
    sinceSameKey: () => clock.sinceSameKey(),
    answeredLast: () => lastAnsweringKey(Number.POSITIVE_INFINITY),
    isKey: (key) => lineIsFree() && /^[\dpP ]$/u.test(key),
    on: (input) => latest.current(input)
  });
  const keys = keysRef.current;
  const strayRef = useRef(onStrayInput);
  strayRef.current = onStrayInput;
  useEffect(() => () => {
    const rest = keys.clear();
    if (rest.trim().length > 0) strayRef.current?.(rest);
  }, [keys]);
  useInput((input, inkKey) => {
    const key = asAnswerKey(inkKey, input); // the held key of a split Esc stays Alt+key: it never decides
    if (decisionPending.current) {
      return;
    }
    setTakenBack(undefined);
    // Ctrl-C on the trust check does not decide in silence: the card stays with a word, and a second Ctrl-C exits
    // through the terminal input guard. Esc is the key for "decide later" and "no change".
    if (key.ctrl === true && input === "c") {
      keys.dropWaiting();
      clock.tookKey();
      setRefusal(current !== undefined
        ? "Ctrl+C again leaves · Esc changes nothing"
        : "Ctrl+C again leaves · Esc decides later");
      return;
    }
    keys.press(input, key);
  });

  const width = columns !== undefined ? Math.min(columns, 88) : undefined;
  const short = rows !== undefined && rows <= 17;
  const compact = columns !== undefined && columns <= 60;
  const { escalation } = ceremony;
  const inner = width !== undefined ? (short ? width : width - 4) : undefined;
  const shown = (text: string): string => cardText(text, inner);
  const pressedAt = pressed === undefined || answers[Number(pressed) - 1] === undefined ? undefined : Number(pressed) - 1;
  const shownSel = pressedAt ?? sel;
  const escWord = current !== undefined ? "esc no change" : "esc decide later";
  const texts = [ceremony.directory, escalation.scopeNote, escalation.reason, ...(inventory?.groups.flatMap((entry) => entry.items) ?? []), ...(preview ?? [])];
  const hidden = texts.some((text) => text !== undefined && (hasHiddenApprovalText(text) || hasUnseenText(text)));
  const typedHint = line.trim().length > 0;
  const sendsWords = enterSends();
  const enterWith = onSent !== undefined && !lineIsFree() ? "sends it" : answerInWords(line) === "yes" ? "marks Yes" : onSent === undefined || saysNo(line) || saysStop(line) ? "answers with what you typed" : "sends it";
  const notice = typedHint ? approvalTypedRow(line, Math.max(8, inner ?? 80))
    : compact && refusal === TRUST_TEXT_KEPT ? TRUST_TEXT_KEPT_COMPACT : refusal ?? (waiting === undefined ? undefined : cardLine(`Your message: ${waiting}`, inner));

  const risk = reach === "unread" ? "\n" : TRUST_MEANS[reach].join(short || compact ? " " : "\n");
  const brings = inventory === undefined ? "" : bringsLine(inventory);
  /** What runs by itself or loosens a question once the answer is yes. It has a row on every card that can be answered with yes. */
  const starts = [
    ...(leftOut === undefined ? [] : [leftOut]),
    ...(inventory === undefined ? [] : startsLines(inventory, leftOut === undefined)),
    ...(loosens === undefined ? [] : [loosens]),
    ...(reading === "late" ? ["Omega could not read what this folder brings."] : []),
  ].join(" ");
  /** Whether the line that shows what the folder brings is there: it brings something, and there is room for it. */
  const canShow = !short && (inventory?.total ?? 0) > 0;
  const isOpen = canShow && preview !== undefined;
  const listed = inventory === undefined || short ? undefined : isOpen ? inventory : providersOf(inventory);

  // The parts that can be shortened share the rows that the rest of the card, and what is drawn around it, leave free.
  // The list comes first: a provider that is not on the screen is not approved. A path of any length has a fixed limit.
  const across = inner ?? Infinity;
  const listLines = (most?: number): string[] => listed === undefined ? [] : trustCardInventoryLines(listed, width, compact, most);
  const previewLines = short || preview === undefined || isOpen ? [] : preview.flatMap((line) => wrapOutside(cardText(`  ${line}`, undefined), across).split("\n"));
  const rowsOf = (text: string | undefined): number => text === undefined || text === "" ? 0 : shown(text).split("\n").length;
  const nowText = current !== undefined && !short ? current : "";
  const reasonText = !escalation.escalated || escalation.reason === undefined ? "" : short ? escalation.reason : cardName(`▲ ${escalation.reason}`);
  const warning = hidden ? APPROVAL_HIDDEN_TEXT_WARNING : "";
  const [above, setAbove] = useState(0);
  const room = useRowsLeft(rows === undefined ? undefined : rows - above);
  // Kept between draws: the path is cut again only for another width or another number of rows.
  const path = useMemo(() => pathRowsOf(ceremony.directory, across), [ceremony.directory, across]);
  const allPathRows = Math.min(path.all, TRUST_PATH_ROWS);
  // An answer is kept without a word. Said is only what is not so: that it counts for this chat, or that it is kept after all.
  const rememberText = remember ? (keepsAnswer ? "" : across < 40 ? "Kept for the next time." : "This answer is kept for the next time.")
    : notKept !== undefined && (!short || notKept.length <= across) ? notKept : across < 40 ? "For this chat only." : "This answer counts for this chat only.";
  const rememberRows = short ? 0 : rowsOf(rememberText);
  const shareIn = (noticeRows: number, withRemember: boolean) => shareRows(room.left === undefined ? undefined : room.left - (withRemember ? rememberRows : 0), [
    [noticeRows, noticeRows],
    [0, typedHint ? 1 : rowsOf(notice)], // the typed text is one row, and made safe already: the sign in front of it is ours
    [2, listLines(maxInventoryRows).length],
    [1, allPathRows],
    [1, 1],
    [1, rowsOf(risk)],
    [1, short || reasonText === "" ? 0 : outsideRows(reasonText, across)],
    [1, rowsOf(nowText)],
    [1, rowsOf(warning)],
    [2, previewLines.length],
    [0, Math.min(2, rowsOf(brings))],
    [1, rowsOf(starts)]
  ]);
  const shortWith = (small: boolean, forTrust = true) => shortCardRows(room.left, { small, forTrust, notice: notice !== undefined, wider: reasonText !== "", starts: starts !== "", brings: brings !== "", remember: rememberText !== "", path: allPathRows, risk: rowsOf(risk), warning: rowsOf(warning) });
  const approvable = (share: ReturnType<typeof shareRows>): readonly ProjectProviderEntry[] =>
    share.short || listed === undefined ? [] : trustCardShownProviders(listed, width, compact, share.rows[2]);
  const wanted = inventory?.providers?.length ?? 0;
  const smallIn = (withRemember: boolean): boolean => approvable(shareIn(0, withRemember)).length < wanted || !holdsIn(withRemember, false);
  /** The rows of the path, and whether a part that must be on the screen for a yes has no row. */
  const pathIn = (withRemember: boolean, small: boolean): { readonly rows: number; readonly short: boolean } => {
    if (short) { const { path: most, short: none } = shortWith(small); return { rows: most, short: none }; }
    const wide = shareIn(small ? 1 : 0, withRemember);
    return { rows: wide.rows[3]!, short: wide.short };
  };
  const holdsIn = (withRemember: boolean, small: boolean): boolean => { const most = pathIn(withRemember, small); return !most.short && path.within(most.rows) !== undefined; };
  // The row about "remember" gives way where trust or a provider would have no room for it: the choices say it too.
  const rememberShown = rememberRows === 0 || !smallIn(true) || (smallIn(false) && (holdsIn(true, true) || !holdsIn(false, true)));
  const shareWith = (noticeRows: number) => shareIn(noticeRows, rememberShown);
  const pathWith = (small: boolean) => pathIn(rememberShown, small);
  const holds = (small: boolean): boolean => holdsIn(rememberShown, small);
  const roomy = shareWith(0);
  const tooSmall = approvable(roomy).length < wanted;
  const size = `${columns}x${rows}`;
  const small = tooSmall || takenBack === size || !holds(false);
  const share = small ? shareWith(1) : roomy;
  const drawnProviders = approvable(share);
  const [, noticeRows = 1, listRows = 2, , , riskRows = 1, reasonRows = 1, nowRows = 1, warningRows = 1, previewRows = 2, bringsRows = 1, startsRows = 1] = share.rows;
  /** Whether every word about what came later is on the screen. */
  const isLeftOutWhole = leftOut === undefined || (short ? cardLine(starts, inner) === starts : rowsOf(leftOut) <= startsRows);
  const reason = short || reasonText === "" ? reasonText : textInRows(reasonText, across, reasonRows);
  /** The title, the folder's name (both of its ends at least), the risk or the choices have no row: trust cannot be chosen. */
  const refused = !holds(small) || reason === undefined;
  const shortRows = shortWith(small, !refused);
  const pathRows = short ? shortRows.path : pathWith(small).rows;
  const folder = path.within(pathRows);
  const hint = typedHint
    ? (compact
      ? `Enter ${enterWith.replace("what you typed", "it")} · ${escWord}`
      : `Enter ${enterWith} · Backspace deletes · ${escWord}`)
    : sendsWords ? `${compact ? "Enter sends it" : TRUST_ENTER_SENDS} · ${escWord}` : CHOICE_HINT;
  // Trust waits when the folder is drawn in other rows; the other keys do not.
  const clock = usePromptClock("trust", now, `${pathRows} ${reasonRows} ${reach} ${starts} ${reading} ${opening}`);
  usePaintAtOnce(JSON.stringify([shownSel, onShow, line, remember, refusal, messageWaits, small, refused]));
  const answerOnScreen = usePaintAtOnce(trustAnswer(sel, remember));
  const { stdout } = useStdout();
  /** What the last layout drew, and in which size: the only providers an answer may cover. */
  const drawnRef = useRef<{ readonly providers: readonly ProjectProviderEntry[]; readonly columns: number | undefined; readonly rows: number | undefined }>({ providers: [], columns: stdout?.columns, rows: stdout?.rows });
  /** Whether the card has been readable for long enough in the window's present size to be answered with trust. */
  function shownInThisSize(): boolean {
    return clock.unchangedMs() >= CONSENT_SHORTCUT_ARM_MS;
  }
  useLayoutEffect(() => {
    const nextAbove = rowsAbove(room.card.current);
    const again = room.measure() || nextAbove !== above; // drawn again at once with the rows just measured
    if (nextAbove !== above) setAbove(nextAbove);
    drawnRef.current = { providers: again ? [] : drawnProviders, columns: stdout?.columns, rows: stdout?.rows };
    refusedRef.current = again || refused;
    if (again || !refused || answers[selRef.current]?.decision !== "trusted") return;
    selRef.current = indexOfAnswer(answers, SAFE_TRUST_DECISION);
    setSel(selRef.current);
    setTakenBack(size);
    rememberRef.current = false;
    setRemember(false);
  });
  /** Read at the key press: the window may have been made smaller after the card was drawn, or be about to be drawn again, and then no provider counts as shown. */
  function providersOnScreen(): readonly ProjectProviderEntry[] {
    const windowRows = Math.min(rows ?? Infinity, stdout?.rows ?? Infinity);
    const group = room.card.current?.parentNode;
    const fits = group !== undefined && inFlowBottom(group) + rowsAbove(room.card.current) <= liveRegionRowLimit(windowRows);
    return fits && stdout?.columns === drawnRef.current.columns && stdout?.rows === drawnRef.current.rows && shownInThisSize() ? drawnRef.current.providers : [];
  }
  const directory = folder ?? DOES_NOT_FIT;
  const tooSmallText = refused || takenBack === size
    ? [...(preview !== undefined ? [`${TRUST_REFUSED_SMALL} or close the preview`] : []), ...TRUST_REFUSED_SMALL_ROWS].find((line) => line.length <= across) ?? "Too small"
    : short && shortRows.notice === 0 && notice !== undefined ? notice // no row of its own, and it says why a key did nothing
    : compact ? TRUST_TOO_SMALL_COMPACT : TRUST_TOO_SMALL;
  const smallNotice = <Box ref={room.part(0)}>{small ? <Text color={theme.warn} bold>{cardLine(tooSmallText, inner)}</Text> : null}</Box>;

  const title = [`Do you trust the folder ${cardName(nameOf(ceremony.directory))}?`, "Do you trust the folder?"].find((words) => cardLine(words, inner) === words) ?? "Trust the folder?";
  const marked = (onShow || nothingMarked) && pressedAt === undefined ? -1 : shownSel;
  // Where no row says that the answer is kept, or is not, although nobody expects it, the answer says it itself.
  const kept = rememberText === "" || (short ? shortRows.remember > 0 : rememberShown) ? "" : remember ? ", also next time" : ", this chat only";
  const choices = answers.map(({ words }, i) => (
    <Text key={words} color={theme.text} bold={marked === i} wrap="truncate-end">
      <Text color={theme.accentBright}>{markOf(marked === i)}</Text>
      {`${words}${kept}`}
    </Text>
  ));

  if (short) {
    return (
      <Box ref={room.card} flexDirection="column" {...(width !== undefined ? { width } : {})}>
        <Box ref={room.part(1)}>{shortRows.title > 0 ? <Text bold color={theme.text}>{cardLine(title, inner)}</Text> : null}</Box>
        <Box ref={room.part(2)}><Text color={theme.text}>{directory}</Text></Box>
        <Box ref={room.part(3)}>{shortRows.reason > 0 && reasonText !== "" ? <Text color={theme.warn}>{cardLine(reasonText, inner)}</Text> : null}</Box>
        <Box ref={room.part(4)}>{hidden ? <Text color={theme.warn}>{startInRows(warning, inner, shortRows.warning)}</Text> : null}</Box>
        <Box ref={room.part(5)}>{shortRows.risk > 0 ? <Text color={theme.text}>{startInRows(risk, inner, shortRows.risk)}</Text> : null}</Box>
        <Box ref={room.part(9)}>{shortRows.starts > 0 && starts !== "" ? <Text color={theme.warn}>{cardLine(starts, inner)}</Text> : null}</Box>
        <Box ref={room.part(10)}>{shortRows.brings > 0 && brings !== "" ? <Text color={theme.muted}>{cardLine(brings, inner)}</Text> : null}</Box>
        {choices}
        <Box ref={room.part(6)}>{shortRows.remember > 0 && rememberText !== "" ? <Text color={theme.muted} wrap="truncate-end">{rememberText}</Text> : null}</Box>
        <Box ref={room.part(8)}>{notice !== undefined && shortRows.notice > 0 ? <Text color={theme.warn} wrap="truncate-end">{notice}</Text> : null}</Box>
        {preview && <Text wrap="truncate-end">{cardLine(preview.join(", ") || "It brings nothing.", inner)}</Text>}
        {smallNotice}
        <Box ref={room.part(7)}>{shortRows.keys > 0 ? <Text color={theme.muted} wrap="truncate-end">{hint}</Text> : null}</Box>
      </Box>
    );
  }
  return (
    <Box ref={room.card} flexDirection="column" paddingX={2} marginTop={1} {...(width !== undefined ? { width } : {})}>
      <Text color={theme.text} bold>{cardLine(title, inner)}</Text>
      <Box ref={room.part(1)} flexDirection="column">
        <Text color={theme.text}>{directory}</Text>
        {hidden ? <Text color={theme.warn}>{startInRows(warning, inner, warningRows)}</Text> : null}
        {nowText !== "" ? <Text color={theme.muted}>{startInRows(nowText, inner, nowRows)}</Text> : null}
        <Text color={theme.text}>{reach === "unread" ? risk : startInRows(risk, inner, riskRows)}</Text>
        {starts !== "" ? <Text color={theme.warn}>{startInRows(starts, inner, startsRows)}</Text> : null}
        {reasonText !== "" ? <Text color={theme.warn}>{wrapOutside(reason ?? DOES_NOT_FIT, across)}</Text> : null}
        {brings !== "" && bringsRows > 0 && !isOpen ? <Text color={theme.muted}>{startInRows(brings, inner, bringsRows)}</Text> : null}
        {listLines(listRows).map((line, index) => (
          <Text key={`inventory-${index}`} color={theme.muted}>{line}</Text>
        ))}
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {choices}
        {canShow ? (
          <Text color={theme.text} bold={onShow && marked < 0} wrap="truncate-end">
            <Text color={theme.accentBright}>{markOf(onShow && marked < 0)}</Text>
            {isOpen ? "Hide what the folder brings" : "Show what the folder brings"}
          </Text>
        ) : null}
      </Box>
      {previewLines.length > 0 ? (
        <Box ref={room.part(2)} flexDirection="column">
          {firstRows(previewLines, inner, previewRows).map((line, index) => <Text key={`preview-${index}`} color={theme.muted}>{line}</Text>)}
        </Box>
      ) : null}
      <Box ref={room.part(3)}>{notice !== undefined && noticeRows > 0 ? <Text color={theme.warn}>{typedHint ? notice : startInRows(notice, inner, noticeRows)}</Text> : null}</Box>
      {smallNotice}
      <Box ref={room.part(4)}>{rememberText !== "" && rememberShown ? <Text color={theme.muted}>{startInRows(rememberText, inner, rememberRows)}</Text> : null}</Box>
      <Box marginTop={1}>
        <Text color={theme.muted}>{hint}</Text>
      </Box>
    </Box>
  );
}

/** The folder's own name, the last part of its path. */
function nameOf(directory: string): string {
  return directory.split(/[\\/]/u).filter((part) => part !== "").at(-1) ?? directory;
}

/** The model services that the folder names itself: a yes covers only what stands on the screen, so they are always listed. */
function providersOf(inventory: DirectoryTrustInventory): DirectoryTrustInventory | undefined {
  const groups = inventory.groups.filter(({ kind }) => kind === "models" && (inventory.providers ?? []).length > 0);
  return groups.length === 0 ? undefined : { ...inventory, groups, total: groups.reduce((sum, { items }) => sum + items.length, 0) };
}

/** How the list names the work that is planned in the folder. */
const PLANNED = "scheduled tasks";
/** The groups with the folder's own agent files, and with the settings of its `.omega/chat.config.json`. */
export const AGENTS_LABEL = "agents";
export const SETUP_LABEL = "project settings";

/** What the folder brings besides those, in one sentence; empty when it brings nothing. */
function bringsLine({ groups, providers = [] }: DirectoryTrustInventory): string {
  const parts = [...new Set(groups.flatMap(({ kind, label, items: all }) => {
    const items = all.filter((item) => kind !== "tools" || !item.startsWith(PLANNED)); // startsLines names it
    const [one = ""] = items;
    const many = items.length;
    if (many === 0) return [];
    switch (kind) {
      case "instructions": return [`its own instructions for agents (${one}${many > 1 ? ` and ${many - 1} more` : ""})`];
      case "skills": return [many === 1 ? "a skill" : `${many} skills`];
      case "mcpServers": return [many === 1 ? "a tool server" : `${many} tool servers`];
      case "approvalSettings": return ["saved answers"];
      case "tools": return [label === SETUP_LABEL ? "settings of its own" : label === AGENTS_LABEL ? "agents of its own" : "tools of its own"];
      default: return kind === "models" && providers.length === 0 ? ["a models file of its own"] : [];
    }
  }))];
  return parts.length === 0 ? "" : `It has ${parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`}.`;
}

/** What of it runs by itself once the folder is trusted: hooks, and work that is planned. A hooks file that cannot be read counts too. */
function startsLines({ groups }: DirectoryTrustInventory, isCounted: boolean): string[] {
  const hooks = groups.flatMap(({ kind, items }) => (kind === "hooks" ? items : []));
  const count = hooks.reduce((sum, item) => sum + Number(/\((\d+)\)$/u.exec(item)?.[1] ?? 0), 0);
  const isPlanned = groups.some(({ kind, items }) => kind === "tools" && items.some((item) => item.startsWith(PLANNED)));
  return [
    ...(count > 0 ? (isCounted ? [`This project starts ${count} ${count === 1 ? "program" : "programs"} of its own (.omega/hooks.json).`] : []) : hooks.length > 0 ? ["Omega cannot read this project's .omega/hooks.json."] : []),
    ...(isPlanned ? ["It has planned work that starts by itself."] : []),
  ];
}

/** The last row of a list cut to the card's row budget: how many rows it left out, and where the whole list is. */
export function trustCardInventoryMoreLine(hidden: number): string {
  return `  +${hidden} more ${hidden === 1 ? "row" : "rows"} · omega permissions trust-directory status`;
}

/**
 * The inventory rows of the card: wrapped inside its border and padding (two columns each side), so a long list of
 * names keeps to the card's width. At a compact width the empty groups are dropped and each group keeps to one row,
 * cut with an ellipsis. `maxRows` caps the rows (at least two): the last row then says how many were left out.
 */
export function trustCardInventoryLines(inventory: DirectoryTrustInventory, width: number | undefined, compact: boolean, maxRows?: number): string[] {
  const inner = width !== undefined ? width - 4 : undefined;
  // The card answers "what is in this folder?", not "which six loaders exist?". Keep the total for the heading but
  // omit empty groups at every width; an entirely empty folder falls through to the inventory's one-line notice.
  const visibleInventory = inventory.groups.every((group) => group.items.length > 0)
    ? inventory
    : { ...inventory, groups: inventory.groups.filter((group) => group.items.length > 0) };
  const whole = directoryTrustInventoryLines(visibleInventory, { compact });
  const lines = compact ? whole.map((line) => cardLine(line, inner))
    : whole.flatMap((line, index) => hangingRows(line, inner, index === 0 ? "  " : "    "));
  return firstRows(lines, inner, maxRows);
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import { directoryTrustInventoryLines, printableText, type DirectoryTrustInventory } from "../../directory-trust-inventory.js";
import { projectProviderLine, type ProjectProviderEntry } from "../../../connect/project-provider-boundary.js";

/**
 * The folder's models.json providers whose whole line (address and variables) is on the card. A `trusted` answer
 * confirms only these: one cut at a narrow width or left out for want of rows was not asked about.
 */
export function trustCardShownProviders(inventory: DirectoryTrustInventory, width: number | undefined, compact: boolean, maxRows?: number): readonly ProjectProviderEntry[] {
  const packed = (text: string): string => text.replace(/\s/gu, "");
  const shown = packed(trustCardInventoryLines(inventory, width, compact, maxRows).join(""));
  return (inventory.providers ?? []).filter((entry) => shown.includes(packed(printableText(projectProviderLine(entry)))));
}

/** `text` in rows no terminal draws wider than `width`, with hidden characters written out, as on an approval card. */
function cardText(text: string, width: number | undefined): string {
  const drawn = drawnApprovalText(sanitizeApprovalText(text));
  return width === undefined ? drawn : drawn.split("\n").flatMap((line) => wrapWords(line, width)).join("\n");
}

/** The first of `lines`, at most `maxRows` (at least two): the last row then says how many were left out. */
function firstRows(lines: string[], width: number | undefined, maxRows?: number): string[] {
  const budget = maxRows !== undefined ? Math.max(2, Math.floor(maxRows)) : undefined;
  if (budget === undefined || lines.length <= budget) return lines;
  const kept = lines.slice(0, budget - 1);
  return [...kept, cardLine(trustCardInventoryMoreLine(lines.length - kept.length), width)];
}

/** `text` in at most `most` rows: what does not fit is cut at its end, and an ellipsis says so. */
function startInRows(text: string, width: number | undefined, most: number): string {
  const lines = cardText(text, width).split("\n");
  return lines.length <= most ? lines.join("\n") : [...lines.slice(0, most - 1), cardLine(lines.slice(most - 1).join(" "), width)].join("\n");
}

/** The rows the App draws above the group that holds the card and cannot shorten (its other boxes). */
function rowsAbove(card: DOMElement | null): number {
  const group = card?.parentNode;
  return (group?.parentNode?.childNodes ?? []).reduce((sum, node) =>
    node === group || node.nodeName === "#text" || node.style.position === "absolute" || node.style.flexShrink !== 0 ? sum : sum + measureElement(node).height, 0);
}

/**
 * The rows of the short card's parts. `forTrust`: the title, the folder and the risk have one each, or trust is refused
 * (`short`), and so has what would start by itself. Once it is refused, the title and the risk give way too. The two rows of the choices are always drawn. The card's own keys are the first to be left out.
 * Without a row for Remember, the answers say themselves what differs. A scope `wider` than the folder comes before more of the path.
 */
function shortCardRows(
  left: number | undefined,
  all: { readonly small: boolean; readonly forTrust: boolean; readonly notice: boolean; readonly wider: boolean; readonly starts: boolean; readonly brings: boolean; readonly remember: boolean; readonly path: number; readonly risk: number; readonly warning: number }
) {
  const share = shareRows(left, [
    [1, all.small ? 1 : 0],
    [1, 1],
    [all.forTrust ? 1 : 0, 1],
    [all.forTrust ? 1 : 0, 1],
    [0, all.notice ? 1 : 0],
    [0, all.wider ? 1 : 0],
    [all.forTrust && all.starts ? 1 : 0, all.starts ? 1 : 0],
    [0, all.brings ? 1 : 0],
    [0, all.remember ? 1 : 0],
    [0, Math.min(all.path, 3) - 1], // three rows hold both ends of any name at 24 columns
    [0, all.risk - 1],
    [1, all.warning],
    [0, 1],
    [0, Math.max(0, all.path - 3)]
  ]);
  const [, path = 1, title = 1, risk = 1, notice = 1, wider = 1, starts = 1, brings = 1, remember = 1, morePath = 0, moreRisk = 0, warning = 1, keys = 1, restOfPath = 0] = share.rows;
  return { short: share.short, path: path + morePath + restOfPath, title, risk: risk + moreRisk, notice, reason: wider, starts, brings, remember, warning, keys };
}

/** What an Enter would answer: the marked line, and whether it is remembered. */
function trustAnswer(sel: number, remember: boolean): string {
  return `${sel} ${remember}`;
}

/** An outside name or path on this card: printable (`printableName`), and a space or a blank no terminal shows as one is a code too. */
function cardName(text: string): string {
  return printableName(drawnApprovalText(printableLine(maskForDisplay(text))));
}

/** The rows the folder's path takes whole, and the path within a number of rows (`undefined`: not even its name's two ends fit). */
function pathRowsOf(directory: string, columns: number): { readonly all: number; readonly within: (rows: number) => string | undefined } {
  const cut = new Map<number, string | undefined>();
  return {
    all: outsideRows(cardName(directory), columns),
    within: (rows) => {
      if (!cut.has(rows)) {
        const text = folderInRows(directory, columns, rows, cardName);
        cut.set(rows, text === undefined ? undefined : wrapOutside(text, columns));
      }
      return cut.get(rows);
    }
  };
}

/** Shown while the window cannot hold the title, the folder, the risk and the choices together. Trust cannot be chosen then. */
export const TRUST_REFUSED_SMALL = "Window too small to trust: enlarge it";
/** The same for ever narrower windows: the first that fits is shown. */
const TRUST_REFUSED_SMALL_ROWS = [TRUST_REFUSED_SMALL, "Too small: enlarge it", "Too small to trust"];
/** In place of a path or a reason that the rows cannot hold, with both of its ends, at all. */
const DOES_NOT_FIT = "… (does not fit)";
/** The most rows the folder's path takes, however long it is. */
const TRUST_PATH_ROWS = 8;
/** The answer does not cover a provider that the window cannot show: the card says so. */
export const TRUST_TOO_SMALL = "Window too small to show every provider: one not shown is not approved";
/** The same at 60 columns or fewer. */
export const TRUST_TOO_SMALL_COMPACT = "Window too small for all providers";

/** The same as {@link cardText} on one row: what does not fit is cut, and an ellipsis says so. */
function cardLine(text: string, width: number | undefined): string {
  const line = cardText(text, undefined).replaceAll("\n", " ");
  const fits = width === undefined || wrapWords(line, width).length === 1;
  return fits ? line : `${wrapWords(line, Math.max(1, width - 2))[0]}…`;
}

/** The same with `indent` before each row after the first. */
function hangingRows(text: string, width: number | undefined, indent: string): string[] {
  const drawn = drawnApprovalText(sanitizeApprovalText(text));
  if (width === undefined) return [drawn];
  const first = wrapWords(drawn, width)[0] ?? "";
  const rest = drawn.slice(first.length).trimStart();
  return [first, ...(rest.length > 0 ? wrapWords(rest, Math.max(1, width - indent.length)).map((row) => `${indent}${row}`) : [])];
}

import { CHOICE_HINT, markOf } from "./choice-hint.js";
import { asAnswerKey, lastAnsweringKey } from "../terminal-input-guard.js";
import { KEY_ALONE_MS, msSince } from "../typing-pause.js";
import { approvalTypedRow } from "./approval-card-text.js";
import { folderInRows, outsideRows, printableName, textInRows, wrapOutside } from "../../../consent-text.js";
import { maskForDisplay } from "../../../display-cut.js";
import { printableLine } from "../../terminal-text-sanitizer.js";
import { inFlowBottom } from "../live-region-cap.js";
import { liveRegionRowLimit } from "../live-viewport.js";
import { shareRows, useRowsLeft } from "../trust-card-rows.js"; import { useStops } from "./use-stops.js";

import { Box, Text, measureElement, useInput, useStdout, type DOMElement } from "ink";
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { drawnApprovalText, hasUnseenText, sanitizeApprovalText } from "../../approval-visible-text.js";
import { APPROVAL_HIDDEN_TEXT_WARNING, hasHiddenApprovalText } from "../../terminal-text-sanitizer.js";
import { wrapWords } from "./approval-card-text.js";
import type { WithTheme } from "../types.js";
import type { DirectoryTrustDecision, DirectoryTrustResolution, TrustCeremonyModel } from "../../directory-trust.js";
import { OTHERS_MEMORY } from "../../trust-answer-kept.js";
import { trustResolutionAllowsRelaxations } from "../../directory-trust.js";
import { directoryTrustPreview } from "../../directory-trust-preview.js";
import {
  CONSENT_SHORTCUT_ARM_MS,
  ENTER_KEY,
  KeyParts,
  QUESTION_NEW_MS,
  RIGHT_BEHIND_ANSWER_MS,
  SAME_KEY_AGAIN_MS
} from "../consent-gesture.js";
import {
  hasWordsEnter,
  markedIn,
  NO_KEY_YET,
  pressed,
  readOf,
  saidWith,
  signsOf,
  ALONE_MS,
  enterBehind,
  FIRST_REPEAT_MS,
  type EnterRun,
  type FolderAct,
  type FolderKey,
  type FolderKeys,
  type FolderNow,
  type FolderPart
} from "../folder-question-keys.js";
import {
  COMPACT_UP_TO_COLUMNS,
  ENTER_SAYS,
  folderTitle,
  nextEnterAfterMs,
  saidInOneRow,
  SHORT_UP_TO_ROWS,
  START_READABLE_MS,
  TRUST_AFTER_STOP,
  TRUST_ANSWERS,
  TRUST_ARROWS_ANSWER,
  TRUST_CHOOSE,
  TRUST_ENTER_SENDS,
  TRUST_KEY_HELD,
  TRUST_MEANS,
  TRUST_NOW_PRESS,
  TRUST_SAYS,
  TRUST_TOO_EARLY,
  waitWords,
  type FolderBegun,
  type TrustAnswer,
  type TrustPromptChoice,
  type TrustReach
} from "../folder-question-words.js";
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
 * card offers two answers: "Yes" and "Not now, allow nothing more". `p` opens a one-time preview that lists
 * the files and settings by name ({@link directoryTrustPreview}) and decides nothing. A card that is dismissed (Esc,
 * Ctrl-C, a closed window) leaves the directory undecided, which is reduced.
 *
 * ── THE KEYS ─────────────────────────────────────────────────────────────────────────────────────
 *
 * What a key does stands in five rules in `folder-question-keys.ts`. Here:
 *
 *   - `1` marks Yes and `2` marks Not now; Enter takes what is marked. "yes" and Enter answers too, and so does "no" and Enter.
 *   - The answer is kept, at the start and behind `/trust`, except in the home folder. Space makes it count for this chat only, or
 *     keeps it after all, except where `neverKept`; it answers nothing by itself.
 *   - Which answer is marked first is {@link trustCardOpensOn}.
 *   - Esc is "decide later": at launch nothing is decided, held or saved, so the directory stays undecided and the
 *     session runs reduced; on `/trust`, no change.
 *   - Any other text goes to the message line, which the card shows. Enter sends it, and nothing is decided about the folder.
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
  /** "exit" was written at the question of a start: the person wants to leave, not to start the chat. */
  readonly onLeave?: () => void;
  /** Enter came behind that text: it is a message that is to go out once the card is answered. */
  readonly onSent?: () => void;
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
  /** The question stood on the first screen already: it goes on with what the keys came to there, and its time counts. */
  readonly begun?: FolderBegun | undefined;
  /**
   * "remember" is on when the card opens. The launch card sets it: the same question every day taught people that their
   * answer does not count. `/trust` is about the running session, so there a saved choice changes only when asked.
   */
  readonly keepsAnswer?: boolean;
  /** Why the launch card does not keep the answer by itself, in the place of the "remember" row while that is off. */
  readonly notKept?: string | undefined;
  /** No key keeps the answer here: Space does nothing. */
  readonly neverKept?: boolean;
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
  readonly loosens?: string | undefined; /** The part of it about the folder's own permission mode: all of it is shown, or there is no yes. */ readonly level?: string | undefined;
  /** The folder sets other things than the card shows, so what it brings is to be read again. */
  readonly onSettingsChanged?: (() => void) | undefined;
  /** The answers, in their order; at least one that trusts and one that does not. */
  readonly answers?: readonly TrustAnswer[];
  /** The `id` of the answer that is marked, where more than one of them trusts. The word "yes" means it as well. Absent ⇒ {@link opensOn}. */
  readonly marks?: string | undefined;
  /** What came into a trusted folder since the yes: it stands before everything else that starts by itself. */
  readonly leftOut?: string | undefined;
}

export { TRUST_MEANS, type TrustReach };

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
    : resolution.decision === undefined ? "Not answered yet. Omega asks before it does more than read, unless you have allowed it."
    : `Now: ${resolution.decision === "trusted" ? "yes" : "no"}${resolution.inHand === true ? ", for this chat only" : ""}.${resolution.decision === "trusted" ? "" : " Omega asks before it does more than read, unless you have allowed it."}`;
  return { current: now, opensOn: trustCardOpensOn({ card: "command", saved, now: resolution }), saved };
}

/** Said when text at this card went to the message line. */
export const TRUST_TEXT_KEPT = "your text is kept for your next message";
/** The same line at 60 columns or fewer; it fits the 40-column short card on one row. */
export const TRUST_TEXT_KEPT_COMPACT = "text kept for your next message";
/** What came later is only used after it could be read whole. */
export const TRUST_CAME_LATER_CUT = "Make the window larger to read all of it first.";
/** A yes that came after the folder's settings changed: the card shows the new ones first. Fits the short card. */
export const TRUST_SETTINGS_CHANGED = "The folder sets something else now: read again";
/** The same in fewer words, for a window where the end of the sentence would be cut: the end says what to do. */
const TRUST_NARROW: Readonly<Record<string, string>> = {
  [TRUST_KEY_HELD]: "Let go, then press Enter once",
  [TRUST_SAYS["pasted-words"]("")]: "part of a paste: press Enter again",
  [TRUST_SETTINGS_CHANGED]: "The folder has changed: read again",
  [OTHERS_MEMORY]: "Its memory may not be yours.",
};
const wholeIn = (words: string | undefined, width: number | undefined): string | undefined =>
  words !== undefined && width !== undefined && words.length > width ? (TRUST_NARROW[words] ?? words) : words;
/** Keys that come this soon (ms) after a stop were typed at the shell. */
const AFTER_STOP_MS = 300;
/** The signal of a stop comes at most this long (ms) behind the keys typed meanwhile. */
const STOP_SIGNAL_MS = 500;

/** Keys that waited while the program was busy are read within this time (ms), and nobody knows when they were pressed. */
const KEYS_FRESH_MS = 150;

export { TRUST_AFTER_STOP, TRUST_ANSWERS, TRUST_CHOOSE, TRUST_ENTER_SENDS, TRUST_ENTER_TAKES, TRUST_KEY_HELD, TRUST_TOO_EARLY } from "../folder-question-words.js";
export type { TrustAnswer, TrustPromptChoice } from "../folder-question-words.js";

export function TrustPrompt({ theme, ceremony, columns, rows, onDecide, onStrayInput, onStrayErase, draft, onLeave, onSent, waiting, current, now = Date.now, opensOn, saved, inventory: found, maxInventoryRows, keysWereTaken = false, begun, keepsAnswer = false, notKept, neverKept = false, reach = "free", folder: reading = "read", loosens, level, onSettingsChanged, answers = TRUST_ANSWERS, marks, leftOut }: TrustPromptProps) {
  const opening = indexOfMarked(answers, marks, opensOn);
  /** At a start nothing is marked before the folder is read. `/trust` marks what is in force, which is known. */
  const own = reading === "reading" && current === undefined ? undefined : opening;
  /** What the keys have come to (folder-question-keys.ts). A ref for the next key, which can come before the next draw. */
  const keysRef = useRef<FolderKeys>(begun?.keys ?? NO_KEY_YET);
  const [keys, drawKeys] = useState(keysRef.current);
  const decisionPending = useRef(false);
  /** The card does not show the folder with the question ({@link TRUST_REFUSED_SMALL}). True until the first layout is measured. */
  const refusedRef = useRef(rows !== undefined);
  /** The window's size in which a row that was added (Remember, the preview) took trust back: until the next key the card says why. */
  const [takenBack, setTakenBack] = useState<string | undefined>(undefined);
  const [refusal, setRefusal] = useState<string | undefined>(begun?.says);
  /** What the folder sets for a chat in it, read when the card opens and again before a yes. The card names it at any size it can be trusted in. */
  const [settings, setSettings] = useState(() => projectPermissionSettings(ceremony.directory));
  /** "remember" — a REF for the decision, mirrored in state for the render. */
  const rememberRef = useRef(keepsAnswer);
  const [remember, setRemember] = useState(keepsAnswer);
  /** What the folder brings, while it is shown (names only, read when asked); undefined when it is not. */
  const [preview, setPreview] = useState<readonly string[] | undefined>(undefined);
  /** What a question without a message line got typed. */
  const ownLine = useRef("");
  const words = (): string => (draftRef.current === undefined ? ownLine.current : draftRef.current());
  const decide = (choice: TrustPromptChoice): void => {
    if (decisionPending.current) return;
    decisionPending.current = true;
    clearTimeout(waiter.current);
    clearTimeout(stopWaiter.current);
    const providers = choice.kind === "decide" && choice.decision === "trusted" ? providersOnScreen() : []; onDecide(providers.length > 0 ? { ...choice, providers } as TrustPromptChoice : choice);
  };
  const say = (text: string | undefined): void => setRefusal(text);
  /** `remembered`: the card showed what the answer is and how long it counts. An answer that was named need not be the marked one there. */
  const choose = (at: number, remembered: boolean): void => {
    const { decision, id } = answers[at] ?? answers[indexOfAnswer(answers, SAFE_TRUST_DECISION)]!;
    if (decision === "trusted" && (reach === "unread" || reading === "reading" || !shownInThisSize())) return say(TRUST_TOO_EARLY);
    if (decision === "trusted" && refusedRef.current) return setTakenBack(size); // the card says why
    if (decision === "trusted" && id !== marks && !isLeftOutWhole) return say(TRUST_CAME_LATER_CUT);
    // Trust, and an answer the person chose to save, is only what was on the screen.
    if ((decision === "trusted" || (rememberRef.current && !keepsAnswer)) && !remembered) return say(TRUST_TOO_EARLY);
    if (decision === "trusted" && permissionSettingsChanged(settings, ceremony.directory)) {
      setSettings(projectPermissionSettings(ceremony.directory));
      setPreview(directoryTrustPreview(ceremony.directory)); // the list opens, so what is new can be read
      onSettingsChanged?.();
      return say(TRUST_SETTINGS_CHANGED);
    }
    clock.answered();
    decide({ kind: "decide", decision, remember: rememberRef.current, ...(id !== undefined ? { id } : {}) });
  };
  const rememberOnScreen = (): boolean => answerOnScreen()?.endsWith(` ${rememberRef.current}`) === true;
  const keep = (next: boolean): void => {
    rememberRef.current = next;
    setRemember(next);
  };
  const showOrHide = (): void => {
    setPreview((open) => (open === undefined ? directoryTrustPreview(ceremony.directory) : undefined));
    say(undefined);
  };
  const newForMs = (): number => (keysWereTaken ? START_READABLE_MS : QUESTION_NEW_MS);
  const standsForMs = (): number => (keysWereTaken ? clock.readMs() : clock.shownMs());
  /** What a yes means stands only here, not on the first screen, so its time begins here. A no counts by the time of both. */
  const standsForNoMs = (): number => begun === undefined ? standsForMs() : begun.hasStood !== true && clock.readMs() < KEYS_FRESH_MS ? 0 : msSince(begun.since, now());
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const stops = useStops();
  /** Whether a yes counts by the time in which its words have stood. */
  const isReadable = (): boolean => (standsForMs() >= newForMs() || stoodForMs() >= START_READABLE_MS) && reading !== "reading" && reach !== "unread";
  const facts = (part: FolderPart): FolderNow => ({
    ...seen,
    now: now(),
    words: words(),
    yes: indexOfMarked(answers, marks, "trusted"),
    hasSpace: !neverKept,
    hasStood: standsForNoMs() >= newForMs(),
    // Nobody knows when a key was pressed that waited while the chat was drawn: for a yes in words that moment counts.
    hasStoodForWords: (begun === undefined || clock.readMs() >= KEYS_FRESH_MS) && standsForNoMs() >= WORDS_AFTER_MS,
    isSettled: shownInThisSize(),
    isReadable: isReadable(),
    isSecondPress: part.kind === "enter" && isSecondEnter(),
    isFromShell: stops.sinceStopMs() < AFTER_STOP_MS,
  });
  /** Enter is held down, or it gave the answer to the question before this one. */
  const isSecondEnter = (): boolean => {
    const shown = clock.shownMs();
    return enterRun.current === "held" || enterRun.current === "maybe" || (shown < SAME_KEY_AGAIN_MS && lastAnsweringKey(shown + RIGHT_BEHIND_ANSWER_MS) === ENTER_KEY);
  };
  /** A key came right behind a standstill. The word that the chat was stopped can still come: then it was typed at the shell. */
  const unsure = useRef<{ readonly before: FolderKeys; readonly then?: () => void }>(undefined);
  const waitForStop = (before: FolderKeys, key: FolderKey): void => {
    unsure.current = { before: unsure.current?.before ?? before };
    clearTimeout(stopWaiter.current);
    stopWaiter.current = setTimeout(() => {
      const waited = unsure.current;
      unsure.current = undefined;
      if (waited !== undefined && stops.sinceStopMs() <= STOP_SIGNAL_MS + AFTER_STOP_MS) latest.current({ kind: "stopped", before: waited.before, key });
      else waited?.then?.();
    }, STOP_SIGNAL_MS);
  };
  const stopWaiter = useRef<ReturnType<typeof setTimeout>>(undefined);
  const whenSure = (act: () => void): void => {
    if (unsure.current === undefined) act();
    else unsure.current = { ...unsure.current, then: act };
  };
  /** At a start an Enter from before the question can still be held down, so it is one that came too early. `/trust` marks what is in force. */
  const enterRun = useRef<EnterRun | undefined>(begun?.enterRun ?? (current === undefined ? "early" : undefined));
  /** Since the last Enter on the first screen. */
  const sinceEnterThere = (): number => (begun?.enterAt === undefined ? Number.POSITIVE_INFINITY : msSince(begun.enterAt, now()));
  const entersInRead = useRef(0);
  const followEnter = (): void => {
    entersInRead.current += 1;
    const same = clock.sinceSameKey();
    const since = same === undefined ? sinceEnterThere() : Math.min(same, FIRST_REPEAT_MS);
    const isRead = isReadable() && shownInThisSize();
    enterRun.current = enterBehind(enterRun.current, entersInRead.current > 1 ? 0 : since, isRead);
  };
  /** A "p", or such an Enter, that waits to be alone. */
  const waiter = useRef<ReturnType<typeof setTimeout>>(undefined);
  const latest = useRef<(part: FolderPart) => void>(() => {});
  /** An Enter that took the yes on the first screen. It counts here if the question says the same, and any key before that takes it back. */
  const takenThere = useRef(begun?.isYes === true);
  /** An Enter behind one that did nothing is waiting whether it stays alone. */
  const isAlone = useRef(false);
  const press = (part: FolderPart): void => {
    takenThere.current = false;
    isAlone.current = false;
    if (part.kind !== "alone") clearTimeout(waiter.current);
    if (part.kind === "enter") followEnter();
    const at = facts(part);
    if (part.kind !== "alone" && part.kind !== "stopped" && !at.isFromShell && stops.mayHaveStopped()) waitForStop(keysRef.current, part);
    const step = pressed(keysRef.current, part, at);
    const isYes = (state: FolderKeys): boolean => state.chosen !== undefined && at.answers[state.chosen] === true;
    let next = step.keys;
    if (refusedRef.current && isYes(next) && next.chosen !== keysRef.current.chosen) {
      // The window has no room for a yes: the choice that is left is not saved for the next time.
      next = { ...next, chosen: indexOfAnswer(answers, SAFE_TRUST_DECISION), isNamed: false };
      keep(false);
      setTakenBack(size);
    }
    if (step.acts.some((act) => act.do === "write")) clock.typedOn();
    else if (part.kind !== "erase") clock.tookKey();
    keysRef.current = next;
    drawKeys({ ...next }); // drawn again also when only the words changed
    for (const act of step.acts) run(act);
  };
  latest.current = press;
  const run = (act: FolderAct): void => {
    switch (act.do) {
      case "write":
        ownLine.current += act.text;
        return onStrayInput?.(act.text);
      case "erase":
        ownLine.current = signsOf(ownLine.current).slice(0, -act.signs).join("");
        for (let sign = 0; sign < act.signs; sign += 1) onStrayErase?.();
        return;
      case "send":
        if (onSent === undefined) return say(TRUST_TEXT_KEPT);
        // Who sends a message at the question wants to go on, and said no yes: it goes out, and nothing is decided about the folder.
        return whenSure(() => {
          onSent();
          clock.answered();
          decide({ kind: "later", wrote: true });
        });
      case "later":
        clock.answered();
        return decide({ kind: "later" });
      case "leave":
        return onLeave?.();
      case "answer": {
        const answer = (): void => choose(act.at, act.isNamed ? rememberOnScreen() : answerOnScreen() === trustAnswer(act.at, rememberRef.current));
        const give = (): void => (answers[act.at]?.decision === "trusted" ? whenSure(answer) : answer());
        if (enterRun.current !== "again") return give();
        isAlone.current = true;
        say(undefined);
        waiter.current = setTimeout(() => setImmediate(() => {
          if (!isAlone.current || decisionPending.current) return;
          isAlone.current = false;
          give();
          drawAgain();
        }), ALONE_MS);
        return;
      }
      case "show":
        return showOrHide();
      case "space":
        return keep(!rememberRef.current);
      case "wait":
        waiter.current = setTimeout(() => setImmediate(() => latest.current({ kind: "alone" })), KEY_ALONE_MS);
        return;
      case "say":
        return say(act.what === undefined ? undefined : TRUST_SAYS[act.what](act.key ?? ""));
    }
  };
  useEffect(() => () => [waiter, stopWaiter].forEach(({ current: timer }) => clearTimeout(timer)), []);
  const parts = useRef<KeyParts>(undefined);
  parts.current ??= new KeyParts();
  useInput((input, inkKey) => {
    const key = asAnswerKey(inkKey, input); // the held key of a split Esc stays Alt+key: it never decides
    if (decisionPending.current) return;
    setTakenBack(undefined);
    // Ctrl-C on the trust check does not decide in silence: the card stays with a word, and a second Ctrl-C exits
    // through the terminal input guard. Esc is the key for "decide later" and "no change".
    if (key.ctrl === true && input === "c") {
      latest.current({ kind: "other" });
      clearTimeout(waiter.current);
      clock.tookKey();
      return say(current !== undefined ? "Ctrl+C again leaves · Esc changes nothing" : "Ctrl+C again leaves · Esc decides later");
    }
    entersInRead.current = 0;
    for (const part of readOf(parts.current!, input, key, words().trim() !== "")) {
      if (decisionPending.current) return;
      latest.current(part);
    }
  });

  const compact = columns !== undefined && columns <= COMPACT_UP_TO_COLUMNS;
  const { escalation } = ceremony;
  // The list names the settings that a yes covers now, also after they changed under the open card.
  const inventory = found !== undefined ? withPermissionSettings(found, settings) : undefined;
  // The level is in `loosens`, in a person's words.
  const others = (settings?.items ?? []).filter((item) => loosens === undefined || !item.startsWith("permissionMode "));
  const names = others.length === 0 ? "" : settingsLine(others);
  /** What runs by itself, loosens a question or counts in this chat once the answer is yes. It has a row on every card that can be answered with yes. */
  const startsWith = (sets: string): string => [
    ...(leftOut === undefined ? [] : [leftOut]),
    ...(inventory === undefined ? [] : startsLines(inventory, leftOut === undefined)),
    ...(loosens === undefined ? [] : [loosens]),
    ...(sets === "" ? [] : [sets]),
    ...(reading === "late" ? ["Omega could not read what this folder brings."] : []),
  ].join(" ");
  const rowsWide = (text: string): number => cardText(text, columns === undefined ? undefined : folderWordsWidth(columns, false)).split("\n").length;
  /** What the names of the settings, and two rows of the list, need more than the sentence in their place: with less the card is drawn short and names them itself. */
  const openRows = names === "" ? 0 : rowsWide(startsWith(names)) - rowsWide(startsWith(TRUST_CHANGES_RULES)) + 2;
  /** There, and with the folder's own level, all of what a yes means has its rows too: so many more than the two of a wide window. */
  const meansMore = names === "" && level === undefined ? 0 : Math.max(0, ...Object.values(TRUST_MEANS).map((means) => rowsWide(means.join(compact ? " " : "\n")) - 2));
  const short = rows !== undefined && rows <= SHORT_UP_TO_ROWS + openRows + meansMore;
  const inner = columns !== undefined ? folderWordsWidth(columns, short) : undefined;
  /** The list of what the folder brings counts two columns beside its words. */
  const width = inner !== undefined ? inner + 4 : undefined;
  const shown = (text: string): string => cardText(text, inner);
  const escWord = "Esc back";
  const texts = [ceremony.directory, escalation.scopeNote, escalation.reason, ...(inventory?.groups.flatMap((entry) => entry.items) ?? []), ...(preview ?? [])];
  const hidden = texts.some((text) => text !== undefined && (hasHiddenApprovalText(text) || hasUnseenText(text)));
  /** Whether the line that shows what the folder brings is there: it brings something, and there is room for it. */
  const canShow = !short && (inventory?.total ?? 0) > 0;
  const canLeave = onLeave !== undefined && current === undefined;
  const trusts = answers.map(({ decision }) => decision === "trusted");
  const line = words();
  const seen = { answers: trusts, own, canShow, canLeave, words: line, isWaiting: waiting !== undefined };
  const hasLine = line.trim() !== "";
  const sendsWords = hasWordsEnter(keys, seen);
  const sel = markedIn(keys, seen);
  const said = saidWith(keys, seen);
  const enterSays = said === undefined ? (compact ? "Enter sends it" : TRUST_ENTER_SENDS) : ENTER_SAYS[said];
  /** The last Enter did nothing: said in the row of the keys, so nothing moves. A low window has no such row, and there it takes one as every notice does. */
  const wasForNothing = refusal === TRUST_TOO_EARLY || refusal === TRUST_KEY_HELD;
  const hasKeysRow = useRef(true);
  const says = refusal === TRUST_CHOOSE || (wasForNothing && (!short || hasKeysRow.current)) ? undefined : compact && refusal === TRUST_TEXT_KEPT ? TRUST_TEXT_KEPT_COMPACT : short ? wholeIn(refusal, inner) : refusal;
  const isUnmarked = !sendsWords && sel === undefined && keys.isOwnGone;
  const shownLine = hasLine ? wordsToShow(line) : undefined;
  const notice = hasLine ? (shownLine === undefined ? cardLine(KEY_NOT_SHOWN, inner) : approvalTypedRow(shownLine + (/\s$/u.test(line) ? " " : ""), Math.max(8, inner ?? 80))) : isUnmarked ? saidInOneRow(says, true, (row) => !short && !compact && row.length <= (inner ?? Infinity)) : says ?? (waiting === undefined ? undefined : cutToRow(`Your message: ${wordsToShow(waiting) ?? "••••••"}`, inner));

  const meansOf = (one: TrustReach): string => TRUST_MEANS[one].join(short || compact ? " " : "\n");
  /** Until it is known what a yes means, its words have the rows that the longest of them need, and keep them: nothing moves then. The first screen has as many. */
  const keepsRows = useRef(reach === "unread" || begun !== undefined).current;
  const meansRows = keepsRows ? Math.max(...(["held", "asks", "free"] as const).map((one) => shown(meansOf(one)).split("\n").length)) : 2;
  const means = reach === "unread" ? "" : meansOf(reach);
  const risk = keepsRows || reach === "unread" ? means + "\n".repeat(Math.max(0, meansRows - shown(means).split("\n").length)) : means;
  const brings = inventory === undefined ? "" : bringsLine(inventory);
  const isOpen = canShow && preview !== undefined;
  const sets = names === "" ? "" : canShow && !isOpen ? TRUST_CHANGES_RULES : names;
  const starts = startsWith(sets);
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
    : notKept !== undefined && (!short || notKept.length <= across) ? notKept : across < 40 ? "For this chat only."
    : `This answer counts for this chat only.${keepsAnswer && across >= 54 ? " Space keeps it." : ""}`; // Space has set it
  const rememberRows = short ? 0 : rowsOf(rememberText);
  /** What is cut was not shown: with settings named, all of that text has its rows, and with the level all that says what it does; and then also what a yes means. Or there is no yes. */
  const isHeld = current !== undefined && opensOn === "trusted"; // the yes holds already: `/trust` gives nothing then, and nothing has to be whole for it
  const leastStarts = isHeld ? 1 : sets === "" ? fewestRows(starts, level, inner) : rowsOf(starts), leastRisk = isHeld || (level === undefined && sets === "") ? 1 : rowsOf(reach === "unread" ? risk : risk.trimEnd());
  /** The same for the open list: where the names have no room in it, no yes counts on the closed card either. */
  const opensWhole = (noticeRows: number, withRemember: boolean): boolean => names === "" || isOpen || isHeld || !shareIn(noticeRows, withRemember, true).short;
  const shareIn = (noticeRows: number, withRemember: boolean, open = false, forTrust = true) => shareRows(room.left === undefined ? undefined : room.left - (withRemember ? rememberRows : 0), [
    [noticeRows, noticeRows],
    [0, hasLine ? 1 : rowsOf(notice)], // the typed text is one row, and made safe already: the sign in front of it is ours
    [2, open ? 2 : listLines(maxInventoryRows).length],
    [1, allPathRows],
    [1, 1],
    [forTrust ? leastRisk : 1, rowsOf(risk)],
    [1, short || reasonText === "" ? 0 : outsideRows(reasonText, across)],
    [1, rowsOf(nowText)],
    [1, rowsOf(warning)],
    [2, previewLines.length],
    [0, Math.min(2, rowsOf(brings))],
    open ? [rowsOf(startsWith(names)), rowsOf(startsWith(names))] : [forTrust ? leastStarts : 1, rowsOf(starts)]
  ]);
  /** So many rows of the path show whose folder it is. What a yes means has its rows before the path gets more. */
  const pathLeast = [1, 2, 3].find((most) => path.within(most) !== undefined) ?? 3;
  const shortWith = (small: boolean, forTrust = true) => shortCardRows(room.left, { small, forTrust, notice: notice !== undefined, wider: reasonText !== "", starts: starts === "" ? 0 : forTrust ? leastStarts : 1, riskLeast: forTrust ? leastRisk : 1, brings: brings !== "", remember: rememberText !== "", path: allPathRows, pathLeast, risk: rowsOf(risk), warning: rowsOf(warning) });
  const approvable = (share: ReturnType<typeof shareRows>): readonly ProjectProviderEntry[] =>
    share.short || listed === undefined ? [] : trustCardShownProviders(listed, width, compact, share.rows[2]);
  const wanted = inventory?.providers?.length ?? 0;
  const smallIn = (withRemember: boolean): boolean => approvable(shareIn(0, withRemember)).length < wanted || !holdsIn(withRemember, false);
  /** The rows of the path, and whether a part that must be on the screen for a yes has no row. */
  const pathIn = (withRemember: boolean, small: boolean): { readonly rows: number; readonly short: boolean } => {
    if (short) { const { path: most, short: none } = shortWith(small); return { rows: most, short: none }; }
    const wide = shareIn(small ? 1 : 0, withRemember);
    return { rows: wide.rows[3]!, short: wide.short || !opensWhole(small ? 1 : 0, withRemember) };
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
  const share = !small ? roomy : holds(true) ? shareWith(1) : shareIn(1, rememberShown, false, false); // no yes counts: the rows it needed are given back, so that the card fits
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
  // The words have the row above, so what a key did stands here.
  // A message that waits is not on the line, so nothing shows how the question itself is answered: this row says it where it has room.
  const sendsHint = `${enterSays} · ${escWord}`, answersHint = `${TRUST_ARROWS_ANSWER} · ${sendsHint}`;
  const enterHint = sendsWords ? (!hasLine && cardLine(answersHint, inner) === answersHint ? answersHint : sendsHint) : isUnmarked ? escWord : wasForNothing && cardLine(TRUST_NOW_PRESS, inner) === TRUST_NOW_PRESS ? TRUST_NOW_PRESS : CHOICE_HINT;
  const bothHints = `${says} · ${enterHint}`; // what Enter does stands there always, the other where it has room
  const readyHint = hasLine && says !== undefined && cardLine(bothHints, inner) === bothHints ? bothHints : enterHint;
  // Other settings make it another question. Trust waits when the folder is drawn in other rows; the other keys do not.
  const layout = `${pathRows} ${reasonRows} ${reach} ${starts} ${reading} ${opening}`;
  const asks = `trust ${settings?.holds}`;
  const clock = usePromptClock(asks, now, layout, true);
  /** The first screen had the same words in the same window, and nothing has changed here since: the person has read them already. */
  const layoutAtFirst = useRef(asks + layout);
  const isPlain = [starts, reasonText, nowText, warning, rememberText].every((text) => text === "") && !small && !refused && listLines().length === 0;
  const isWhole = riskRows >= rowsOf(risk) && bringsRows >= rowsOf(brings);
  const stood = isPlain && isWhole && asks + layout === layoutAtFirst.current && begun?.stood?.size === size && begun.stood.words === `${means}\n${brings}` ? begun.stood : undefined;
  /** For how long, once the keys that waited while the chat was drawn are read: nobody knows when those were pressed. */
  const stoodForMs = (): number => (stood === undefined || !(stood.isRead || clock.readMs() >= KEYS_FRESH_MS) ? Number.NEGATIVE_INFINITY : msSince(stood.since, now()));
  /** No Enter answers yet: the card is too new, the folder is still read, or an Enter came too early a moment ago. */
  const isEarly = sendsWords ? (said === "yes" || said === "mark") && !isReadable() : waitMs() > 0 || takenThere.current || isAlone.current;
  const wasPressed = isEarly && wasForNothing && !sendsWords, isHeldDown = refusal === TRUST_KEY_HELD && nextEnterInMs() > 0;
  const isStarting = (reading === "reading" || reach === "unread") && !(sel !== undefined && trusts[sel] === false);
  const wait = isHeldDown ? TRUST_KEY_HELD : waitWords(takenThere.current ? "taken" : isStarting ? "starting" : "soon", wasPressed), waitHint = `${wait} · ${escWord}`;
  const hint = !isEarly && !isHeldDown ? readyHint : cardLine(waitHint, inner) === waitHint ? waitHint : cardLine(wait, inner);
  const hintColor = wasPressed || isHeldDown || hint === TRUST_NOW_PRESS ? rolesOf(theme).waits : rolesOf(theme).dim;
  /** The notice of the short card, in a row of its own. */
  const shortNotice = wasForNothing && notice === refusal ? cardLine(isEarly || isHeldDown ? wait : TRUST_NOW_PRESS, inner) : notice;
  usePaintAtOnce(JSON.stringify([sel, line, remember, refusal, small, refused, hint, isEarly]));
  const answerOnScreen = usePaintAtOnce(trustAnswer(sel, remember));
  const { stdout } = useStdout();
  /** What the last layout drew, and in which size: the only providers an answer may cover. */
  const drawnRef = useRef<{ readonly providers: readonly ProjectProviderEntry[]; readonly columns: number | undefined; readonly rows: number | undefined }>({ providers: [], columns: stdout?.columns, rows: stdout?.rows });
  /** Whether the card has been readable for long enough in the window's present size to be answered with trust. */
  function shownInThisSize(): boolean {
    return clock.unchangedMs() >= CONSENT_SHORTCUT_ARM_MS || stoodForMs() >= START_READABLE_MS;
  }
  /** How long that takes after an Enter that did nothing, by the clock that `followEnter` goes by. */
  function nextEnterInMs(): number {
    return wasForNothing ? nextEnterAfterMs(enterRun.current) - (clock.sinceEnter() ?? sinceEnterThere()) : 0;
  }
  /** How long until an Enter on the marked answer counts. */
  function waitMs(): number {
    if (sel !== undefined && trusts[sel] === false) return Math.max(newForMs() - standsForNoMs(), ENTER_AGAIN_MS - msSince(keysRef.current.enterAt, now()), nextEnterInMs());
    if (reading === "reading" || reach === "unread") return Infinity;
    const asNew = Math.max(newForMs() - standsForMs(), CONSENT_SHORTCUT_ARM_MS - clock.unchangedMs());
    const asRead = stood === undefined ? Infinity : Math.max(stood.isRead ? 0 : KEYS_FRESH_MS - clock.readMs(), START_READABLE_MS - msSince(stood.since, now()));
    return Math.max(Math.min(asNew, asRead), ENTER_AGAIN_MS - msSince(keysRef.current.enterAt, now()), nextEnterInMs());
  }
  const [, drawAgain] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    // The first picture can still change when its rows have been measured. It is drawn again by then.
    if (!takenThere.current || !(clock.readMs() >= (stood === undefined ? KEYS_FRESH_MS : 0))) return;
    if (enterRun.current === "again" && msSince(begun?.enterAt ?? 0, now()) < ALONE_MS) return;
    takenThere.current = false;
    enterRun.current = "first"; // it has stayed alone by now, and does not wait for that once more
    if (stoodForMs() >= START_READABLE_MS) run({ do: "answer", at: indexOfMarked(answers, marks, "trusted"), isNamed: false });
    drawAgain();
  });
  useEffect(() => {
    const wait = waitMs(), isUnknown = reading === "reading" || reach === "unread";
    if (!isEarly || (wait === Infinity && isUnknown && stood === undefined && !takenThere.current)) return; // then the card is drawn again by itself
    const timer = setTimeout(drawAgain, wait === Infinity ? 20 : Math.min(Math.max(20, wait), 200));
    return () => clearTimeout(timer);
  });
  useLayoutEffect(() => {
    const nextAbove = rowsAbove(room.card.current);
    const again = room.measure() || nextAbove !== above; // drawn again at once with the rows just measured
    if (nextAbove !== above) setAbove(nextAbove);
    drawnRef.current = { providers: again ? [] : drawnProviders, columns: stdout?.columns, rows: stdout?.rows };
    hasKeysRow.current = !short || shortRows.keys > 0;
    refusedRef.current = again || refused;
    if (again || !refused || sel === undefined || answers[sel]?.decision !== "trusted") return;
    keysRef.current = { ...keysRef.current, chosen: indexOfAnswer(answers, SAFE_TRUST_DECISION), isNamed: false };
    drawKeys(keysRef.current);
    setTakenBack(size);
    keep(false);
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
    : short && shortRows.notice === 0 && shortNotice !== undefined ? shortNotice // no row of its own, and it says why a key did nothing
    : compact ? TRUST_TOO_SMALL_COMPACT : TRUST_TOO_SMALL;
  const smallNotice = <Box ref={room.part(0)}>{small ? <Text color={rolesOf(theme).waits} bold>{cardLine(tooSmallText, inner)}</Text> : null}</Box>;

  const title = folderTitle(cardName(nameOf(ceremony.directory)), (words) => cardLine(words, inner) === words);
  // While Enter is for the words, nothing is marked: the mark says what Enter chooses.
  const marked = sendsWords ? undefined : sel;
  const isShowMarked = marked === answers.length;
  // Where no row says that the answer is kept, or is not, although nobody expects it, the answer says it itself.
  const kept = rememberText === "" || (short ? shortRows.remember > 0 : rememberShown) ? "" : remember ? ", also next time" : ", this chat only";
  const choice = (words: string, isMarked: boolean) => <QuestionChoice key={words} theme={theme} words={words} isMarked={isMarked} isQuiet={isEarly} />;
  const choices = answers.map(({ words }, i) => choice(`${words}${kept}`, marked === i));
  const roles = rolesOf(theme);
  const noticeColor = hasLine ? roles.bright : roles.waits;

  if (short) {
    return (
      <Box ref={room.card} flexDirection="column">
        <FolderCard theme={theme} columns={columns} isShort>
          <Box ref={room.part(1)}>{shortRows.title > 0 ? <Text bold color={roles.waits}>{cardLine(title, inner)}</Text> : null}</Box>
          <Box ref={room.part(2)}><Text color={roles.text}>{directory}</Text></Box>
          <Box ref={room.part(3)}>{shortRows.reason > 0 && reasonText !== "" ? <Text color={roles.waits}>{cardLine(reasonText, inner)}</Text> : null}</Box>
          <Box ref={room.part(4)}>{hidden ? <Text color={roles.waits}>{startInRows(warning, inner, shortRows.warning)}</Text> : null}</Box>
          <Box ref={room.part(5)}>{shortRows.risk > 0 ? <Text color={roles.text}>{startInRows(risk, inner, shortRows.risk)}</Text> : null}</Box>
          <Box ref={room.part(9)}>{shortRows.starts > 0 && starts !== "" ? <Text color={roles.waits}>{startInRows(shortRows.starts === 1 ? (wholeIn(starts, inner) ?? starts) : starts, inner, shortRows.starts)}</Text> : null}</Box>
          <Box ref={room.part(10)}>{shortRows.brings > 0 && brings !== "" ? <Text color={roles.muted}>{cardLine(wholeIn(brings, inner) ?? brings, inner)}</Text> : null}</Box>
          {choices}
          <Box ref={room.part(6)}>{shortRows.remember > 0 && rememberText !== "" ? <Text color={roles.muted} wrap="truncate-end">{rememberText}</Text> : null}</Box>
          <Box ref={room.part(8)}>{notice !== undefined && shortRows.notice > 0 ? <Text color={noticeColor} wrap="truncate-end">{shortNotice}</Text> : null}</Box>
          {preview && <Text wrap="truncate-end" color={roles.text}>{cardLine(preview.join(", ") || "It brings nothing.", inner)}</Text>}
          {smallNotice}
          <Box ref={room.part(7)}>{shortRows.keys > 0 ? <Text color={hintColor} wrap="truncate-end">{hint}</Text> : null}</Box>
        </FolderCard>
      </Box>
    );
  }
  return (
    <Box ref={room.card} flexDirection="column" marginTop={1}>
      <FolderCard theme={theme} columns={columns} rows={rows} title={cardLine(title, inner)}>
        <Box ref={room.part(1)} flexDirection="column" marginTop={questionAir(theme, rows)}>
          <Text color={roles.muted}>{directory}</Text>
          {hidden ? <Text color={roles.waits}>{startInRows(warning, inner, warningRows)}</Text> : null}
          {nowText !== "" ? <Text color={roles.muted}>{startInRows(nowText, inner, nowRows)}</Text> : null}
          <Text color={roles.text}>{reach === "unread" ? risk : startInRows(risk, inner, riskRows)}</Text>
          {starts !== "" ? <Text color={roles.waits}>{startInRows(startsRows === 1 ? (wholeIn(starts, inner) ?? starts) : starts, inner, startsRows)}</Text> : null}
          {reasonText !== "" ? <Text color={roles.waits}>{wrapOutside(reason ?? DOES_NOT_FIT, across)}</Text> : null}
          {brings !== "" && bringsRows > 0 && !isOpen ? <Text color={roles.muted}>{startInRows(bringsRows === 1 ? (wholeIn(brings, inner) ?? brings) : brings, inner, bringsRows)}</Text> : null}
          {/* The first screen could not know whether this row is needed, so it stays free: nothing moves when the folder has been read. */}
          {begun !== undefined && [starts, reasonText, brings].every((text) => text === "") ? <Text> </Text> : null}
          {listLines(listRows).map((line, index) => (
            <Text key={`inventory-${index}`} color={roles.muted}>{line}</Text>
          ))}
        </Box>
        <Box flexDirection="column" marginTop={1}>
          <Answers theme={theme}>
            {choices}
            {canShow ? (
              choice(isOpen ? "Hide what the folder brings" : TRUST_SHOW, isShowMarked)
            ) : begun !== undefined ? <Text> </Text> : null}
          </Answers>
        </Box>
        {previewLines.length > 0 ? (
          <Box ref={room.part(2)} flexDirection="column">
            {firstRows(previewLines, inner, previewRows).map((line, index) => <Text key={`preview-${index}`} color={roles.muted}>{line}</Text>)}
          </Box>
        ) : null}
        <Box ref={room.part(3)}>{notice !== undefined && noticeRows > 0 ? <Text color={noticeColor}>{hasLine ? notice : startInRows(notice, inner, noticeRows)}</Text> : null}</Box>
        {smallNotice}
        <Box ref={room.part(4)}>{rememberText !== "" && rememberShown ? <Text color={roles.muted}>{startInRows(rememberText, inner, rememberRows)}</Text> : null}</Box>
        <Box marginTop={1}>
          <Text color={hintColor}>{hint}</Text>
        </Box>
      </FolderCard>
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

/**
 * What the question says between the path and the answers, a row each, for a folder that brings nothing but files to read. The first
 * screen shows it as soon as it is known. Undefined where a yes means more: then only the whole question says it.
 */
export function plainWords(reach: TrustReach, { inventory, mayMarkYes, loosens }: { readonly inventory?: DirectoryTrustInventory | undefined; readonly mayMarkYes: boolean; readonly loosens?: string | undefined }): readonly string[] | undefined {
  if (inventory === undefined || !mayMarkYes || loosens !== undefined) return undefined;
  const words = [...TRUST_MEANS[reach], bringsLine(inventory)];
  return words.some((row) => hasHiddenApprovalText(row) || hasUnseenText(row)) ? undefined : words;
}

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
      case "approvalSettings": {
        const saved = items.filter((item) => item.startsWith("approval rules"));
        return [...(saved.length < many ? ["settings of its own"] : []), ...(saved.length > 0 ? ["saved answers"] : [])];
      }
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

const TRUST_SHOW = "Show what the folder brings";
/** The folder has settings for the chats in it: which ones is behind {@link TRUST_SHOW}. */
export const TRUST_CHANGES_RULES = "This folder also changes what Omega may do.";

/** The same by name, for a card that has no room to show them. */
function settingsLine(items: readonly string[]): string {
  const names = (all: readonly string[]): string => all.map((item) => item.replace(/ \(.*$/u, "")).join(", ");
  const [set, unread] = [items.filter((item) => !item.startsWith(NOT_READ)), items.filter((item) => item.startsWith(NOT_READ))];
  return [...(set.length > 0 ? [`It also sets: ${names(set)}.`] : []), ...(unread.length > 0 ? [`${names(unread)}.`] : [])].join(" ");
}
const NOT_READ = "Omega could not read ";

/** The last row of a list cut to the card's row budget: how many rows it left out, and where the whole list is. */
export function trustCardInventoryMoreLine(hidden: number): string {
  return `  +${hidden} more ${hidden === 1 ? "row" : "rows"} · omega permissions trust-directory status`;
}

/**
 * The inventory rows of the card: wrapped inside its border and padding (two columns each side), so a long list of
 * names keeps to the card's width. At a compact width the empty groups are dropped and each group keeps to one row,
 * cut with an ellipsis, except a group that is to be wrapped. `maxRows` caps the rows (at least two): the last row then says how many were left out.
 */
export function trustCardInventoryLines(inventory: DirectoryTrustInventory, width: number | undefined, compact: boolean, maxRows?: number): string[] {
  const inner = width !== undefined ? width - 4 : undefined;
  // The card answers "what is in this folder?", not "which six loaders exist?". Keep the total for the heading but
  // omit empty groups at every width; an entirely empty folder falls through to the inventory's one-line notice.
  const visibleInventory = inventory.groups.every((group) => group.items.length > 0)
    ? inventory
    : { ...inventory, groups: inventory.groups.filter((group) => group.items.length > 0) };
  const whole = directoryTrustInventoryLines(visibleInventory, { compact });
  // The heading, then a line for each group.
  const lines = whole.flatMap((line, index) => compact && visibleInventory.groups[index - 1]?.wrapped !== true
    ? [cardLine(line, inner)] : hangingRows(line, inner, index === 0 ? "  " : "    "));
  return firstRows(lines, inner, maxRows);
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import { directoryTrustInventoryLines, printableText, withPermissionSettings, type DirectoryTrustInventory } from "../../directory-trust-inventory.js";
import { permissionSettingsChanged, projectPermissionSettings } from "../../directory-trust-permissions.js";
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
  const all = cardText(text, width).split("\n"), lines = all.length <= most ? all : cardText(text.trimEnd(), width).split("\n"); // empty rows at its end are the first to go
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
 * (`short`), and what would start by itself or count in this chat has all of its rows (`starts`), as the risk has then (`riskLeast`). Once it is refused, the title and the risk give way too. The two rows of the choices are always drawn. The card's own keys are the first to be left out.
 * Without a row for Remember, the answers say themselves what differs. A scope `wider` than the folder comes before more of the path.
 */
function shortCardRows(
  left: number | undefined,
  all: { readonly small: boolean; readonly forTrust: boolean; readonly notice: boolean; readonly wider: boolean; readonly starts: number; readonly riskLeast: number; readonly pathLeast: number; readonly brings: boolean; readonly remember: boolean; readonly path: number; readonly risk: number; readonly warning: number }
) {
  const share = shareRows(left, [
    [1, all.small ? 1 : 0],
    [1, 1],
    [all.forTrust ? 1 : 0, 1],
    [all.forTrust ? all.riskLeast : 0, all.riskLeast],
    [0, all.notice ? 1 : 0],
    [0, all.wider ? 1 : 0],
    [all.forTrust ? all.starts : 0, all.starts],
    [0, all.brings ? 1 : 0],
    [0, all.remember ? 1 : 0],
    [0, Math.min(all.path, all.pathLeast) - 1], // three rows hold both ends of any name at 24 columns
    [0, all.risk - all.riskLeast],
    [0, Math.max(0, Math.min(all.path, 3) - all.pathLeast)],
    [1, all.warning],
    [0, 1],
    [0, Math.max(0, all.path - 3)]
  ]);
  const [, path = 1, title = 1, risk = 1, notice = 1, wider = 1, starts = 1, brings = 1, remember = 1, morePath = 0, moreRisk = 0, thirdOfPath = 0, warning = 1, keys = 1, restOfPath = 0] = share.rows;
  return { short: share.short, path: path + morePath + thirdOfPath + restOfPath, title, risk: risk + moreRisk, notice, reason: wider, starts, brings, remember, warning, keys };
}

/** What an Enter would answer: the marked line, and whether it is remembered. */
function trustAnswer(sel: number | undefined, remember: boolean): string {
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

/** The fewest rows in which `text`, cut at its end, still shows all of `part`. */
function fewestRows(text: string, part: string | undefined, width: number | undefined): number {
  const [most, words] = [cardText(text, width).split("\n").length, part === undefined ? "" : cardText(part, undefined)];
  let rows = 1;
  while (rows < most && !startInRows(text, width, rows).replaceAll("\n", " ").includes(words)) rows += 1;
  return rows;
}

/** The same for words of the person, cut where the row ends: a text without blanks shows its beginning too. */
function cutToRow(text: string, width: number | undefined): string {
  const line = cardText(text, undefined).replaceAll("\n", " ");
  const [row = ""] = width === undefined ? [line] : wrapOutside(line, width - 1).split("\n");
  return row === line ? line : `${row.trimEnd()}…`;
}

/** The same with `indent` before each row after the first. */
function hangingRows(text: string, width: number | undefined, indent: string): string[] {
  const drawn = drawnApprovalText(sanitizeApprovalText(text));
  if (width === undefined) return [drawn];
  const first = wrapWords(drawn, width)[0] ?? "";
  const rest = drawn.slice(first.length).trimStart();
  return [first, ...(rest.length > 0 ? wrapWords(rest, Math.max(1, width - indent.length)).map((row) => `${indent}${row}`) : [])];
}

import { CHOICE_HINT } from "./choice-hint.js";
import { FolderCard, folderWordsWidth, questionAir, QuestionChoice } from "../folder-question-frame.js"; import { Answers } from "./surface/QuestionCard.js";
import { rolesOf } from "../theme.js";
import { asAnswerKey, lastAnsweringKey } from "../terminal-input-guard.js";
import { KEY_NOT_SHOWN, wordsToShow } from "../open-field.js";
import { KEY_ALONE_MS, msSince } from "../typing-pause.js";
import { ENTER_AGAIN_MS, WORDS_AFTER_MS } from "../folder-question-keys.js";
import { approvalTypedRow } from "./approval-card-text.js";
import { folderInRows, outsideRows, printableName, textInRows, wrapOutside } from "../../../consent-text.js";
import { maskForDisplay } from "../../../display-cut.js";
import { printableLine } from "../../terminal-text-sanitizer.js";
import { inFlowBottom } from "../live-region-cap.js";
import { liveRegionRowLimit } from "../live-viewport.js";
import { shareRows, useRowsLeft } from "../trust-card-rows.js"; import { useStops } from "./use-stops.js";

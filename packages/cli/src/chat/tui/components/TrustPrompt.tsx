import { Box, Text, measureElement, useInput, useStdout, type DOMElement } from "ink";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { drawnApprovalText, hasUnseenText, sanitizeApprovalText } from "../../approval-visible-text.js";
import { APPROVAL_HIDDEN_TEXT_WARNING, hasHiddenApprovalText } from "../../terminal-text-sanitizer.js";
import { wrapWords } from "./approval-card-text.js";
import type { WithTheme } from "../types.js";
import type { DirectoryTrustDecision, DirectoryTrustResolution, TrustCeremonyModel } from "../../directory-trust.js";
import { describeDirectoryTrustNow, trustResolutionAllowsRelaxations } from "../../directory-trust.js";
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
 * card offers two decision rows: "trust this directory" and "run reduced". `p` opens a one-time preview that lists
 * the files and settings by name ({@link directoryTrustPreview}) and decides nothing. A card that is dismissed (Esc,
 * Ctrl-C, a closed window) leaves the directory undecided, which is reduced.
 *
 * ── THE KEYS ─────────────────────────────────────────────────────────────────────────────────────
 *
 * When a key counts is the same for every question of Omega (`consent-gesture.ts`). Here:
 *
 *   - `1` trusts the directory and `2` runs reduced. Enter takes the marked row, "yes" or "no" and Enter the same.
 *   - On the launch card the answer is kept for this directory unless "remember" is switched off; on `/trust` it is for
 *     this session unless "remember" is switched on. Space switches it, and it saves nothing by itself.
 *   - Where the card opens is {@link trustCardOpensOn} (lead rulings 270 and 307): on "run reduced" wherever this
 *     session runs reduced, so one reflexive Enter on it cannot widen anything.
 *   - Esc is "decide later": at launch nothing is decided, held or saved, so the directory stays undecided and the
 *     session runs reduced; on `/trust`, no change.
 *   - Any other text goes to the message line and waits there for the next message; nothing on this card sends it.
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
  /** What the card's keys do now, so the footer row under the card ({@link trustCardFooterKeysForWidth}) says the same. */
  readonly onKeyState?: (state: TrustCardKeyState) => void;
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
  /** The option the card opens on, from {@link trustCardOpensOn} (lead rulings 270, 307), read once. Absent ⇒ `trusted`. */
  readonly opensOn?: DirectoryTrustDecision;
  /** `/trust`: the SAVED decision (`savedDirectoryTrustDecision`), which the remember row names. Absent ⇒ none saved. */
  readonly saved?: DirectoryTrustDecision | undefined;
  /**
   * What the folder brings (`buildDirectoryTrustInventory`): its instruction files, skills, MCP servers, hooks and
   * approval settings by name, grouped and counted, wrapped at the card's width. Absent ⇒ the card shows no list.
   * `maxInventoryRows` caps its rows, so a long list cannot push the choices off a short screen.
   */
  readonly inventory?: DirectoryTrustInventory | undefined; readonly maxInventoryRows?: number | undefined;
}

/** What the card hands back: a decision (saved only when `remember`), or nothing decided (Esc, Ctrl-C). */
export type TrustPromptChoice =
  | { readonly kind: "later" }
  | { readonly kind: "decide"; readonly decision: DirectoryTrustDecision; readonly remember: boolean; /** The models.json providers a `trusted` answer covers. */ readonly providers?: readonly ProjectProviderEntry[] };

/**
 * The two decision rows in menu order. Preview is deliberately not a row: `p` opens it without competing with the
 * safe choice, so the card can stay a standard two-choice confirmation while keeping the preview reachable.
 */
export const TRUST_OPTIONS: readonly DirectoryTrustDecision[] = ["trusted", "reduced"] as const;

/** A decision row on the card. The read-only preview is opened with `p` and is not a decision. */
export type TrustCardOption = DirectoryTrustDecision;

/** The outcome typing falls back to: the recoverable one. */
const SAFE_TRUST_DECISION: DirectoryTrustDecision = "reduced";

export const TRUST_LABELS: Record<TrustCardOption, string> = {
  trusted: "trust this directory",
  reduced: "run reduced"
};

/** Plain-language gloss for the highlighted option. */
export const TRUST_OPTION_GLOSS: Record<TrustCardOption, string> = {
  trusted: "its AGENTS.md and saved approvals apply",
  reduced: "its AGENTS.md stays out, commands and pages ask first"
};

/** Index the card opens on: `opensOn` (from {@link trustCardOpensOn}), `trusted` when absent. */
export function trustDefaultIndex(opensOn: DirectoryTrustDecision = "trusted"): number {
  return TRUST_OPTIONS.indexOf(opensOn);
}

/** The card being opened, and the facts about the directory that decide where it opens (lead rulings 270 and 307). */
export type TrustCard =
  /** The launch card: it opens only on a directory with no verified decision, which is reduced. */
  | { readonly card: "launch" }
  /** The `/trust` card. `saved`: the SAVED decision (`savedDirectoryTrustDecision`); `now`: this session's (`resolveDirectoryTrust`). */
  | { readonly card: "command"; readonly saved: DirectoryTrustDecision | undefined; readonly now: Pick<DirectoryTrustResolution, "chainOk" | "decision"> };

/**
 * Lead rulings 270 and 307 — the option a trust card opens on. `reduced` wherever this session runs reduced (the
 * trust predicate, {@link trustResolutionAllowsRelaxations}, is false: undecided, decided `reduced`, or a log that
 * fails verification), so one reflexive Enter (a double Enter after `/trust`) keeps it reduced. That is every launch
 * card, since the launch card only opens on a directory with no verified decision. The `/trust` card also opens on
 * `reduced` over a SAVED `reduced`. `trusted` only for `/trust` in a trusted session with nothing saved `reduced`.
 */
export function trustCardOpensOn(card: TrustCard): DirectoryTrustDecision {
  const enterOnTrustWouldWiden = card.card === "command" ? card.saved === "reduced" || !trustResolutionAllowsRelaxations(card.now) : true;
  return enterOnTrustWouldWiden ? SAFE_TRUST_DECISION : "trusted";
}

/** What the `/trust` card shows on its `now` line, the option it opens on, and the saved decision its remember row names. */
export interface TrustCommandCard {
  readonly current: string;
  readonly opensOn: DirectoryTrustDecision;
  readonly saved: DirectoryTrustDecision | undefined;
}

/**
 * The `/trust` card, read once when `/trust` opens it: its `now` line (`describeDirectoryTrustNow`), its opening
 * ({@link trustCardOpensOn}, from `saved` and this session's `resolution`) and `saved`, which the remember row names.
 */
export function trustCommandCard(resolution: DirectoryTrustResolution, saved: DirectoryTrustDecision | undefined): TrustCommandCard {
  return { current: describeDirectoryTrustNow(resolution, saved), opensOn: trustCardOpensOn({ card: "command", saved, now: resolution }), saved };
}

/** Index of `reduced`. */
export function trustSafeIndex(): number {
  return TRUST_OPTIONS.indexOf(SAFE_TRUST_DECISION);
}

/** The "remember" row in the card's current state. `saved` (`/trust`): what the next launch uses, with remember off. */
export function trustRememberLine(state: { readonly remember: boolean; readonly saved?: DirectoryTrustDecision | undefined }, compact = false): string {
  if (state.remember) {
    return compact
      ? "[x] remember (space) · saved, /trust changes it"
      : "[x] remember (space) — saved with a receipt; /trust changes it later";
  }
  const nextLaunch = state.saved === undefined ? "asked again next launch" : `next launch: saved ${state.saved}`;
  return compact
    ? "[ ] remember (space) · off: this session only"
    : `[ ] remember (space) — off: this session only; ${nextLaunch}`;
}

/** Said when text at this card went to the message line. */
export const TRUST_TEXT_KEPT = "your text is kept for your next message; this still waits";
/** The same line at 60 columns or fewer; it fits the 40-column short card on one row. */
export const TRUST_TEXT_KEPT_COMPACT = "text kept for your next message";
/** A key that came before the card could be read. Fits the 40-column short card on one row. */
export const TRUST_TOO_EARLY = "too early: press it again";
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
  held: TRUST_KEY_HELD,
  typing: TRUST_TEXT_KEPT,
  text: "Enter answers with what you typed",
  alt: "press the key without Option or Alt"
};

export function TrustPrompt({ theme, ceremony, columns, rows, onDecide, onStrayInput, onStrayErase, draft, onKeyState, current, now = Date.now, opensOn, saved, inventory, maxInventoryRows, keysWereTaken = false, keepsAnswer = false, notKept }: TrustPromptProps) {
  const [sel, setSel] = useState(() => trustDefaultIndex(opensOn));
  /**
   * Which option Enter would confirm. A ref: `useInput` closes
   * over React state, so a move and the Enter that follows it inside one commit window would be judged against the
   * PREVIOUS highlight. The state above is the render mirror; this ref is what the decision reads. Both start on the
   * same opening index (the ref keeps the first render's `sel`).
   */
  const selRef = useRef(sel);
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
  /** The one-time preview's lines while it is open (names only, read when asked); undefined when closed. */
  const [preview, setPreview] = useState<readonly string[] | undefined>(undefined);
  useEffect(() => () => onKeyState?.("ready"), [onKeyState]); // off screen (answered, or a tool approval took its place): the next card starts fresh, so the footer must too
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
  const choose = (decision: DirectoryTrustDecision, remembered: boolean): boolean => {
    if (decision === "trusted" && !shownInThisSize()) return say(TRUST_TOO_EARLY);
    if (decision === "trusted" && refusedRef.current) {
      setTakenBack(size); // the card says why
      return false;
    }
    // Trust, and an answer the person chose to save, is only what was on the screen.
    if ((decision === "trusted" || (rememberRef.current && !keepsAnswer)) && !remembered) return say(TRUST_TOO_EARLY);
    clock.answered();
    decide({ kind: "decide", decision, remember: rememberRef.current });
    return true;
  };
  const rememberOnScreen = (): boolean => answerOnScreen()?.endsWith(` ${rememberRef.current}`) === true;
  const mark = (next: number): void => {
    if (TRUST_OPTIONS[next] === "trusted" && refusedRef.current) {
      // The person wanted trust: the choice that is left is not saved for the next time.
      rememberRef.current = false;
      setRemember(false);
      setTakenBack(size); // Remember may have had the row that trust needs: say why trust was not chosen
      return;
    }
    selRef.current = next;
    setSel(next);
  };
  const onInput = (input: QuestionInput): boolean => {
    if (input.kind !== "message" && input.kind !== "erase") clock.tookKey();
    switch (input.kind) {
      case "line":
        setLine(keys.line);
        setPressed(keys.pressed());
        if (keys.pressed() === "1" || keys.pressed() === "2") {
          onKeyState?.("ready");
          return say(keyArrivedNotice(keys.pressed()!, compact ? (keys.pressed() === "1" ? "trust" : "reduced") : trustRowLabel(TRUST_OPTIONS[Number(keys.pressed()) - 1]!, rememberRef.current), columns));
        }
        onKeyState?.(keys.line.trim().length > 0 ? "typed" : "ready");
        return keys.line.length > 0 ? say(undefined) : false;
      case "message":
        onStrayInput?.(input.text);
        return say(TRUST_TEXT_KEPT);
      case "erase":
        onStrayErase?.();
        return false;
      case "unused":
        return say(input.key === ENTER_KEY && (draftRef.current?.() ?? "").trim().length > 0 ? TRUST_TEXT_KEPT : TRUST_NOT_USED[input.why]);
      case "esc": {
        const rest = keys.clear();
        if (rest.trim().length > 0) onStrayInput?.(rest);
        clock.answered();
        decide({ kind: "later" });
        return true;
      }
      case "move":
        say(undefined);
        mark(Math.min(Math.max(0, selRef.current + input.delta), TRUST_OPTIONS.length - 1));
        return false;
      case "enter":
        return choose(TRUST_OPTIONS[selRef.current] ?? SAFE_TRUST_DECISION, answerOnScreen() === answer());
      case "words": {
        const begun = draftRef.current?.() ?? "";
        const isAnswer = begun.trim().length === 0;
        const said = !isAnswer ? undefined : saysNo(input.text) ? "no" : answerInWords(input.text);
        keys.line = "";
        setLine("");
        onKeyState?.("ready");
        // "wait" and "cancel" are Esc in a word: no trust, and nothing is saved.
        if (isAnswer && saysStop(input.text)) {
          clock.answered();
          decide({ kind: "later" });
          return true;
        }
        if (said !== undefined) return choose(said === "yes" ? "trusted" : "reduced", rememberOnScreen());
        onStrayInput?.(input.text);
        return say(TRUST_TEXT_KEPT);
      }
      case "again":
        return false; // only a card that asks for a second Enter gets this, and this one does not
      default:
        setPressed(undefined);
        if (input.key === " ") {
          rememberRef.current = !rememberRef.current;
          setRemember(rememberRef.current);
          return say(undefined);
        }
        if (input.key.toLowerCase() === "p") {
          setPreview((open) => (open === undefined ? directoryTrustPreview(ceremony.directory) : undefined));
          return say(undefined);
        }
        return input.key === "1" || input.key === "2"
          ? choose(TRUST_OPTIONS[Number(input.key) - 1]!, rememberOnScreen())
          : say(`there is no ${input.key} here`);
    }
  };
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const latest = useRef(onInput);
  latest.current = onInput;
  const stops = useStops();
  const keysRef = useRef<QuestionKeys>(undefined);
  keysRef.current ??= new QuestionKeys({
    shownMs: () => (keysWereTaken ? clock.readMs() : clock.shownMs()),
    sinceStopMs: stops.sinceStopMs,
    mayHaveStopped: stops.mayHaveStopped,
    newForMs: () => (keysWereTaken ? CONSENT_SHORTCUT_ARM_MS : QUESTION_NEW_MS),
    typing: () => clock.typing(),
    typedOn: () => clock.typedOn(),
    begun: () => (draftRef.current?.() ?? "").trim().length > 0,
    sinceSameKey: () => clock.sinceSameKey(),
    answeredLast: () => lastAnsweringKey(Number.POSITIVE_INFINITY),
    isKey: (key) => /^[\dpP ]$/u.test(key),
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
        ? "press Ctrl-C again to exit · esc leaves trust unchanged"
        : "press Ctrl-C again to exit · esc decides later");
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
  const shownSel = pressed === "1" || pressed === "2" ? Number(pressed) - 1 : sel;
  const selected = TRUST_OPTIONS[Math.min(shownSel, TRUST_OPTIONS.length - 1)] ?? SAFE_TRUST_DECISION;
  const escWord = current !== undefined ? "esc no change" : "esc decide later";
  const texts = [ceremony.directory, current, escalation.scopeNote, escalation.reason, ...(inventory?.groups.flatMap((entry) => entry.items) ?? []), ...(preview ?? [])];
  const hidden = texts.some((text) => text !== undefined && (hasHiddenApprovalText(text) || hasUnseenText(text)));
  const typedHint = line.trim().length > 0;
  const notice = typedHint ? approvalTypedRow(line, Math.max(8, inner ?? 80))
    : compact && refusal === TRUST_TEXT_KEPT ? TRUST_TEXT_KEPT_COMPACT : refusal;

  const actionHint = compact
    ? "Enter · ↑↓ · p preview · space"
    : "Enter confirm · ↑↓ move · p preview · space remember";
  const choiceHint = `${trustKeysLine(selected, compact)} · p preview · space remember`;
  const risk = compact
    ? "Files here can steer the model."
    : "Omega can read, edit and run files here. Only trust folders you know.";

  // The parts that can be shortened share the rows that the rest of the card, and what is drawn around it, leave free.
  // The list comes first: a provider that is not on the screen is not approved. A path of any length has a fixed limit.
  const across = inner ?? Infinity;
  const listLines = (most?: number): string[] => short || inventory === undefined ? [] : trustCardInventoryLines(inventory, width, compact, most);
  const previewLines = short || preview === undefined ? [] : preview.flatMap((line) => wrapOutside(cardText(`  ${line}`, undefined), across).split("\n"));
  const rowsOf = (text: string | undefined): number => text === undefined || text === "" ? 0 : shown(text).split("\n").length;
  const nowText = current !== undefined && !short ? `now ${current}` : "";
  const reasonText = short ? escalation.reason ?? escalation.scopeNote : escalation.escalated && escalation.reason !== undefined ? cardName(`▲ ${escalation.reason}`) : "";
  const warning = hidden ? APPROVAL_HIDDEN_TEXT_WARNING : "";
  const [above, setAbove] = useState(0);
  const room = useRowsLeft(rows === undefined ? undefined : rows - above);
  // Kept between draws: the path is cut again only for another width or another number of rows.
  const path = useMemo(() => pathRowsOf(ceremony.directory, across), [ceremony.directory, across]);
  const allPathRows = Math.min(path.all, TRUST_PATH_ROWS);
  const rememberText = remember || saved !== undefined ? trustRememberLine({ remember, saved }, compact) : notKept ?? "";
  const rememberRows = short ? 0 : rowsOf(rememberText);
  const shareIn = (noticeRows: number, withRemember: boolean) => shareRows(room.left === undefined ? undefined : room.left - (withRemember ? rememberRows : 0), [
    [noticeRows, noticeRows],
    [0, rowsOf(notice)],
    [2, listLines(maxInventoryRows).length],
    [1, allPathRows],
    [1, 1],
    [1, rowsOf(risk)],
    [1, short || reasonText === "" ? 0 : outsideRows(reasonText, across)],
    [1, rowsOf(nowText)],
    [1, rowsOf(warning)],
    [2, previewLines.length]
  ]);
  const shortWith = (small: boolean, forTrust = true) => shortCardRows(room.left, { small, forTrust, notice: notice !== undefined, wider: escalation.reason !== undefined, path: allPathRows, risk: rowsOf(risk), warning: rowsOf(warning) });
  const approvable = (share: ReturnType<typeof shareRows>): readonly ProjectProviderEntry[] =>
    short || share.short || inventory === undefined ? [] : trustCardShownProviders(inventory, width, compact, share.rows[2]);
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
  const [, noticeRows = 1, listRows = 2, , , riskRows = 1, reasonRows = 1, nowRows = 1, warningRows = 1, previewRows = 2] = share.rows;
  const reason = short || reasonText === "" ? reasonText : textInRows(reasonText, across, reasonRows);
  /** The title, the folder's name (both of its ends at least), the risk or the choices have no row: trust cannot be chosen. */
  const refused = !holds(small) || reason === undefined;
  const shortRows = shortWith(small, !refused);
  const pathRows = short ? shortRows.path : pathWith(small).rows;
  const folder = path.within(pathRows);
  const hint = typedHint
    ? (compact
      ? `Enter answers with it · ${escWord}`
      : `Enter answers with what you typed · Backspace deletes · ${escWord}`)
    : trustHintLine(!refused && choiceHint.length + escWord.length + 3 <= (width ?? Number.POSITIVE_INFINITY) - 4 ? choiceHint : actionHint, escWord, width !== undefined ? width - 4 : undefined);
  // Trust waits when the folder is drawn in other rows; the other keys do not.
  const clock = usePromptClock("trust", now, `${pathRows} ${reasonRows}`);
  usePaintAtOnce(JSON.stringify([shownSel, line, remember, refusal, small, refused]));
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
    if (again || !refused || TRUST_OPTIONS[selRef.current] !== "trusted") return;
    selRef.current = trustSafeIndex();
    setSel(trustSafeIndex());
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

  if (short) {
    // The list is not drawn here, so the card says which key shows it, on a row it already has.
    const choices = "1 Trust · 2 Reduced";
    const choicesWithPreview = `${choices} · p: what it loads`;
    return (
      <Box ref={room.card} flexDirection="column" {...(width !== undefined ? { width } : {})}>
        <Box ref={room.part(1)}>{shortRows.title > 0 ? <Text bold color={theme.warn}>{cardLine("Directory trust check", inner)}</Text> : null}</Box>
        <Box ref={room.part(2)}><Text color={theme.text}>{directory}</Text></Box>
        <Box ref={room.part(3)}>{shortRows.reason > 0 ? <Text color={theme.warn}>{cardLine(reasonText, inner)}</Text> : null}</Box>
        <Box ref={room.part(4)}>{hidden ? <Text color={theme.warn}>{startInRows(warning, inner, shortRows.warning)}</Text> : null}</Box>
        <Box ref={room.part(5)}>{shortRows.risk > 0 ? <Text color={theme.warn}>{startInRows(risk, inner, shortRows.risk)}</Text> : null}</Box>
        <Text color={theme.muted}>{typedHint || (inner !== undefined && choicesWithPreview.length > inner) ? choices : choicesWithPreview}</Text>
        <Text color={theme.text} bold wrap="truncate-end">{shortRows.remember > 0 ? `Selected: ${trustRowLabel(selected, remember)}` : chosenRowWithoutRemember(selected, remember, across)}</Text>
        <Box ref={room.part(6)}>{shortRows.remember > 0 ? <Text color={theme.muted} wrap="truncate-end">{`Remember: ${remember ? "on" : "off"} (space)`}</Text> : null}</Box>
        <Box ref={room.part(8)}>{notice !== undefined && shortRows.notice > 0 ? <Text color={theme.warn} wrap="truncate-end">{notice}</Text> : null}</Box>
        {preview && <Text wrap="truncate-end">{cardLine(preview.join(", ") || "No files to load", inner)}</Text>}
        {smallNotice}
        <Box ref={room.part(7)}>{shortRows.keys > 0 ? <Text color={theme.muted} wrap="truncate-end">{typedHint ? `Enter answers with it · ${escWord}` : `↑↓ select · Enter · ${escWord}`}</Text> : null}</Box>
      </Box>
    );
  }
  return (
    <Box
      ref={room.card}
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.warn}
      paddingX={1}
      {...(theme.panel !== undefined ? { backgroundColor: theme.panel } : {})}
      {...(width !== undefined ? { width } : {})}
    >
      <Box>
        <Text color={theme.warn} bold>{"⚠ "}</Text>
        <Text color={textOnCard(theme)} bold>{current !== undefined ? "Directory trust check" : "Trust check: do you trust this folder?"}</Text>
      </Box>
      <Box ref={room.part(1)} flexDirection="column">
        <Text color={textOnCard(theme)}>{directory}</Text>
        {hidden ? <Text color={theme.warn}>{startInRows(warning, inner, warningRows)}</Text> : null}
        {nowText !== "" ? <Text color={theme.muted}>{startInRows(nowText, inner, nowRows)}</Text> : null}
        <Text color={theme.muted}>{startInRows(risk, inner, riskRows)}</Text>
        {reasonText !== "" ? <Text color={theme.warn}>{wrapOutside(reason ?? DOES_NOT_FIT, across)}</Text> : null}
        {listLines(listRows).map((line, index) => (
          <Text key={`inventory-${index}`} color={theme.muted}>{line}</Text>
        ))}
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {TRUST_OPTIONS.map((option, i) => (
          <Text key={option} {...(shownSel === i ? { color: theme.warn, bold: true } : { color: theme.muted })}>
            {`${shownSel === i ? "❯" : " "} ${i + 1} ${rememberShown || option === "trusted" || !remember ? trustRowLabel(option, remember, across - 4) : `${TRUST_LABELS.reduced}, also next time`}`}
            {shownSel === i && !compact && trustRowLabel(option, remember).length + TRUST_OPTION_GLOSS[option].length + 6 <= across ? <Text color={theme.muted} bold={false}>{`: ${TRUST_OPTION_GLOSS[option]}`}</Text> : null}
          </Text>
        ))}
      </Box>
      {preview !== undefined ? (
        <Box flexDirection="column">
          <Text color={textOnCard(theme)}>{"would load if trusted (names only; nothing runs):"}</Text>
          <Box ref={room.part(2)} flexDirection="column">
            {firstRows(previewLines, inner, previewRows).map((line, index) => <Text key={`preview-${index}`} color={theme.muted}>{line}</Text>)}
          </Box>
        </Box>
      ) : null}
      <Box ref={room.part(3)}>{notice !== undefined && noticeRows > 0 ? <Text color={theme.warn}>{startInRows(notice, inner, noticeRows)}</Text> : null}</Box>
      {smallNotice}
      <Text color={theme.muted}>{hint}</Text>
      <Box ref={room.part(4)}>{rememberText !== "" && rememberShown ? <Text color={theme.warn}>{startInRows(rememberText, inner, rememberRows)}</Text> : null}</Box>
    </Box>
  );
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
 * (`short`). Once it is refused, the title and the risk give way too. The two rows of the choices are always drawn. The card's own keys are the first to be left out: the footer under the
 * card names them too. Without a row for Remember, the chosen row says whether the answer is kept. A scope `wider` than the folder comes before more of the path.
 */
function shortCardRows(
  left: number | undefined,
  all: { readonly small: boolean; readonly forTrust: boolean; readonly notice: boolean; readonly wider: boolean; readonly path: number; readonly risk: number; readonly warning: number }
) {
  const share = shareRows(left, [
    [1, all.small ? 1 : 0],
    [1, 1],
    [all.forTrust ? 1 : 0, 1],
    [all.forTrust ? 1 : 0, 1],
    [0, all.notice ? 1 : 0],
    [0, all.wider ? 1 : 0],
    [0, Math.min(all.path, 2) - 1],
    [0, 1],
    [0, all.risk - 1],
    [0, all.wider ? 0 : 1],
    [1, all.warning],
    [0, 1],
    [0, Math.max(0, all.path - 2)]
  ]);
  const [, path = 1, title = 1, risk = 1, notice = 1, wider = 1, morePath = 0, remember = 1, moreRisk = 0, scope = 1, warning = 1, keys = 1, restOfPath = 0] = share.rows;
  return { short: share.short, path: path + morePath + restOfPath, title, risk: risk + moreRisk, notice, reason: wider + scope, remember, warning, keys };
}

/** What an Enter would answer: the highlighted choice, and whether it is remembered. */
function trustAnswer(sel: number, remember: boolean): string {
  return `${TRUST_OPTIONS[sel]} ${remember}`;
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

/**
 * What each key does on the card, for the highlighted row: Enter does what the row says, and one arrow key then Enter
 * reaches the other choice. The card opens on "run reduced", so a plain Enter runs reduced; trusting is a deliberate
 * choice that takes the arrow first.
 */
export function trustKeysLine(selected: TrustCardOption, compact = false): string {
  if (selected === "reduced") return compact ? "Enter: run reduced · ↑ Enter: trust" : "Enter: run reduced · ↑ then Enter: trust this directory";
  if (selected === "trusted") return compact ? "Enter: trust · ↓ Enter: run reduced" : "Enter: trust this directory · ↓ then Enter: run reduced";
  return compact ? "Enter confirm" : "Enter confirm the highlighted choice";
}

/** The words of a row. One key trusts for good while "remember" is on, so the row says that before. */
export function trustRowLabel(option: TrustCardOption, remember: boolean, room = Infinity): string {
  if (option !== "trusted" || !remember) return TRUST_LABELS[option];
  const whole = `${TRUST_LABELS.trusted}, also next time`;
  return whole.length <= room ? whole : "trust, also next time";
}

/** The chosen row on a card that has no row for "Remember": it says itself whether the answer is kept. */
function chosenRowWithoutRemember(option: TrustCardOption, remember: boolean, columns: number): string {
  const kept = remember ? ["also next time", "kept"] : ["not kept"];
  const words = option === "trusted" ? [TRUST_LABELS.trusted, "trust"] : [TRUST_LABELS.reduced];
  const rows = ["Selected: ", "❯ "].flatMap((before) =>
    words.flatMap((word) => kept.map((how) => `${before}${word}, ${how}`)));
  return rows.find((row) => row.length <= columns) ?? `Selected: ${words.at(-1)!}`;
}

/** What the card's keys do: `ready` (Enter confirms the marked row), `typed` (Enter answers with the text on the card). */
export type TrustCardKeyState = "ready" | "typed";

export interface TrustCardFooterOptions {
  readonly current?: string | undefined;
  readonly compact?: boolean;
  /** Absent ⇒ `ready`. */
  readonly state?: TrustCardKeyState;
}

/** The footer row under the card (the status bar's place): the card's real keys, in place of the model name. */
export function trustCardFooterKeys(options: TrustCardFooterOptions): string {
  const esc = options.current !== undefined ? "esc no change" : "esc decide later";
  if (options.state === "typed") {
    return options.compact === true ? `Enter answers · ⌫ deletes · ${esc}` : `trust card · Enter answers with what you typed · Backspace deletes it · ${esc}`;
  }
  const remember = "space remember · ";
  return options.compact === true ? `Enter confirm · ↑↓ · ${esc}` : `trust card · Enter confirm the highlighted row · ↑/↓ or tab move · ${remember}${esc}`;
}

/** The card's key row: the keys, then the Esc word where the row has room for it (the footer row always names Esc). */
export function trustHintLine(keys: string, escWord: string, innerWidth: number | undefined): string {
  const full = `${keys} · ${escWord}`;
  return innerWidth === undefined || full.length <= innerWidth ? full : keys;
}

/** Width-fitted footer keys under the trust card: above 60 columns it drops only non-key words so every key stays on one row; at 60 columns or fewer App passes `compact`, which returns the compact footer. */
export function trustCardFooterKeysForWidth(
  columns: number | undefined,
  options: TrustCardFooterOptions = {}
): string {
  const base = trustCardFooterKeys(options);
  if (options.compact === true && options.state === "typed" && columns !== undefined && base.length > columns) {
    return "Enter answers · ⌫ deletes"; // no room for Esc: the card's own key row names it
  }
  if (options.compact === true || columns === undefined || base.length <= columns) return base;
  const esc = options.current !== undefined ? "esc no change" : "esc decide later";
  if (options.state === "typed") return `Enter answers · ⌫ deletes · ${esc}`;
  const remember = "space remember · ";
  const fitted = `trust card · Enter confirm · ↑/↓/tab move · ${remember}${esc}`;
  if (fitted.length <= columns) return fitted;
  const short = `Enter confirm · ↑/↓/tab move · ${remember}${esc}`;
  if (short.length <= columns) return short;
  return `Enter confirm · ↑/↓/tab · ${remember}${esc}`;
}
import { asAnswerKey, lastAnsweringKey } from "../terminal-input-guard.js";
import { keyArrivedNotice } from "./approval-keys.js";
import { approvalTypedRow } from "./approval-card-text.js";
import { folderInRows, outsideRows, printableName, textInRows, wrapOutside } from "../../../consent-text.js";
import { maskForDisplay } from "../../../display-cut.js";
import { printableLine } from "../../terminal-text-sanitizer.js";
import { inFlowBottom } from "../live-region-cap.js";
import { liveRegionRowLimit } from "../live-viewport.js";
import { shareRows, useRowsLeft } from "../trust-card-rows.js"; import { useStops } from "./use-stops.js";
import { textOnCard } from "../theme.js";

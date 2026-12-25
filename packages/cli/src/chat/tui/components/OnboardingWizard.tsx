import { Box, Text, useInput, useStdout } from "ink";
import { useEffect, useRef, useState } from "react";
import { useShownAt } from "../use-shown-at.js";
import { regExpTest } from "../../../own-fields.js";
import { foundLoginName, foundLoginRows } from "../found-login-rows.js";
import type { ReusableLoginVendor } from "../../reusable-login.js";
import type { TuiModelOption, TuiStatus, WithTheme } from "../types.js";
import { ModelPickerRow } from "./ModelPicker.js";
import { gettingStartedChecklist, type GettingStartedProgress } from "../../getting-started-checklist.js";
import { recommendedModelVendor } from "../../onboarding-model-picker.js";
import { resolveQuickStartPick, type QuickStartPick } from "../onboarding-completion.js";
import { CONSENT_SHORTCUT_ARM_MS } from "../consent-gesture.js";
import { carriesPasteMarker, sanitizeStrayPromptText } from "../terminal-input.js";
import { terminalQuietBefore } from "../terminal-input-guard.js";
import { TYPING_PAUSE_MS } from "../typing-pause.js";
import { splitPickerChunk } from "../picker-input.js";

/** The guided-path onboarding steps, in order. */
export const WIZARD_STEPS = ["welcome", "login", "model", "connectors", "index", "ready"] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];
export const WIZARD_STEP_COUNT = WIZARD_STEPS.length;

/** A connector row the wizard renders. Structurally a subset of `ConnectorStatus` from `connectors.ts`. */
export interface WizardConnectorOption {
  readonly id: string;
  readonly label: string;
  readonly summary: string;
  readonly auth: string;
  readonly connected: boolean;
}

/**
 * Onboarding has two real paths, chosen on the first screen:
 * - `quick`   — express: pick the best already-configured model and drop straight into chat.
 * - `guided`  — the full stepwise tour (welcome → login → model → connectors → index → ready), each step actionable.
 * `choose` is the entry screen that offers the two. `undefined` is treated as `guided` so the
 * pure step machine (and its existing tests) keep working unchanged when a mode isn't supplied.
 */
export type WizardMode = "choose" | "quick" | "guided";

/** The action a letter hotkey is waiting to confirm with Enter. */
export type WizardPending = "login" | "skip" | "init";

const STEP_TITLES: Record<WizardStep, string> = {
  welcome: "welcome",
  login: "log in / add a provider",
  model: "pick your model",
  connectors: "connect your tools",
  index: "index this project",
  ready: "you're set"
};

interface WizardKey {
  readonly leftArrow?: boolean;
  readonly rightArrow?: boolean;
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly return?: boolean;
  readonly escape?: boolean;
  readonly backspace?: boolean;
  readonly delete?: boolean;
  /** Ink reports Ctrl-C as `c` with `ctrl`; a chord is never text and never a step key. */
  readonly ctrl?: boolean;
  readonly meta?: boolean;
}

export interface WizardState {
  /** Current physical input line, distinct from earlier retained draft lines. */
  readonly strayLine?: string;
  /**
   * The user has TYPED at the chooser, so Enter no longer decides.
   *
   * Same barrier the trust ceremony keeps: "letters are the user talking, Enter is refused once the
   * user has typed, and only Esc or a navigation key decides." Without it, a first-run session that
   * opens on this screen turns the Enter ending someone's opening sentence into "yes, open a browser
   * and log in" — a decision they never made, from a keystroke that meant "send".
   */
  readonly typed?: boolean;
  /** The last text may hold an API key, so it was not kept; the screen says so. */
  readonly leftOut?: boolean;
  /** Enter on a found sign-in was just refused because a message waits in the message box; the screen says why. */
  readonly messageWaits?: boolean | undefined;
  /** Enter was just refused because of {@link WizardState.typed}; the screen says why. */
  readonly refusedEnter?: boolean;
  /**
   * A letter hotkey ASKED for its action; the next Enter performs it and any other key cancels it.
   * The letters are also the first letters of sentences — `L`et me…, `S`how me…, `i`s this… — and
   * this screen replaces the composer, so a single letter used to open a browser login, close setup
   * or start `/init` (measured: typing `list files` on the index step fired /init twice).
   */
  readonly pending?: WizardPending | undefined;
  /**
   * The keys this screen has taken as shortcuts (`1`, `2`, `L`, `S`, `i`) since the last arrow or Enter. If more
   * text follows they were the start of a sentence, so they are handed back in front of it.
   */
  readonly held?: string | undefined;
  /** Current path. `undefined` === `guided` for back-compat with the pure step tests. */
  readonly mode?: WizardMode;
  /** The digit that just highlighted a found sign-in. If text follows, it was the start of that text. */
  readonly digit?: string | undefined;
  /** The model step's highlight before each digit in {@link WizardState.held}; Backspace goes back to the last one. */
  readonly rowsBefore?: readonly number[] | undefined;
  /** Highlighted row on the choose screen: 0 = quick, 1 = guided, from 2 on a found sign-in. */
  readonly modeSel?: number;
  /** Index into WIZARD_STEPS (guided path only). */
  readonly step: number;
  /** Highlighted row on the model step. */
  readonly modelSel: number;
  /** Highlighted row on the connectors step. */
  readonly connectorSel?: number;
}

export type WizardEffect =
  | { readonly kind: "pickModel"; readonly index: number }
  | { readonly kind: "addConnector"; readonly index: number }
  | { readonly kind: "init" }
  | { readonly kind: "finish" }
  | { readonly kind: "quickStart" }
  | { readonly kind: "startWithLogin"; readonly login: ReusableLoginVendor }
  | { readonly kind: "login" }
  /**
   * Printable text the user typed at the chooser, which this overlay does not own.
   *
   * The wizard REPLACES the composer, so without this the first thing a new person types is
   * destroyed by the screen that greeted them. Measured before this existed: a brand-new run typed
   * "what files are in this folder?" and the sentence appeared NOWHERE afterwards — every character
   * fell through to `return { state }` — while the Enter that ended it was read as "choose option 1"
   * and opened a browser. The trust ceremony already solved exactly this (`TrustPrompt.onStrayInput`,
   * whose hint promises "your typing is kept for your next message"); this is the same contract.
   */
  | { readonly kind: "stray"; readonly text: string }
  | { readonly kind: "skip" };

export interface WizardResult {
  readonly state: WizardState;
  readonly effect?: WizardEffect;
}

/** The choose screen's own rows; found sign-ins come below them. */
const OWN_ROWS = 2;

/** The highlighted row when the screen opens again or is left: never a found sign-in, which may not be there next time. */
const ownRow = (state: WizardState): number => ((state.modeSel ?? 0) < OWN_ROWS ? state.modeSel ?? 0 : 0);

/** A word of 16 or more characters. The message box shows its text, so such a word, which may be a key, does not go there. */
const MAY_HOLD_A_KEY = /\S{16,}/u;

/**
 * Text that this screen does not own: kept for the message box, or left out when it may hold a key. The digit it may
 * begin with was no choice, so no found sign-in stays highlighted for a later arrow and Enter.
 */
function heard(state: WizardState, text: string): WizardResult {
  const next = { ...state, modeSel: ownRow(state), typed: true, refusedEnter: false, pending: undefined, digit: undefined, held: undefined, rowsBefore: undefined };
  return regExpTest(MAY_HOLD_A_KEY, text)
    ? { state: { ...next, leftOut: true } }
    : { state: { ...next, leftOut: false }, effect: { kind: "stray", text } };
}

/**
 * Pure state transition for the onboarding wizard — exported so the full machine
 * (choose path → guided steps, advance, back, model selection, /init, finish,
 * quick-start, skip) is testable without Ink. The component owns the *only*
 * `useInput`, so there is never a second key handler fighting for a keystroke.
 *
 * - Esc → leave setup (the host prints a one-line recap of what remains AND persists the
 *   decline, so a closed wizard never auto-opens on the next launch — W1-11).
 * - `s` → skip the CURRENT STEP only (advance); on the chooser/last step it exits/finishes.
 * - On the **choose** screen: `↑/↓` or `1`/`2` move the highlight; `Enter`/`→` confirms it
 *   (the first path quick-starts, or opens login when nothing is configured yet). A found sign-in is a
 *   row below these two, and only `Enter` on it starts with it.
 * - In the **guided** path: `← / →` move between steps (clamped); `←` on the
 *   welcome step returns to the chooser. On the model step, `↑/↓` move the
 *   selection and digits 1-9 jump the highlight. `Enter` advances; on the model step it
 *   also emits `pickModel`; on the last step it emits `finish`; on the index step `i`
 *   arms `/init` and the next `Enter` runs it.
 * - Everywhere: printable text is the user TALKING (handed back as `stray`) and disarms
 *   Enter and the step keys until an arrow is pressed — the trust ceremony's barrier. No
 *   single prose keystroke picks a model, connects a tool or starts `/init`. A shortcut key that turns
 *   out to start a sentence is handed back with it ({@link WizardState.held}).
 * - Ctrl-C leaves setup exactly like Esc; no other ctrl/meta chord is text.
 */
export function wizardAction(ch: string, key: WizardKey, input: WizardState, modelCount: number, connectorCount = 0, providerConfigured = false, foundLogins: readonly ReusableLoginVendor[] = []): WizardResult {
  const last = WIZARD_STEP_COUNT - 1;
  const mode: WizardMode = input.mode ?? "guided";

  // BUG-006: Esc while a letter hotkey (L/S/i) is waiting for Enter cancels ONLY that pending
  // confirmation rather than closing & permanently suppressing the entire onboarding wizard.
  if (key.escape && input.pending !== undefined) {
    return { state: { ...input, pending: undefined, held: undefined } };
  }
  // Esc (when no pending confirmation is open) and Ctrl-C → exit setup (progress recap is the host's job).
  if (key.escape || (key.ctrl === true && ch === "c")) {
    return { state: input, effect: { kind: "skip" } };
  }
  if (key.ctrl === true || key.meta === true) {
    return { state: input };
  }
  // An arrow is an unambiguous act of navigating. The FIRST one after typing only lifts the barrier
  // and moves nothing (consent-gesture rule 6 — `→` on the chooser or the model step would otherwise
  // decide something); otherwise it cancels a pending letter and does its normal job below.
  const navigating = key.upArrow === true || key.downArrow === true || key.leftArrow === true || key.rightArrow === true;
  if (navigating && (input.typed === true || input.refusedEnter === true)) {
    return { state: { ...input, typed: false, leftOut: false, refusedEnter: false, pending: undefined } };
  }
  const state: WizardState = { ...input, digit: undefined, messageWaits: undefined, ...(navigating ? { pending: undefined, held: undefined, rowsBefore: undefined } : key.return ? { held: undefined, rowsBefore: undefined } : {}) };
  const typed = state.typed === true;
  // Backspace takes the digit back.
  if (input.digit !== undefined && (key.backspace === true || key.delete === true)) {
    return { state: { ...state, modeSel: ownRow(state), held: state.held?.slice(0, -1) } };
  }
  // What follows such a digit is text, also another digit.
  const inText = typed || input.digit !== undefined;
  // Paste markers (Ink hands them over as `[200~`/`[201~`) and escape bytes are not the user talking.
  const spoken = sanitizeStrayPromptText(ch);
  const stray = (): WizardResult => spoken !== undefined
    ? heard(state, (input.held ?? "") + spoken)
    : { state };
  const held = (state.held ?? "") + ch;
  const skipCurrent = (next: WizardState): WizardResult => mode === "choose"
    ? { state: next, effect: { kind: "skip" } }
    : next.step >= last
      ? { state: next, effect: { kind: "finish" } }
      : { state: { ...next, step: next.step + 1 } };

  // Enter confirms a pending letter; ANY other key has already cancelled it (see `stray`/arrows).
  if (key.return && state.pending !== undefined) {
    const next: WizardState = { ...state, pending: undefined };
    if (state.pending === "login") {
      return { state: next, effect: { kind: "login" } };
    }
    if (state.pending === "init") {
      return { state: { ...next, step: Math.min(last, next.step + 1) }, effect: { kind: "init" } };
    }
    return skipCurrent(next);
  }
  // The Enter that ended a sentence typed at this screen does not choose, advance, pick or finish.
  if (key.return && typed) {
    return { state: { ...state, refusedEnter: true } };
  }

  // `S` skips the CURRENT step (on the chooser it exits, on the last step it finishes); `L` opens the
  // login menu from anywhere. UPPERCASE ONLY, and each only ARMS: lowercase letters are text (a bare
  // `l` in "fi[l]es" used to open a browser), and a capital is the first letter of a sentence.
  if (!inText && (ch === "S" || ch === "L")) {
    return { state: { ...state, pending: ch === "S" ? "skip" : "login", held } };
  }

  // Entry screen: choose quick vs guided. With NO configured provider the first option IS the
  // real action (connect a model → login) — never a "quick setup" that can't happen.
  if (mode === "choose") {
    const modeSel = state.modeSel ?? 0;
    const firstOption = (): WizardResult =>
      providerConfigured
        ? { state: { ...state, mode: "quick" }, effect: { kind: "quickStart" } }
        : { state, effect: { kind: "login" } };
    if (key.upArrow && modeSel > 0) {
      return { state: { ...state, modeSel: modeSel - 1 } };
    }
    if (key.downArrow && modeSel < OWN_ROWS - 1 + foundLogins.length) {
      return { state: { ...state, modeSel: modeSel + 1 } };
    }
    // Every digit only highlights its row; Enter confirms. A digit also starts sentences.
    if (!inText && (ch === "1" || ch === "2")) {
      return { state: { ...state, modeSel: Number(ch) - 1, pending: undefined, held } };
    }
    if (!inText && regExpTest(/^[3-9]$/u, ch) && Number(ch) <= OWN_ROWS + foundLogins.length) {
      return { state: { ...state, modeSel: Number(ch) - 1, digit: ch, pending: undefined, held } };
    }
    const login = foundLogins[modeSel - OWN_ROWS];
    if (login !== undefined && (key.return || key.rightArrow)) {
      return key.return ? { state, effect: { kind: "startWithLogin", login } } : { state };
    }
    if (key.return || key.rightArrow) {
      return modeSel === 0
        ? firstOption()
        : { state: { ...state, mode: "guided", step: 0 } };
    }
    // Anything printable that the chooser does not own is the user TALKING, not navigating. Hand it
    // back rather than eating it: without this the opening sentence of a first session is destroyed.
    return stray();
  }

  const stepName = WIZARD_STEPS[state.step];

  // Left/back. On the welcome step, return to the chooser.
  if (key.leftArrow) {
    if (state.step === 0) {
      return { state: { ...state, mode: "choose", modeSel: state.modeSel ?? 0 } };
    }
    return { state: { ...state, step: Math.max(0, state.step - 1) } };
  }

  // Model-step selection movement + digit jump. A digit only MOVES the highlight: picking a model
  // persists it for the project, and "2 bugs to fix" must not do that. Enter confirms.
  if (stepName === "model") {
    if (key.upArrow && state.modelSel > 0) {
      return { state: { ...state, modelSel: state.modelSel - 1 } };
    }
    if (key.downArrow && state.modelSel < modelCount - 1) {
      return { state: { ...state, modelSel: state.modelSel + 1 } };
    }
    const digit = /^[1-9]$/.test(ch) ? Number(ch) : Number.NaN;
    if (!typed && digit >= 1 && digit <= Math.min(modelCount, 9)) {
      return { state: { ...state, modelSel: digit - 1, pending: undefined, held, rowsBefore: [...(state.rowsBefore ?? []), state.modelSel] } };
    }
  }

  // Connectors-step selection movement + add. Space adds the highlighted connector (stay on the
  // step so multiple can be added); Enter/→ advances like every other step.
  if (stepName === "connectors") {
    const sel = state.connectorSel ?? 0;
    if (key.upArrow && sel > 0) {
      return { state: { ...state, connectorSel: sel - 1 } };
    }
    if (key.downArrow && sel < connectorCount - 1) {
      return { state: { ...state, connectorSel: sel + 1 } };
    }
    if (ch === " " && connectorCount > 0 && !typed) {
      return { state, effect: { kind: "addConnector", index: sel } };
    }
  }

  // Index step: `i` ARMS /init; the Enter right after it runs it and moves on.
  if (stepName === "index" && ch.toLowerCase() === "i" && !typed) {
    return { state: { ...state, pending: "init", held } };
  }

  // Right/Enter → advance (with per-step side effects). The login step advances like any other; `L`
  // (handled above, from anywhere) opens the auth menu — so navigation stays consistent.
  if (key.rightArrow || key.return) {
    // FIX.1 — make the login step ACTIONABLE: if no provider is configured yet, Enter opens login (don't let the
    // user silently skip past the one step that matters). Once configured, Enter advances like any other step.
    if (stepName === "login" && !providerConfigured) {
      return { state, effect: { kind: "login" } };
    }
    if (stepName === "model") {
      return { state: { ...state, step: Math.min(last, state.step + 1) }, effect: { kind: "pickModel", index: state.modelSel } };
    }
    if (state.step >= last) {
      return { state, effect: { kind: "finish" } };
    }
    return { state: { ...state, step: Math.min(last, state.step + 1) } };
  }

  // The guided steps own exactly the keys handled above (arrows, Enter, S, L, model-step digits,
  // connectors space, index `i`). Any OTHER printable text is the user TALKING at a screen that
  // replaced the composer — hand the prose back exactly like the chooser does.
  return stray();
}

/**
 * The one line that explains the barrier, or undefined when there is nothing to explain. Pure. A
 * refused Enter or an armed letter must never be silent — the old chooser refused Enter with no
 * word on screen, which reads as "the app is stuck".
 */
export function wizardBarrierLine(state: WizardState): string | undefined {
  const mode: WizardMode = state.mode ?? "guided";
  if (state.leftOut === true) {
    return "that text is not kept, because it may hold an API key · press an arrow key, then connect a model to enter a key";
  }
  if (state.messageWaits === true) {
    return "your text waits in the message box, so Enter does not start with this sign-in · row 1 goes on, Esc shows your text";
  }
  if (state.refusedEnter === true) {
    return "you were typing, so Enter did nothing — your text is kept for your message · press an arrow key to use this screen";
  }
  if (state.pending === "login") {
    return "Enter opens the login menu · any other key cancels";
  }
  if (state.pending === "init") {
    return "Enter runs /init now (scans files, builds a map) · any other key cancels";
  }
  if (state.pending === "skip") {
    return mode === "choose"
      ? "Enter closes setup · any other key cancels"
      : state.step >= WIZARD_STEP_COUNT - 1
        ? "Enter finishes setup · any other key cancels"
        : "Enter skips this step · any other key cancels";
  }
  if (state.typed === true) {
    return "your typing is kept for your message · press an arrow key to use this screen";
  }
  return undefined;
}

/** A row of step dots with a `step n/N` label. */
function StepIndicator({ theme, step }: WithTheme & { readonly step: number }) {
  return (
    <Box>
      {/* S28: the step PROGRESS uses bar segments `▰/▱`, distinct from the `●/○` that elsewhere means STATUS
          (model ready / connector connected) — so the same glyph doesn't carry three meanings in one wizard. */}
      {WIZARD_STEPS.map((name, i) => (
        <Text key={name} color={i === step ? theme.accentBright : i < step ? theme.accent : theme.dim}>
          {i <= step ? "▰ " : "▱ "}
        </Text>
      ))}
      <Text color={theme.muted}>{`  step ${step + 1}/${WIZARD_STEP_COUNT}`}</Text>
    </Box>
  );
}

export interface OnboardingWizardProps extends WithTheme {
  readonly options: readonly TuiModelOption[];
  readonly connectors?: readonly WizardConnectorOption[];
  /** Reads which checklist rows are done, when the last step opens. */
  readonly readProgress?: (() => Promise<GettingStartedProgress>) | undefined;
  /** When present, replace local setup with a truthful remote-management notice. */
  readonly remoteOrigin?: string;
  readonly onPickModel: (vendor: string) => void;
  readonly onAddConnector?: (id: string) => void;
  readonly onInit: () => void;
  readonly onFinish: () => void;
  /** Gets the provider and model the quick row named, so what is used is what was shown. */
  readonly onQuickStart: (pick: QuickStartPick) => void;
  /** The model and provider the session already names; quick setup keeps them when it can. */
  readonly session?: Partial<Pick<TuiStatus, "model" | "vendor" | "providerId">>;
  /** Sign-ins of other tools found on this machine: rows below the two of the first screen. */
  readonly foundLogins?: readonly ReusableLoginVendor[];
  readonly onStartWithLogin?: (login: ReusableLoginVendor) => void;
  /** Whether text waits in the message box. While it does, Enter never starts with a found sign-in: it may be the Enter of that text. */
  readonly messageWaits?: () => boolean;
  readonly onSkip: () => void;
  /** Text typed at the chooser that this overlay does not own — handed to the composer draft. */
  readonly onStrayInput?: (text: string) => void;
  /** Backspace/Delete while the wizard is up: remove the last character of the kept draft. */
  readonly onStrayErase?: () => void;
  readonly onCommand?: (line: string) => void;
  readonly initialState?: WizardState;
  /** The guide opened with the chat: a key in its first {@link CONSENT_SHORTCUT_ARM_MS} was pressed before it was on screen. */
  readonly openedItself?: boolean;
  readonly onStateChange?: (state: WizardState) => void;
  /** Open the login / add-a-provider menu (Phase ONBOARD) — the key "do all setup" action. */
  readonly onLogin?: () => void;
  /**
   * A transient one-line note rendered above the current step (e.g. "No model connected yet — you can
   * /login later."). Owned by the host so it can outlive a re-render but NOT a step change: the host
   * clears it via {@link OnboardingWizardProps.onStepChange}. Never printed to the transcript.
   */
  readonly notice?: string;
  /** Fires whenever the visible step (or path) changes — the host uses it to clear a stale `notice`. */
  readonly onStepChange?: () => void;
  /** Terminal width; defaults to the live stdout columns. Drives the narrow-terminal stacked layout. */
  readonly columns?: number;
  /** Terminal height; defaults to the live stdout rows. Drives model and connector list windowing. */
  readonly rows?: number;
}

/**
 * Pure viewport windowing for the model and connector steps so the step header, active `▸` cursor, and
 * footer hints always remain visible at standard terminal heights (`110x34`, `80x24`, etc.).
 */
export function onboardingModelStepWindow(
  total: number,
  sel: number,
  rows: number | undefined
): { readonly start: number; readonly count: number; readonly windowed: boolean } {
  if (total <= 0) return { start: 0, count: 0, windowed: false };
  // StepIndicator + rounded box borders/padding + title + subtitle + hints + status bar + spare row.
  const FIXED_CHROME_ROWS = 17;
  if (rows !== undefined && Number.isFinite(rows) && rows > 0) {
    const maxRows = Math.max(4, Math.floor(rows) - FIXED_CHROME_ROWS);
    if (total <= maxRows) return { start: 0, count: total, windowed: false };
    const count = Math.max(3, maxRows - 2);
    const start = Math.min(Math.max(0, sel - Math.floor(count / 2)), Math.max(0, total - count));
    return { start, count, windowed: true };
  }
  if (total <= 12) return { start: 0, count: total, windowed: false };
  const count = 10;
  const start = Math.min(Math.max(0, sel - Math.floor(count / 2)), Math.max(0, total - count));
  return { start, count, windowed: true };
}

/**
 * The first-run onboarding wizard. It opens on a path chooser — **quick start**
 * (express: best configured model, straight into chat) or **guided setup** (the
 * full welcome → model → project index → ready tour). A single `useInput` drives
 * every screen; the model step reuses `ModelPickerRow` purely for display so no
 * second handler competes for keys.
 */
export function OnboardingWizard({ theme, options, connectors = [], readProgress, remoteOrigin, onPickModel, onAddConnector, onInit, onFinish, onQuickStart, session, onSkip, onLogin, notice, onStepChange, columns, rows, onStrayInput, onStrayErase, onCommand, initialState, onStateChange, openedItself = false, foundLogins = [], onStartWithLogin, messageWaits }: OnboardingWizardProps) {
  const [state, setRenderedState] = useState<WizardState>(initialState !== undefined ? { ...initialState, modeSel: ownRow(initialState) } : { mode: "choose", modeSel: 0, step: 0, modelSel: 0, connectorSel: 0 });
  // The key handler reads the LIVE state from a ref. `useInput` re-subscribes in a passive effect, so a
  // key arriving before that effect flushes (fast typing, a loaded machine) ran against the previous
  // screen's state — measured: `2` then `S` landed on the chooser and armed "close setup".
  const stateRef = useRef(state);
  const pastingRef = useRef(false);
  const appearedAtRef = useShownAt();
  const navigatedRef = useRef(false);
  const setState = (next: WizardState): void => {
    stateRef.current = next;
    setRenderedState(next);
    onStateChange?.(next);
  };
  const { stdout } = useStdout();
  const cols = columns ?? stdout?.columns ?? 80;
  const effectiveRows = rows ?? stdout?.rows;
  // BUG-011: Prevent an async background local-server probe (e.g. Ollama completing ~1s after mount)
  // from silently mutating Option 1 from "connect a model" to "quick setup — use Ollama" under the
  // user's cursor. Non-local credentials (stored/env) always update immediately; local servers only
  // drive Option 1 if they were already detected before the chooser mounted.
  const initialLocalConfiguredRef = useRef(options.some((o) => o.configured && o.via === "local"));
  const quickPick = resolveQuickStartPick(options, session, initialLocalConfiguredRef.current);
  const asyncLocalDetected = quickPick === undefined
    ? options.find((o) => o.configured && o.via === "local" && o.vendor !== "echo")
    : undefined;
  // The first row may change while it is read: a login finished in another window makes it "quick setup".
  const firstRow = quickPick === undefined ? undefined : `${quickPick.option.vendor} ${quickPick.modelId}`;
  const firstRowRef = useRef<{ readonly shows: string | undefined; readonly known: boolean; readonly at: number }>({ shows: undefined, known: false, at: 0 });
  if (options.length > 0 && (!firstRowRef.current.known || firstRowRef.current.shows !== firstRow)) {
    firstRowRef.current = { shows: firstRow, known: true, at: firstRowRef.current.known ? Date.now() : 0 };
  }
  const loginRowsRef = useRef<readonly ReusableLoginVendor[]>([]);
  const loginRowsShownAtRef = useRef(new Map<ReusableLoginVendor, number>());
  loginRowsRef.current = foundLoginRows(loginRowsRef.current, onStartWithLogin !== undefined ? foundLogins : [], options);
  for (const login of loginRowsRef.current) if (!loginRowsShownAtRef.current.has(login)) loginRowsShownAtRef.current.set(login, Date.now());

  const onKey = (ch: string, key: WizardKey): void => {
    const marker = carriesPasteMarker(ch);
    const pastePayload = pastingRef.current || marker;
    if (marker && /\[200~/.test(ch)) { pastingRef.current = true; }
    if (marker && /\[201~/.test(ch)) { pastingRef.current = false; }
    if (remoteOrigin !== undefined) {
      if (key.escape || key.return || ch.toLowerCase() === "s" || ch.toLowerCase() === "q") {
        onSkip();
      }
      return;
    }
    const current = stateRef.current;
    // Ink reports terminal Backspace as `backspace` (and Delete as `delete`). These keys edit the
    // draft the wizard has been keeping for the composer; they are never wizard actions. Preserve
    // the typing barrier so erasing cannot turn a sentence into an accidental setup decision.
    if ((key.backspace === true || key.delete === true) && key.meta !== true) {
      // Keys this screen took as its own are not in the message box yet: take the last one back here.
      if ((current.held ?? "") !== "" || current.digit !== undefined) {
        const row = regExpTest(/[1-9]$/u, current.held ?? "") ? current.rowsBefore?.at(-1) : undefined;
        setState({
          ...current,
          held: current.held?.slice(0, -1),
          digit: undefined,
          pending: undefined,
          ...(current.digit !== undefined ? { modeSel: ownRow(current) } : {}),
          ...(row !== undefined ? { modelSel: row, rowsBefore: current.rowsBefore?.slice(0, -1) } : {})
        });
        return;
      }
      // Erase the same character the composer drops, so Enter never sends text the user removed.
      setState({ ...current, strayLine: Array.from(current.strayLine ?? "").slice(0, -1).join("") });
      onStrayErase?.();
      return;
    }
    const currentMode: WizardMode = current.mode ?? "guided";
    const providerConfigured = currentMode === "choose"
      ? quickPick !== undefined
      : options.some((o) => o.configured && o.vendor !== "echo");
    const pastedText = sanitizeStrayPromptText(ch);
    // A key read this soon was pressed before the guide was on screen: Enter and → decide nothing, the rest is text.
    const early = openedItself && Date.now() - appearedAtRef.current < CONSENT_SHORTCUT_ARM_MS;
    if (early && (key.return || key.rightArrow) && current.typed !== true) return;
    // The Enter of a sentence that began on the screen before this one decides nothing either.
    if (openedItself && key.return && current.typed !== true && !navigatedRef.current && terminalQuietBefore() < TYPING_PAUSE_MS) return;
    if (!early && (key.upArrow || key.downArrow || key.leftArrow || key.rightArrow)) navigatedRef.current = true;
    const result = pastePayload
      ? pastedText !== undefined ? heard(current, (current.held ?? "") + pastedText) : { state: { ...current, refusedEnter: false, pending: undefined } }
      : wizardAction(ch, key, early && pastedText !== undefined ? { ...current, typed: true } : current, options.length, connectors.length, providerConfigured, loginRowsRef.current);
    // A found sign-in is used only by an Enter pressed after its row was on screen long enough to be read.
    if (result.effect?.kind === "startWithLogin" && Date.now() - (loginRowsShownAtRef.current.get(result.effect.login) ?? Number.POSITIVE_INFINITY) < CONSENT_SHORTCUT_ARM_MS) return;
    if (result.effect?.kind === "startWithLogin" && messageWaits?.() === true) {
      setState({ ...result.state, messageWaits: true });
      return;
    }
    // The first row became another one just now, so this Enter was meant for the row before it.
    if ((result.effect?.kind === "quickStart" || (currentMode === "choose" && result.effect?.kind === "login")) && Date.now() - firstRowRef.current.at < CONSENT_SHORTCUT_ARM_MS) return;
    const typedEnter = key.return && current.typed === true && current.pending === undefined;
    const command = typedEnter && current.strayLine?.trimStart().startsWith("/") === true && onCommand !== undefined;
    const next = result.effect?.kind === "stray"
      ? { ...result.state, strayLine: (current.strayLine ?? "") + result.effect.text }
      : typedEnter
        ? { ...result.state, strayLine: "", ...(command ? { refusedEnter: false } : {}) }
        : result.state;
    setState(next);
    if (typedEnter) {
      // Enter still never consents to setup. Keep prose boundaries, and dispatch only an
      // explicitly typed slash line through the host's normal command path.
      if (command) onCommand?.(current.strayLine!);
      else if (current.leftOut !== true) onStrayInput?.("\n");
      return;
    }
    if (result.state.step !== current.step || result.state.mode !== current.mode) {
      onStepChange?.(); // a step-scoped notice must not linger onto the next screen
    }
    const effect = result.effect;
    if (!effect) {
      return;
    }
    if (effect.kind === "pickModel") {
      const picked = options[effect.index];
      if (picked) {
        onPickModel(picked.vendor);
      }
    } else if (effect.kind === "addConnector") {
      const picked = connectors[effect.index];
      if (picked) {
        onAddConnector?.(picked.id);
      }
    } else if (effect.kind === "init") {
      onInit();
    } else if (effect.kind === "finish") {
      onFinish();
    } else if (effect.kind === "quickStart") {
      if (quickPick !== undefined) onQuickStart(quickPick);
    } else if (effect.kind === "startWithLogin") {
      onStartWithLogin?.(effect.login);
    } else if (effect.kind === "login") {
      onLogin?.();
    } else if (effect.kind === "skip") {
      onSkip();
    } else if (effect.kind === "stray") {
      onStrayInput?.(effect.text);
    }
  };
  useInput((ch, key) => {
    // Backspace read together with other text erases the character in front of it. A single letter that
    // starts the text may be a key of the wizard, so such text is read whole, and so is a paste.
    const steps = pastingRef.current || carriesPasteMarker(ch) || /[\r\n]/u.test(ch) ? undefined : splitPickerChunk(ch);
    const first = steps?.[0];
    if (steps === undefined || (stateRef.current.typed !== true && first?.kind === "text" && first.text.length < 2)) {
      onKey(ch, key);
      return;
    }
    for (const step of steps) {
      if (step.kind === "text") onKey(step.text, {});
      else onKey("", { backspace: true });
    }
  });

  const mode: WizardMode = state.mode ?? "guided";

  if (remoteOrigin !== undefined) {
    return <RemoteManagedOnboardingNotice theme={theme} origin={remoteOrigin} />;
  }

  const barrier = wizardBarrierLine(state);
  if (mode === "choose") {
    return (
      <ChooseModeScreen
        theme={theme}
        sel={state.modeSel ?? 0}
        pick={quickPick}
        foundLogins={loginRowsRef.current}
        {...(asyncLocalDetected !== undefined ? { asyncLocalDetected } : {})}
        columns={cols}
        {...(barrier !== undefined ? { barrier } : {})}
      />
    );
  }

  const stepName = WIZARD_STEPS[state.step] ?? "welcome";
  const anyConfigured = options.some((o) => o.configured && o.vendor !== "echo");
  // Honest wrap-up title: "you're set" only when a model is actually connected.
  const stepTitle = stepName === "ready" && !anyConfigured ? "almost there" : STEP_TITLES[stepName];

  return (
    <Box flexDirection="column">
      {notice !== undefined && notice.length > 0 ? (
        <Box marginBottom={1}>
          <Text color={theme.muted}>{notice}</Text>
        </Box>
      ) : null}
      <Box marginBottom={1}>
        <StepIndicator theme={theme} step={state.step} />
      </Box>

      <Box borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={2} paddingY={1}>
        <Text bold color={theme.accent}>{stepTitle}</Text>
        <Box marginTop={1} flexDirection="column">
          {stepName === "welcome" ? <WelcomeStep theme={theme} /> : null}
          {stepName === "login" ? <LoginStep theme={theme} options={options} /> : null}
          {stepName === "model" ? <ModelStep theme={theme} options={options} sel={state.modelSel} rows={effectiveRows} /> : null}
          {stepName === "connectors" ? <ConnectorsStep theme={theme} connectors={connectors} sel={state.connectorSel ?? 0} rows={effectiveRows} /> : null}
          {stepName === "index" ? <IndexStep theme={theme} /> : null}
          {stepName === "ready" ? <ReadyStep theme={theme} options={options} readProgress={readProgress} /> : null}
        </Box>
      </Box>

      {barrier !== undefined ? (
        <Box marginTop={1}>
          <Text color={state.refusedEnter === true ? theme.warn : theme.muted}>{barrier}</Text>
        </Box>
      ) : null}
      <Box marginTop={1}>
        <Text color={theme.dim}>
          {state.step >= WIZARD_STEP_COUNT - 1 ? "enter finish" : "enter next"}
          {" · ← back"}
          {" · L log in"}
          {state.step >= WIZARD_STEP_COUNT - 1 ? "" : " · S skip step"}
          {/* W1-11 — honest exit copy: closing persists the decline, so setup won't auto-open again. */}
          {" · esc close — won't auto-open"}
        </Text>
      </Box>
    </Box>
  );
}

function RemoteManagedOnboardingNotice({ theme, origin }: WithTheme & { readonly origin: string }) {
  return (
    <Box flexDirection="column">
      <Text bold color={theme.brand}>{"remote workspace"}</Text>
      <Box marginTop={1} borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={2} paddingY={1}>
        <Text color={theme.text}>{`origin: ${origin}`}</Text>
        <Box marginTop={1} flexDirection="column">
          <Text color={theme.muted}>{"Provider, model, connector, and MCP setup are managed by this remote. Local setup is disabled."}</Text>
          <Text color={theme.muted}>{"Read-only inventory: /connectors | /connectors show <id> | /connectors tools <id> | /webhooks"}</Text>
        </Box>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim}>{"enter or esc close"}</Text>
      </Box>
    </Box>
  );
}

/** The columns the quick row spends before its description: border, padding, arrow, number, title and dash. */
const QUICK_ROW_CHROME = 26;

/**
 * The entry screen: pick the quick (express) or guided (full tour) path. The quick option only
 * promises "use <provider> · <model>" when that pair is ready; otherwise the first option is
 * the one real action — connect a model (opens login). Sign-ins found on this machine stand below, one line each.
 */
function ChooseModeScreen({ theme, sel, pick, foundLogins, asyncLocalDetected, columns = 80, barrier }: WithTheme & { readonly sel: number; readonly pick: QuickStartPick | undefined; readonly foundLogins: readonly ReusableLoginVendor[]; readonly asyncLocalDetected?: TuiModelOption; readonly columns?: number; readonly barrier?: string }) {
  // QA #19 / BUG-019 — Option 2 ("▸ 2. complete setup  — full tour: ... index your project") is 92
  // chars wide inside a 6-col padded border (98 cols total); below 98 cols (including 80x24), stack
  // the description cleanly on its own indented line so columns never wrap and collide.
  const quickDesc = pick !== undefined ? `use ${pick.option.label} · ${pick.modelId} and jump straight into chat` : "";
  const narrow = columns < 98 || quickDesc.length > columns - QUICK_ROW_CHROME;
  const paths: ReadonlyArray<{ readonly key: string; readonly title: string; readonly desc: string }> = pick !== undefined
    ? [
        { key: "quick", title: "quick setup", desc: quickDesc },
        { key: "guided", title: "complete setup", desc: "full tour: log in · pick a model · connect tools · index your project" }
      ]
    : [
        { key: "quick", title: "connect a model", desc: "log in or paste an API key — about a minute (recommended)" },
        { key: "guided", title: "look around first", desc: "take the setup tour — you can connect a model on the way" }
      ];
  return (
    <Box flexDirection="column">
      <Box>
        <Text bold color={theme.brand}>{"▌ omega"}</Text>
        <Text color={theme.muted}>{"   how do you want to start?"}</Text>
      </Box>
      <Box marginTop={1} borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={columns < 56 ? 1 : 2} paddingY={1} {...(narrow ? { width: columns } : {})}>
        {paths.map((p, i) => (
          <Box key={p.key} marginTop={i === 0 ? 0 : 1} flexDirection={narrow ? "column" : "row"}>
            <Box>
              <Text color={i === sel ? theme.accentBright : theme.dim}>{i === sel ? "▸ " : "  "}</Text>
              <Text bold color={i === sel ? theme.accent : theme.text}>{`${i + 1}. ${p.title}`}</Text>
            </Box>
            {narrow
              ? <Box marginLeft={columns < 56 ? 2 : 5}><Text color={theme.muted} wrap="wrap">{p.desc}</Text></Box>
              : <Text color={theme.muted}>{`  — ${p.desc}`}</Text>}
          </Box>
        ))}
        {foundLogins.length > 0 ? (
          <Box marginTop={1} flexDirection="column">
            <Text color={theme.muted} wrap="wrap">{"  found on this machine — used only if you pick it"}</Text>
            {foundLogins.map((login, i) => (
              <Box key={login}>
                <Text color={i + OWN_ROWS === sel ? theme.accentBright : theme.dim}>{i + OWN_ROWS === sel ? "▸ " : "  "}</Text>
                <Text bold color={i + OWN_ROWS === sel ? theme.accent : theme.text}>{`${i + OWN_ROWS + 1}. use your ${foundLoginName(login)}`}</Text>
              </Box>
            ))}
          </Box>
        ) : null}
        {asyncLocalDetected !== undefined ? (
          <Box marginTop={1}>
            <Text color={theme.dim}>{`ℹ ${asyncLocalDetected.label} (${asyncLocalDetected.defaultModel}) detected locally — pick it in option 2 or /model ${asyncLocalDetected.vendor}`}</Text>
          </Box>
        ) : null}
      </Box>
      {barrier !== undefined ? (
        <Box marginTop={1}>
          <Text color={theme.muted}>{barrier}</Text>
        </Box>
      ) : null}
      <Box marginTop={1}>
        <Text color={theme.dim}>{narrow
          ? `↑/↓ or 1-${OWN_ROWS + foundLogins.length} select · enter choose · L log in · esc`
          : `↑/↓ or 1-${OWN_ROWS + foundLogins.length} select · enter choose · L log in · esc close`}</Text>
      </Box>
    </Box>
  );
}

function LoginStep({ theme, options }: WithTheme & { readonly options: readonly TuiModelOption[] }) {
  const configured = options.find((o) => o.configured && o.vendor !== "echo");
  return (
    <Box flexDirection="column">
      <Text color={theme.text}>
        {configured ? `✓ signed in — ${configured.label} is ready.` : "no model connected yet — log in to use a real one."}
      </Text>
      <Box marginTop={1} flexDirection="column">
        <Text color={theme.muted}>{configured
          ? "press L to add another provider, or Enter to continue."
          : "press Enter (or L) to connect a model — reuse a saved login, browser OAuth, or paste an API key."}</Text>
        <Text color={theme.muted}>{configured
          ? ""
          : "this is not org sign-in. that's `omega account login` (email code or --password). S skips; /login anytime."}</Text>
      </Box>
    </Box>
  );
}

function WelcomeStep({ theme }: WithTheme) {
  return (
    <Box flexDirection="column">
      <Box>
        <Text bold color={theme.brand}>{"▌ omega"}</Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.text}>{"your terminal agent — work on tasks, run tools, and inspect project memory."}</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Text color={theme.muted}>{"this setup signs you in, picks a model, connects tools, and offers a project scan — about a minute."}</Text>
        <Text color={theme.muted}>{"you can change anything later — nothing is locked in."}</Text>
      </Box>
    </Box>
  );
}

/**
 * The "what Omega can do" step — PLAIN-LANGUAGE benefits, not command jargon (O5). A non-technical user
 * shouldn't need to know `/forge` etc. to feel the value; capability/command discovery happens later, after
 * the first success. Benefit-framed, second person.
 */

function ModelStep({ theme, options, sel, rows }: WithTheme & { readonly options: readonly TuiModelOption[]; readonly sel: number; readonly rows?: number }) {
  const recommendedVendor = recommendedModelVendor(options)?.vendor;
  const win = onboardingModelStepWindow(options.length, sel, rows);
  const shown = options.slice(win.start, win.start + win.count);
  const below = options.length - win.start - shown.length;
  return (
    <Box flexDirection="column">
      <Text color={theme.muted}>{"choose where your agent thinks from. ● ready · ○ needs a key."}</Text>
      <Box marginTop={1} flexDirection="column">
        {options.length === 0 ? (
          <Text color={theme.muted}>{"no models available"}</Text>
        ) : (
          <>
            {win.start > 0 ? <Text color={theme.dim}>{`  ↑ ${win.start} more`}</Text> : null}
            {shown.map((option, offset) => {
              const i = win.start + offset;
              return (
                <ModelPickerRow
                  key={option.vendor}
                  theme={theme}
                  option={option}
                  index={i}
                  active={sel === i}
                  recommended={option.vendor === recommendedVendor}
                  singleLine={win.windowed}
                />
              );
            })}
            {below > 0 ? <Text color={theme.dim}>{`  ↓ ${below} more`}</Text> : null}
          </>
        )}
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim}>{"↑/↓ or 1-9 select · enter use this model"}</Text>
      </Box>
    </Box>
  );
}

/** Widest connector name the column reserves. `Browser (Playwright)` is 20 and must fit whole. */
const CONNECTOR_NAME_WIDTH = 20;

/**
 * Fit a connector name to its column: clamp when too long, pad when too short, and ALWAYS leave a
 * trailing space so the summary beside it can never touch the name.
 */
function fitConnectorName(label: string): string {
  return label.length > CONNECTOR_NAME_WIDTH
    ? `${label.slice(0, CONNECTOR_NAME_WIDTH - 1)}…`
    : label;
}

/** Connect tools (MCP servers): the connector catalog's recipes (`listConnectors`), during onboarding. */
function ConnectorsStep({ theme, connectors, sel, rows }: WithTheme & { readonly connectors: readonly WizardConnectorOption[]; readonly sel: number; readonly rows?: number }) {
  const authHint = (auth: string): string =>
    auth === "none" ? "ready" : auth === "oauth" ? "needs an OAuth app" : auth === "local-setup" ? "needs local setup" : "needs a key";
  const win = onboardingModelStepWindow(connectors.length, sel, rows);
  const shown = connectors.slice(win.start, win.start + win.count);
  const below = connectors.length - win.start - shown.length;
  return (
    <Box flexDirection="column">
      <Text color={theme.muted}>{"connect your tools — they become agent capabilities via MCP."}</Text>
      <Box marginTop={1} flexDirection="column">
        {connectors.length === 0 ? (
          <Text color={theme.muted}>{"No connectors yet — you can add app integrations later with /mcp. Press Enter to continue."}</Text>
        ) : (
          <>
            {win.start > 0 ? <Text color={theme.dim}>{`  ↑ ${win.start} more`}</Text> : null}
            {shown.map((c, offset) => {
              const i = win.start + offset;
              return (
                <Box key={c.id}>
                  <Box flexShrink={0}>
                    <Text color={i === sel ? theme.accentBright : theme.dim}>{i === sel ? "▸ " : "  "}</Text>
                    <Text color={c.connected ? theme.success : theme.dim}>{c.connected ? "● " : "○ "}</Text>
                  </Box>
                  <Box width={CONNECTOR_NAME_WIDTH + 2} flexShrink={0}>
                    <Text bold color={i === sel ? theme.accent : theme.text}>{fitConnectorName(c.label)}</Text>
                  </Box>
                  <Box flexGrow={1} flexShrink={1}>
                    <Text color={theme.muted} wrap="truncate-end">{c.summary}</Text>
                  </Box>
                  <Box flexShrink={0}>
                    <Text color={theme.dim}>{c.connected ? "  · connected" : `  · ${authHint(c.auth)}`}</Text>
                  </Box>
                </Box>
              );
            })}
            {below > 0 ? <Text color={theme.dim}>{`  ↓ ${below} more`}</Text> : null}
            {win.windowed ? <Text color={theme.dim}>{`${win.start + 1}-${win.start + shown.length} of ${connectors.length}`}</Text> : null}
          </>
        )}
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim}>{"↑/↓ select · space connect · enter continue · ● connected ○ available"}</Text>
      </Box>
    </Box>
  );
}

function IndexStep({ theme }: WithTheme) {
  return (
    <Box flexDirection="column">
      <Text color={theme.text}>{"index this project so the agent can reason over your code."}</Text>
      <Box marginTop={1} flexDirection="column">
        <Text color={theme.muted}>{"press "}
          <Text color={theme.accentBright} bold>{"i"}</Text>
          <Text color={theme.muted}>{" then enter to run "}</Text>
          <Text color={theme.accent}>{"/init"}</Text>
          <Text color={theme.muted}>{" now (scans files, builds a map),"}</Text>
        </Text>
        <Text color={theme.muted}>{"or press enter to skip and index later."}</Text>
      </Box>
    </Box>
  );
}

function ReadyStep({ theme, options, readProgress }: WithTheme & Pick<OnboardingWizardProps, "options" | "readProgress">) {
  const [progress, setProgress] = useState<GettingStartedProgress>({});
  useEffect(() => {
    let closed = false;
    void readProgress?.().then((read) => { if (!closed) setProgress(read); }).catch(() => undefined);
    return () => { closed = true; };
  }, [readProgress]);
  // S14: the step TITLE already carries the state — don't repeat it in the body. Lead with the action.
  const configured = options.some((o) => o.configured && o.vendor !== "echo");
  return (
    <Box flexDirection="column">
      {configured ? (
        <Box flexDirection="column">
          <Text color={theme.text}>{"ask for anything — a fix, a feature, an investigation."}</Text>
          <Text color={theme.muted}>{"type "}
            <Text color={theme.accent}>{"/help"}</Text>
            <Text color={theme.muted}>{" anytime to see commands."}</Text>
          </Text>
        </Box>
      ) : (
        <Box flexDirection="column">
          <Text color={theme.text}>{"one thing left: no AI model is connected yet."}</Text>
          <Text color={theme.muted}>{"press "}
            <Text color={theme.accentBright} bold>{"L"}</Text>
            <Text color={theme.muted}>{" to log in now — or finish and type "}</Text>
            <Text color={theme.accent}>{"/login"}</Text>
            <Text color={theme.muted}>{" later."}</Text>
          </Text>
        </Box>
      )}
      <Box marginTop={1} flexDirection="column">
        <Text color={theme.text}>{"getting started"}</Text>
        {gettingStartedChecklist(configured, progress).map((item) => (
          <Text key={item.label} color={theme.muted}>
            <Text color={item.complete ? theme.success : theme.dim}>{item.complete ? "✓" : "○"}</Text>
            {` ${item.label} — `}
            <Text color={theme.accent}>{item.command}</Text>
          </Text>
        ))}
        <Text color={theme.dim}>{"Esc closes this checklist · /tour walks through it again."}</Text>
      </Box>
    </Box>
  );
}

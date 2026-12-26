import { Box, Text, useInput, useStdout } from "ink";
import { useRef, useState } from "react";
import { useShownAt } from "../use-shown-at.js";
import { regExpTest } from "../../../own-fields.js";
import type { TuiModelOption, WithTheme } from "../types.js";
import { markOf } from "./choice-hint.js";
import { modelPickerDetail } from "./model-picker-window.js";
import { connectProviderRowLabel } from "./ModelPicker.js";
import { gettingStartedChecklist } from "../../getting-started-checklist.js";
import { CONSENT_SHORTCUT_ARM_MS, consentShortcutsArmed } from "../consent-gesture.js"; import { notYet } from "./approval-keys.js";
import { carriesPasteMarker, sanitizeStrayPromptText } from "../terminal-input.js";
import { splitPickerChunk } from "../picker-input.js";
import { mayStillBeHeld, terminalQuietBefore, wasPressedAgain } from "../terminal-input-guard.js";
import { TYPING_PAUSE_MS } from "../typing-pause.js";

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

/** The action a letter hotkey is waiting to confirm with Enter. */
export type WizardPending = "login" | "skip" | "init";

const STEP_TITLES: Record<WizardStep, string> = {
  welcome: "welcome",
  login: "Omega needs a model to answer",
  model: "Choose a model",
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
   * The user has TYPED here, so Enter no longer decides.
   *
   * Same barrier the trust ceremony keeps: "letters are the user talking, Enter is refused once the
   * user has typed, and only Esc or a navigation key decides." Without it, a first-run session that
   * opens on this screen turns the Enter ending someone's opening sentence into "yes, open a browser
   * and log in" — a decision they never made, from a keystroke that meant "send".
   */
  readonly typed?: boolean;
  /** The last text may hold an API key, so it was not kept; the screen says so. */
  readonly leftOut?: boolean;
  /** Enter was just refused because of {@link WizardState.typed}; the screen says why. */
  readonly refusedEnter?: boolean;
  /**
   * A letter hotkey ASKED for its action; the next Enter performs it and any other key cancels it.
   * The letters are also the first letters of sentences — `L`et me…, `S`how me…, `i`s this… — and
   * this screen replaces the composer, so a single letter used to open a browser login, close setup
   * or start `/init` (measured: typing `list files` on the index step fired /init twice).
   */
  readonly pending?: WizardPending | undefined;
  /** Index into WIZARD_STEPS. */
  readonly step: number;
  /** The sign-in step with nothing connected: 1 when `Skip this step` is marked. */
  readonly loginSel?: number;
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
  | { readonly kind: "login" }
  /**
   * Printable text the user typed here, which this overlay does not own.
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

/** A word of 16 or more characters. The message box shows its text, so such a word, which may be a key, does not go there. */
const MAY_HOLD_A_KEY = /\S{16,}/u;

/** Text that this screen does not own: kept for the message box, or left out when it may hold a key. */
function heard(state: WizardState, text: string): WizardResult {
  const next = { ...state, typed: true, refusedEnter: false, pending: undefined };
  return regExpTest(MAY_HOLD_A_KEY, text)
    ? { state: { ...next, leftOut: true } }
    : { state: { ...next, leftOut: false }, effect: { kind: "stray", text } };
}

/**
 * Pure state transition of the setup tour. The component owns the only `useInput`, so no second handler fights for a key.
 *
 * - Enter and `→` go on, `←` goes back (not beyond the first step). On the sign-in and the model step `↑/↓` mark a line and
 *   Enter takes it; `Skip this step` is one of them. On the last step Enter ends the tour. On the index step `i` arms `/init`
 *   and the next Enter runs it.
 * - Esc and Ctrl-C leave the tour: the host prints a one-line recap of what remains and keeps the answer, so it does not
 *   open by itself again (W1-11).
 * - `S` and `L` from before still skip a step and open the ways to sign in.
 * - Everywhere: printable text is the user TALKING (handed back as `stray`) and disarms Enter and the step keys until an
 *   arrow is pressed. No single letter of a message picks a model, connects a tool or starts `/init`.
 */
export function wizardAction(ch: string, key: WizardKey, input: WizardState, modelCount: number, connectorCount = 0, providerConfigured = false): WizardResult {
  const last = WIZARD_STEP_COUNT - 1;

  // BUG-006: Esc while a letter hotkey (L/S/i) is waiting for Enter cancels ONLY that pending
  // confirmation rather than closing & permanently suppressing the entire onboarding wizard.
  if (key.escape && input.pending !== undefined) {
    return { state: { ...input, pending: undefined } };
  }
  // Esc (when no pending confirmation is open) and Ctrl-C → exit setup (progress recap is the host's job).
  if (key.escape || (key.ctrl === true && ch === "c")) {
    return { state: input, effect: { kind: "skip" } };
  }
  if (key.ctrl === true || key.meta === true) {
    return { state: input };
  }
  // An arrow is an unambiguous act of navigating. The FIRST one after typing only lifts the barrier
  // and moves nothing (consent-gesture rule 6 — `→` on the model step would otherwise
  // decide something); otherwise it cancels a pending letter and does its normal job below.
  const navigating = key.upArrow === true || key.downArrow === true || key.leftArrow === true || key.rightArrow === true;
  if (navigating && (input.typed === true || input.refusedEnter === true)) {
    return { state: { ...input, typed: false, leftOut: false, refusedEnter: false, pending: undefined } };
  }
  const state: WizardState = { ...input, ...(navigating ? { pending: undefined } : {}) };
  const typed = state.typed === true;
  // Paste markers (Ink hands them over as `[200~`/`[201~`) and escape bytes are not the user talking.
  const spoken = sanitizeStrayPromptText(ch);
  const stray = (): WizardResult => spoken !== undefined
    ? heard(state, spoken)
    : { state };
  const skipCurrent = (next: WizardState): WizardResult => next.step >= last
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

  // `S` skips the CURRENT step (on the last step it finishes); `L` opens the
  // login menu from anywhere. UPPERCASE ONLY, and each only ARMS: lowercase letters are text (a bare
  // `l` in "fi[l]es" used to open a browser), and a capital is the first letter of a sentence.
  if (!typed && (ch === "S" || ch === "L")) {
    return { state: { ...state, pending: ch === "S" ? "skip" : "login" } };
  }

  const stepName = WIZARD_STEPS[state.step];

  if (key.leftArrow) {
    return { state: { ...state, step: Math.max(0, state.step - 1) } };
  }

  if (stepName === "login" && !providerConfigured && (key.upArrow === true || key.downArrow === true)) {
    return { state: { ...state, loginSel: key.downArrow === true ? 1 : 0 } };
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
      return { state: { ...state, modelSel: digit - 1 } };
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
    return { state: { ...state, pending: "init" } };
  }

  // Right/Enter → advance (with per-step side effects). The login step advances like any other; `L`
  // (handled above, from anywhere) opens the auth menu — so navigation stays consistent.
  if (key.rightArrow || key.return) {
    // FIX.1 — make the login step ACTIONABLE: if no provider is configured yet, Enter opens login (don't let the
    // user silently skip past the one step that matters). Once configured, Enter advances like any other step.
    if (stepName === "login" && !providerConfigured && state.loginSel !== 1) {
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
  // replaced the composer, so the prose is handed back.
  return stray();
}

/**
 * The one line that explains the barrier, or undefined when there is nothing to explain. Pure. A
 * refused Enter or an armed letter must never be silent — an older screen refused Enter with no
 * word on screen, which reads as "the app is stuck".
 */
export function wizardBarrierLine(state: WizardState): string | undefined {
  if (state.leftOut === true) {
    return "that text is not kept, because it may hold an API key · press an arrow key, then connect a model to enter a key";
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
    return state.step >= WIZARD_STEP_COUNT - 1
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
  /** When present, replace local setup with a truthful remote-management notice. */
  readonly remoteOrigin?: string;
  readonly onPickModel: (vendor: string) => void;
  readonly onAddConnector?: (id: string) => void;
  readonly onInit: () => void;
  readonly onFinish: () => void;
  readonly onSkip: () => void;
  /** Text typed at a step that this overlay does not own — handed to the composer draft. */
  readonly onStrayInput?: (text: string) => void;
  /** Backspace/Delete while the wizard is up: remove the last character of the kept draft. */
  readonly onStrayErase?: () => void;
  readonly onCommand?: (line: string) => void;
  readonly initialState?: WizardState;
  /** The tour opened with the chat: a key in its first {@link CONSENT_SHORTCUT_ARM_MS} was pressed before it was on screen. */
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
 * The setup tour (`/getstarted`, `/tour`, `--onboarding`): welcome, sign-in, model, connectors, project index, ready. A single
 * `useInput` drives every step. It never opens by itself: a chat with nothing connected opens the ways to connect instead.
 */
export function OnboardingWizard({ theme, options, connectors = [], remoteOrigin, onPickModel, onAddConnector, onInit, onFinish, onSkip, onLogin, notice, onStepChange, columns, rows, onStrayInput, onStrayErase, onCommand, initialState, onStateChange, openedItself = false }: OnboardingWizardProps) {
  const [state, setRenderedState] = useState<WizardState>(initialState ?? { step: 0, modelSel: 0, connectorSel: 0 });
  // The key handler reads the LIVE state from a ref. `useInput` re-subscribes in a passive effect, so a
  // key arriving before that effect flushes (fast typing, a loaded machine) ran against the previous
  // screen's state.
  const stateRef = useRef(state);
  const pastingRef = useRef(false);
  const appearedAtRef = useShownAt();
  const navigatedRef = useRef(false);
  /** What to say of a key that came too early to choose something here. */
  const [tooEarly, setTooEarly] = useState<string | undefined>(undefined);
  const setState = (next: WizardState): void => {
    stateRef.current = next;
    setRenderedState(next);
    onStateChange?.(next);
  };
  const { stdout } = useStdout();
  const effectiveRows = rows ?? stdout?.rows;
  /** The model step: the accounts that work now, then `Connect another account or service` and `Skip this step`. */
  const accounts = withAskedModels(options).filter((option) => option.configured && option.vendor !== "echo");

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
    setTooEarly(undefined);
    const wasTooEarly = (): void => setTooEarly(notYet(key.return ? "Enter" : "the arrow", mayStillBeHeld() ? CONSENT_SHORTCUT_ARM_MS : 0));
    // Ink reports terminal Backspace as `backspace` (and Delete as `delete`). These keys edit the
    // draft the wizard has been keeping for the composer; they are never wizard actions. Preserve
    // the typing barrier so erasing cannot turn a sentence into an accidental setup decision.
    if ((key.backspace === true || key.delete === true) && key.meta !== true) {
      // Erase the same character the composer drops, so Enter never sends text the user removed.
      setState({ ...current, strayLine: Array.from(current.strayLine ?? "").slice(0, -1).join("") });
      onStrayErase?.();
      return;
    }
    const providerConfigured = options.some((o) => o.configured && o.vendor !== "echo");
    const pastedText = sanitizeStrayPromptText(ch);
    // A key read this soon was pressed before the guide was on screen: Enter and → decide nothing, the rest is text.
    const early = openedItself && !consentShortcutsArmed({ shownMs: Date.now() - appearedAtRef.current, keyHeld: mayStillBeHeld(), again: wasPressedAgain() });
    if (early && (key.return || key.rightArrow) && current.typed !== true) return wasTooEarly();
    // The Enter of a sentence that began on the screen before this one decides nothing either.
    if (openedItself && key.return && current.typed !== true && !navigatedRef.current && terminalQuietBefore() < TYPING_PAUSE_MS) return wasTooEarly();
    if (!early && (key.upArrow || key.downArrow || key.leftArrow || key.rightArrow)) navigatedRef.current = true;
    const result = pastePayload
      ? pastedText !== undefined ? heard(current, pastedText) : { state: { ...current, refusedEnter: false, pending: undefined } }
      : wizardAction(ch, key, early && pastedText !== undefined ? { ...current, typed: true } : current, accounts.length + 2, connectors.length, providerConfigured);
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
    if (result.state.step !== current.step) {
      onStepChange?.(); // a step-scoped notice must not linger onto the next screen
    }
    const effect = result.effect;
    if (!effect) {
      return;
    }
    if (effect.kind === "pickModel") {
      const picked = accounts[effect.index];
      if (picked) {
        onPickModel(picked.vendor);
      } else if (effect.index === accounts.length) {
        setState({ ...result.state, step: current.step }); // the tour waits at this step
        onLogin?.();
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

  if (remoteOrigin !== undefined) {
    return <RemoteManagedOnboardingNotice theme={theme} origin={remoteOrigin} />;
  }

  const barrier = tooEarly ?? wizardBarrierLine(state);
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
          {stepName === "login" ? <LoginStep theme={theme} options={options} sel={state.loginSel ?? 0} /> : null}
          {stepName === "model" ? <ModelStep theme={theme} accounts={accounts} sel={state.modelSel} rows={effectiveRows} /> : null}
          {stepName === "connectors" ? <ConnectorsStep theme={theme} connectors={connectors} sel={state.connectorSel ?? 0} rows={effectiveRows} /> : null}
          {stepName === "index" ? <IndexStep theme={theme} /> : null}
          {stepName === "ready" ? <ReadyStep theme={theme} options={options} /> : null}
        </Box>
      </Box>

      {barrier !== undefined ? (
        <Box marginTop={1}>
          <Text color={state.refusedEnter === true ? theme.warn : theme.muted}>{barrier}</Text>
        </Box>
      ) : null}
      <Box marginTop={1}>
        <Text color={theme.dim}>
          {/* W1-11 — closing persists the decline, so setup does not open by itself again. */}
          {`Enter ${state.step >= WIZARD_STEP_COUNT - 1 ? "ends setup" : "goes on"} · Esc closes setup`}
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

/** One line of a step that can be chosen. */
function StepLine({ theme, isMarked, words, more }: WithTheme & { readonly isMarked: boolean; readonly words: string; readonly more?: string }) {
  return (
    <Text wrap="truncate-end">
      <Text color={theme.accentBright}>{markOf(isMarked)}</Text>
      <Text color={theme.text} bold={isMarked}>{words}</Text>
      {more !== undefined ? <Text color={theme.muted}>{`  ${more}`}</Text> : null}
    </Text>
  );
}

const SKIP = "Skip this step";

function LoginStep({ theme, options, sel }: WithTheme & { readonly options: readonly TuiModelOption[]; readonly sel: number }) {
  const configured = options.find((o) => o.configured && o.vendor !== "echo");
  return configured !== undefined ? (
    <Text color={theme.text}>{`✓ ${configured.label} is connected.`}</Text>
  ) : (
    <Box flexDirection="column">
      <StepLine theme={theme} isMarked={sel === 0} words="Connect a model" />
      <StepLine theme={theme} isMarked={sel === 1} words={SKIP} />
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

function ModelStep({ theme, accounts, sel, rows }: WithTheme & { readonly accounts: readonly TuiModelOption[]; readonly sel: number; readonly rows?: number }) {
  const win = onboardingModelStepWindow(accounts.length, Math.min(sel, Math.max(0, accounts.length - 1)), rows);
  const below = accounts.length - win.start - win.count;
  return (
    <Box flexDirection="column">
      {accounts.slice(win.start, win.start + win.count).map((option, offset) => (
        <StepLine key={option.vendor} theme={theme} isMarked={sel === win.start + offset} words={option.label} more={modelPickerDetail(option)} />
      ))}
      {below > 0 ? <Text color={theme.dim}>{`  ${below} more below`}</Text> : null}
      <StepLine theme={theme} isMarked={sel === accounts.length} words={connectProviderRowLabel(accounts)} />
      <StepLine theme={theme} isMarked={sel === accounts.length + 1} words={SKIP} />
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

function ReadyStep({ theme, options }: WithTheme & { readonly options: readonly TuiModelOption[] }) {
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
        {gettingStartedChecklist(configured).map((item) => (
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

import { withAskedModels } from "../setup-pick.js";

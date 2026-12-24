import { Box, Static, Text } from "ink";
import { Component, Fragment, type ReactNode } from "react";
import { formatChatClosedByCrash, namesResumeCommand } from "../turn-error-copy.js";
import { safeTuiErrorDetail } from "../error-safety.js";
import { fileTuiPreferencesStore, seedTuiAppearance, tuiPreferencesFilePath } from "../preferences.js";
import { DEFAULT_TUI_THEME_NAME, detectColorCapability, plainTuiTheme, resolveTuiTheme, type TuiTheme } from "../theme.js";

export interface TuiCrashBoundaryProps {
  readonly children?: ReactNode;
  /**
   * Fires once per crash with the redacted one-line cause, after the card has been committed. The
   * third argument is true when this boundary will perform its one allowed presentation reset;
   * callers can capture telemetry without exiting on that first attempt. Never throws itself.
   */
  readonly onCrash?: (detail: string, error?: unknown, recoverable?: boolean) => void;
  /** Reset the children once after the first crash, without remounting this boundary. */
  readonly recoverOnce?: boolean;
  /** After the reset failed too: what to show instead of the children. Without it the second crash is final. */
  readonly fallback?: () => ReactNode;
  readonly onFallback?: () => void;
  /** What will be printed on exit, for a card that says whether the command to come back is in it. */
  readonly exitText?: () => string;
  /**
   * The palette to draw the card in. Omitted (as entry.tsx does), the card reads the palette the chat
   * opens on: see {@link crashCardTheme}. `NO_COLOR` wins over it either way.
   */
  readonly theme?: TuiTheme;
  /** Where `NO_COLOR` and the preferences file are looked up; `process.env` when omitted, as for the App. */
  readonly env?: NodeJS.ProcessEnv;
}

interface TuiCrashBoundaryState {
  readonly detail: string | undefined;
  readonly resetKey?: number;
  readonly fallback?: boolean;
  readonly recoveryNotice?: string;
}

/**
 * The palette the crash card is drawn in. The boundary sits outside the App, so it
 * cannot see the App's live theme; it uses the same sources the App seeds from:
 *   - `NO_COLOR` set (non-empty): the plain palette, whatever else is given;
 *   - else the `theme` handed to the boundary, when one is;
 *   - else the saved theme and skin (`~/.omega/tui-preferences.json`, which `/theme`, `/skin` and
 *     `/access` write on every change), resolved as at launch; a fresh install's `auto` follows the
 *     background registered at launch.
 * The card takes that palette's `danger` for its border and title. The plain palette's `danger` is
 * `bold`, so under `NO_COLOR` or `/theme plain` the card writes no colour code: bold and the `✗` glyph
 * mark it. A theme that could not be saved, or a configurator preview not yet kept, is not seen here.
 * Never throws: an unreadable or corrupt preferences file counts as none saved (the launch default).
 */
export function crashCardTheme(options: { readonly theme?: TuiTheme; readonly env?: NodeJS.ProcessEnv } = {}): TuiTheme {
  const env = options.env ?? process.env;
  if (detectColorCapability(env) === "mono") {
    return plainTuiTheme;
  }
  if (options.theme !== undefined) {
    return options.theme;
  }
  try {
    const saved = fileTuiPreferencesStore(tuiPreferencesFilePath(env), env).load();
    return seedTuiAppearance(saved, { noColor: false, fallbackTheme: resolveTuiTheme(DEFAULT_TUI_THEME_NAME) }).theme;
  } catch {
    return plainTuiTheme;
  }
}

/**
 * The one error boundary around the TUI app tree (audit: a component throw used to reject Ink's
 * `waitUntilExit` into a `finally { exitProcess(0) }` — the UI vanished and the shell saw SUCCESS).
 * A throw now renders this card — what happened, the redacted cause, the next step — matching the
 * turn-error-copy conventions, and the host exits non-zero instead of pretending a clean quit. The
 * card is drawn in {@link crashCardTheme}: the theme's own danger colour, no colour at all under
 * `NO_COLOR` or the plain theme.
 */
export class TuiCrashBoundary extends Component<TuiCrashBoundaryProps, TuiCrashBoundaryState> {
  override state: TuiCrashBoundaryState = { detail: undefined, resetKey: 0 };
  private recoveryAttempted = false;
  private fallbackShown = false;

  /** What the next crash leads to. */
  private nextStep(): "reset" | "fallback" | "final" {
    if (this.props.recoverOnce !== true || this.fallbackShown) return "final";
    if (!this.recoveryAttempted) return "reset";
    return this.props.fallback === undefined ? "final" : "fallback";
  }

  static getDerivedStateFromError(error: unknown): TuiCrashBoundaryState {
    return { detail: safeTuiErrorDetail(error) };
  }

  override componentDidCatch(error: unknown): void {
    const detail = safeTuiErrorDetail(error);
    const step = this.nextStep();
    try {
      this.props.onCrash?.(detail, error, step !== "final");
      if (step === "fallback") this.props.onFallback?.();
    } catch {
      // A crash reporter must never crash the crash card.
    }
    if (step === "fallback") {
      this.fallbackShown = true;
      this.setState((state) => ({ detail: undefined, resetKey: (state.resetKey ?? 0) + 1, fallback: true }));
    } else if (step === "reset") {
      this.recoveryAttempted = true;
      this.setState((state) => ({
        detail: undefined,
        resetKey: (state.resetKey ?? 0) + 1,
        recoveryNotice: "↻ reloaded after render error",
      }));
    }
  }

  override render(): ReactNode {
    const { detail, fallback, recoveryNotice, resetKey = 0 } = this.state;
    if (detail === undefined) {
      if (fallback === true) return <>{staticRoot(`shown-${resetKey}`)}{this.props.fallback?.()}</>;
      const children = <Fragment key={resetKey}>{this.props.children}</Fragment>;
      return recoveryNotice === undefined
        ? children
        : <>{staticRoot(`shown-${resetKey}`)}<Box flexDirection="column"><Text>{recoveryNotice}</Text>{children}</Box></>;
    }
    // One frame, until componentDidCatch above puts the next screen up.
    if (this.nextStep() !== "final") return staticRoot(`caught-${resetKey}`);
    const theme = crashCardTheme({
      ...(this.props.theme !== undefined ? { theme: this.props.theme } : {}),
      ...(this.props.env !== undefined ? { env: this.props.env } : {}),
    });
    return (
      <>
        {staticRoot(`closed-${resetKey}`)}
        <Box flexDirection="column" borderStyle="round" borderColor={theme.danger} paddingX={1}>
          <Text color={theme.danger} bold>{"✗ omega chat crashed"}</Text>
          <Text>{formatChatClosedByCrash(detail, this.saved())}</Text>
        </Box>
      </>
    );
  }

  private saved(): boolean {
    try {
      return namesResumeCommand(this.props.exitText?.() ?? "");
    } catch {
      return false;
    }
  }
}

/**
 * Ink keeps a pointer to the last `<Static>` it made and measures it on every frame, also after that element was
 * removed and its memory was given back: the frame after a crash then ended the process with "memory access out of
 * bounds". So whatever replaces the crashed children brings a `<Static>` of its own, made anew each time (`key`).
 */
function staticRoot(key: string): ReactNode {
  return <Static key={key} items={NOTHING}>{() => null}</Static>;
}
const NOTHING: string[] = [];

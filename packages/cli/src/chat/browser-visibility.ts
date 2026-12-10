/**
 * browser-visibility — should THIS chat surface launch a browser the human can SEE and TAKE OVER?
 *
 * The provider default (`headless ?? true`) is correct for a library and is not changed: SDK embedders,
 * the governed agent, the container/CDP tier and the session provider all inherit it. What was wrong is
 * that INTERACTIVE chat never overrode it, so the owner was asked to "take over" a browser that had no
 * window — a `chrome-headless-shell` with no surface at all.
 *
 * This is the one predicate that decides it. Deliberately conservative: anything that is not provably a
 * human sitting at a terminal with a display stays headless, because a failed headful launch on a remote
 * host turns a working browser into a broken one on exactly the machines that cannot complain.
 */

export interface BrowserVisibilitySignals {
  /** True when the surface is attached to a real terminal. */
  readonly isTty: boolean;
  /** True for `--json` / machine-readable output — nobody is watching a window. */
  readonly json: boolean;
  /** True when this runtime is a benchmark/hard-isolated run. Campaigns stay headless, always. */
  readonly benchmarkIsolated: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Node's `process.platform`. Injected so the rule is testable off-host. */
  readonly platform: string;
}

function truthy(value: string | undefined): boolean {
  return value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";
}

/**
 * Whether interactive chat should launch a VISIBLE (headed) browser.
 *
 * Order matters: the explicit kill switch wins over everything, then the explicit force switch (for a
 * remote-desktop host that a display probe would misjudge), then the automatic rules.
 */
export function interactiveBrowserVisible(signals: BrowserVisibilitySignals): boolean {
  const { env } = signals;
  // Explicit operator kill switch. No such knob existed before; a headful default needs one.
  if (truthy(env["OMEGA_BROWSER_HEADLESS"])) { return false; }
  // Campaigns and machine-readable surfaces never get a window, whatever else is true.
  if (signals.benchmarkIsolated || signals.json || !signals.isTty) { return false; }
  // Explicit force, for a host where the automatic display probe is wrong (VNC, remote desktop).
  if (truthy(env["OMEGA_BROWSER_HEADFUL"])) { return true; }
  // An SSH session has a TTY but no screen to draw on.
  if (env["SSH_CONNECTION"] !== undefined || env["SSH_TTY"] !== undefined) { return false; }
  // Common CI markers keep a TTY in some runners; they have no display either.
  if (truthy(env["CI"])) { return false; }
  // On Linux a window needs a display server. macOS and Windows always have one.
  if (signals.platform === "linux" && env["DISPLAY"] === undefined && env["WAYLAND_DISPLAY"] === undefined) {
    return false;
  }
  return true;
}

/** One line for the startup notes / `/browser`, so the operator can see which way it went and why. */
export function browserVisibilityNote(visible: boolean): string {
  return visible
    ? "visible Chromium — you can watch it and take over with `/browser take`"
    : "headless Chromium (set OMEGA_BROWSER_HEADFUL=1 for a window)";
}

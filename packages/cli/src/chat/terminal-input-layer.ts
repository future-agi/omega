/**
 * OMEGA-QA-042 — which keyboard input layer this chat session actually has.
 *
 * One concern: naming the input layer, so `/terminal-setup` reports a capability rather than a
 * probe's side effect.
 *
 * The status was derived as `isTty && usingReadline`. That is a question about READLINE, not about
 * whether the operator can type: the Ink TUI deliberately does not use readline (it reads raw-mode
 * keys itself and passes `usingReadline: false`). So a session that had just accepted a typed slash
 * command, Escape and Enter reported `Terminal: limited — no live keyboard input here`.
 *
 * Naming the layer keeps every existing answer intact — line mode is still `readline`, a piped or
 * redirected stdin is still `none` — and makes the TUI answer true.
 */

/** The layer reading keystrokes: Node's readline (line mode), Ink's raw-mode reader, or nothing. */
export type ChatTerminalInputLayer = "readline" | "ink" | "none";

export interface TerminalInputLayerProbe {
  readonly isTty: boolean;
  /** Line mode's readline interface is attached. */
  readonly usingReadline: boolean;
  /** Set by a surface that owns keyboard input itself — the Ink TUI passes "ink". */
  readonly inputLayer?: ChatTerminalInputLayer;
}

/** The layer in play. An explicitly declared layer wins; otherwise fall back to the readline probe. */
export function resolveTerminalInputLayer(probe: TerminalInputLayerProbe): ChatTerminalInputLayer {
  if (probe.inputLayer !== undefined) {
    return probe.inputLayer;
  }
  return probe.isTty && probe.usingReadline ? "readline" : "none";
}

/** Whether the operator can type into this session right now. */
export function terminalAcceptsKeyboardInput(layer: ChatTerminalInputLayer): boolean {
  return layer !== "none";
}

/** The one-line capability sentence `/terminal-setup` prints. */
export function describeTerminalInputLayer(layer: ChatTerminalInputLayer): string {
  if (layer === "ink") {
    return "Terminal: ready — colors, live keyboard input, and live updates all work here";
  }
  if (layer === "readline") {
    return "Terminal: ready — colors, keyboard input, and live updates all work here";
  }
  return "Terminal: limited — no live keyboard input here; output still works";
}

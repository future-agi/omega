// Single source of truth for delivering a prompt into the chat TUI composer,
// shared by the single-turn (run-task) and multi-turn (run-convo) drivers so
// they can never diverge again. Long or multiline prompts are pasted as one
// raw PTY chunk (clipboard Ctrl-V when available, otherwise the raw text which
// node-pty already frames as a paste); short single-line prompts are typed.
//
// It never emits synthetic mode-2004 bracketed-paste delimiters
// (\x1b[200~ … \x1b[201~): the TUI key parser decodes the trailing \x1b[201~ as
// an Escape keypress (clearing the composer) plus a literal "[201~" typed into
// the emptied box, so the prompt is never echoed.

export function expectsCollapsedPaste(text) {
  return text.length >= 600 || text.split("\n").length >= 8;
}

/**
 * Will delivering `text` go through the MACHINE's clipboard?
 *
 * Exported because the clipboard is a global singleton, so a concurrent shard
 * has to serialize exactly the deliveries that touch it (see
 * `host-exclusive-lock.mjs`) and no others. Deciding that from the same
 * conditions `writePrompt` branches on — rather than a second, drifting copy of
 * them — is what keeps "we locked it" and "it used the clipboard" the same set.
 */
export function usesSystemClipboard(text, requestedMode, proc = process) {
  if (proc.platform !== "darwin") return false;
  if (!(expectsCollapsedPaste(text) || text.includes("\n"))) return false;
  const mode = requestedMode ?? proc.env?.TUI_SIM_PASTE_MODE ?? "clipboard";
  return mode !== "bracketed";
}

/**
 * Build a writePrompt bound to a driver's terminal I/O.
 *
 * @param {object} deps
 * @param {(data: string, meta?: object) => unknown} deps.writeTerm
 * @param {(text: string) => boolean} deps.copyPromptToClipboard
 * @param {{ env?: Record<string, string | undefined> }} [deps.process]
 */
export function createPromptWriter({ writeTerm, copyPromptToClipboard, process: proc = process }) {
  return async function writePrompt(text, requestedMode, meta = {}) {
    if (expectsCollapsedPaste(text) || text.includes("\n")) {
      const mode = requestedMode ?? proc.env.TUI_SIM_PASTE_MODE ?? "clipboard";
      if (mode !== "bracketed" && copyPromptToClipboard(text)) {
        writeTerm("\x16", { ...meta, phase: "paste", mode: "clipboard", key: "ctrl-v" });
        return;
      }
      // node-pty already delivers this as a paste chunk. Synthetic mode-2004
      // delimiters would be split into an Escape plus a literal "[201~" key.
      writeTerm(text, { ...meta, phase: "paste", mode: "raw" });
      return;
    }
    writeTerm(text, { ...meta, phase: "type", mode: "typing" });
  };
}

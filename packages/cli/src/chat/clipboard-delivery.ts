/**
 * OMEGA-QA-043 — one clipboard capability probe, shared by every copy surface.
 *
 * One concern: putting text on the clipboard and reporting which route actually carried it.
 *
 * `/copy` (the TUI pager path) tried OSC-52 and then the OS bridges and reported the route that
 * landed — `✓ copied … to the clipboard`. `/copy-context` went through `copy-surface.ts`, which
 * looks for an injected `io.copyText` that nothing ever provides; it emitted the same OSC-52 escape
 * and then reported `Clipboard bridge unavailable.` So in one terminal, seconds apart, the two
 * commands disagreed about the same clipboard — one of them was wrong every time.
 *
 * Both now call {@link deliverClipboardText}, so the answer comes from one probe and the receipt can
 * only ever state the route that really carried the text.
 */

import { spawnSync } from "../own-programs.js";
import { clipboardWriteCommands, osc52Sequence } from "./tui/osc52.js";

/** How a copy actually landed. `none` means nothing carried it — never report success for this. */
export type ClipboardDelivery = "clipboard" | "osc52" | "none";

/** Keep a clipboard owner from blocking the TUI's copy path indefinitely. */
export const CLIPBOARD_WRITE_TIMEOUT_MS = 500;

export function isSshSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.SSH_CONNECTION?.length ?? 0) > 0 || (env.SSH_TTY?.length ?? 0) > 0;
}

export interface ClipboardDeliveryDeps {
  /** Injected so tests never touch a real clipboard. */
  readonly spawn?: typeof spawnSync;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  /** Writes the OSC-52 escape to the terminal. Omitted (or absent TTY) means OSC-52 is unavailable. */
  readonly writeEscape?: (sequence: string) => void;
  /** Only the clipboard of the terminal, tmux included: no program of this computer is asked (`/copy` in line mode). */
  readonly terminalOnly?: boolean;
}

/**
 * Put `text` on the clipboard by every route available, and return the strongest one that worked.
 * OSC-52 goes first because it is the route that survives SSH and tmux; the OS bridge is preferred
 * in the report when it succeeds, because it is the one that is certain to have landed.
 */
export function deliverClipboardText(text: string, deps: ClipboardDeliveryDeps = {}): ClipboardDelivery {
  const spawn = deps.spawn ?? spawnSync;
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  // In tmux the text goes both ways, for each fails where the other works: tmux hands its buffer on only to a terminal that it
  // knows to have a clipboard (and before 3.2 to none), and it lets an escape through only with `allow-passthrough on`.
  const byTmux = (env.TMUX ?? "") !== "" && tmuxTakes(text, spawn, env);
  const sequence = osc52Sequence(text, { env });
  const escaped = byTmux || (sequence !== undefined && deps.writeEscape !== undefined);
  if (sequence !== undefined && deps.writeEscape !== undefined) {
    deps.writeEscape(sequence);
  }
  if (deps.terminalOnly === true || isSshSession(env)) {
    return escaped ? "osc52" : "none";
  }
  for (const bridge of clipboardWriteCommands(platform)) {
    try {
      // xclip/xsel fork a selection owner that can inherit stdout/stderr. Ignore both pipes so
      // spawnSync does not wait for that owner, and bound every bridge as a final safety net.
      const run = spawn(bridge.cmd, [...bridge.args], {
        input: text,
        stdio: ["pipe", "ignore", "ignore"],
        timeout: CLIPBOARD_WRITE_TIMEOUT_MS,
        windowsHide: true, // a console of its own: the person's keeps its code page
      });
      if (run.error === undefined && run.status === 0) {
        return "clipboard";
      }
    } catch {
      // bridge missing or failed — try the next one
    }
  }
  return escaped ? "osc52" : "none";
}

function tmuxTakes(text: string, spawn: typeof spawnSync, env: NodeJS.ProcessEnv): boolean {
  try {
    const run = spawn("tmux", ["load-buffer", "-w", "-"], { input: text, stdio: ["pipe", "ignore", "ignore"], timeout: CLIPBOARD_WRITE_TIMEOUT_MS, env });
    return run.error === undefined && run.status === 0;
  } catch {
    return false;
  }
}

/** Whether a copy landed at all — the only basis on which a receipt may claim success. */
export function clipboardDeliveryLanded(delivery: ClipboardDelivery): boolean {
  return delivery !== "none";
}

/** One sentence naming the route that carried the text, in the same terms `/copy` uses. */
export function describeClipboardDelivery(delivery: ClipboardDelivery): string {
  if (delivery === "clipboard") {
    return "copied to the clipboard";
  }
  if (delivery === "osc52") {
    return "sent via the terminal's OSC-52 escape — no local clipboard bridge found;"
      + " terminals that support OSC-52 place it on your clipboard";
  }
  return "not copied — no clipboard bridge (pbcopy/xclip/…) and no OSC-52 route";
}

/**
 * An `io.copyText` for a surface whose stdout is NOT the terminal. The TUI captures slash-command
 * output into its transcript, so `/copy-context` wrote its OSC-52 escape into that capture — where
 * the transcript sanitiser stripped it — and then reported "Copied … via the terminal's OSC-52
 * escape". Nothing was copied. This delivers through the real terminal (`writeEscape`) and the OS
 * bridges, and THROWS when no route landed, so the copy surface prints its honest failure receipt
 * (with the text to paste) instead of a success it cannot see.
 */
export function terminalClipboardCopyText(deps: ClipboardDeliveryDeps = {}): (text: string) => void {
  return (text) => {
    if (!clipboardDeliveryLanded(deliverClipboardText(text, deps))) {
      throw new Error("no clipboard route: no pbcopy/xclip/wl-copy/clip and no terminal to carry OSC-52");
    }
  };
}

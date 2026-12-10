import type { ChatCommandIo } from "./types.js";
import { isChatOutputTty } from "./terminal-io.js";

/**
 * The single source of terminal styling for the chat UX. ANSI was previously scattered ad-hoc across
 * surfaces; this module centralizes a small, consistent palette + premium primitives (braille spinner,
 * section rules) so the experience reads as one designed product rather than many independent prints.
 *
 * Every style is a no-op when color is off (non-TTY, NO_COLOR, or `io.color === false`), so piped/JSON
 * output stays clean and tests can assert plain text.
 */

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  italic: "\x1b[3m",
  // Copper / brass — aligned with the Ink forge palette. Truecolor hex; 16-color terminals downsample.
  accent: "\x1b[38;2;212;160;106m",
  accentBright: "\x1b[38;2;232;201;160m",
  success: "\x1b[38;2;196;165;116m",
  warn: "\x1b[33m",
  danger: "\x1b[31m",
  muted: "\x1b[90m" // bright-black / gray — chrome, hints, secondary text
} as const;

/**
 * Resolve whether to emit color. Precedence:
 *   1. explicit `io.color` — a caller decision must not depend on ambient process variables.
 *   2. FORCE_COLOR (truthy, not "0"/"false") → force ON — the escape hatch when TTY detection fails
 *      (IDE terminals, wrappers, some multiplexers report stdout as non-TTY and otherwise get no color).
 *   3. NO_COLOR (present) → force OFF (the NO_COLOR standard).
 *   4. auto: stdout is a TTY.
 */
export function resolveChatColor(io: ChatCommandIo, isTty?: boolean): boolean {
  if (typeof io.color === "boolean") {
    return io.color;
  }
  const env = io.env ?? process.env;
  const force = env.FORCE_COLOR;
  if (force !== undefined && force !== "" && force !== "0" && force !== "false") {
    return true;
  }
  if (env.NO_COLOR !== undefined) {
    return false;
  }
  return isTty ?? isChatOutputTty(io);
}

function wrap(code: string, text: string, color: boolean): string {
  return color ? `${code}${text}${ANSI.reset}` : text;
}

export interface ChatStyle {
  readonly enabled: boolean;
  accent(text: string): string;
  accentBright(text: string): string;
  bold(text: string): string;
  dim(text: string): string;
  muted(text: string): string;
  success(text: string): string;
  warn(text: string): string;
  danger(text: string): string;
  italic(text: string): string;
}

/** Build a style object bound to a color decision. Use one per render so call sites stay terse. */
export function chatStyle(color: boolean): ChatStyle {
  return {
    enabled: color,
    accent: (t) => wrap(ANSI.accent, t, color),
    accentBright: (t) => wrap(ANSI.accentBright, t, color),
    bold: (t) => wrap(ANSI.bold, t, color),
    dim: (t) => wrap(ANSI.dim, t, color),
    muted: (t) => wrap(ANSI.muted, t, color),
    success: (t) => wrap(ANSI.success, t, color),
    warn: (t) => wrap(ANSI.warn, t, color),
    danger: (t) => wrap(ANSI.danger, t, color),
    italic: (t) => wrap(ANSI.italic, t, color)
  };
}

/** Convenience: style bound to an io's color decision. */
export function chatStyleFor(io: ChatCommandIo, isTty?: boolean): ChatStyle {
  return chatStyle(resolveChatColor(io, isTty));
}

/**
 * Premium braille spinner frames (the modern CLI standard) — replaces the old ASCII `- \ | /`.
 * Ten frames give a smooth ~80–100ms cadence.
 */
export const BRAILLE_SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

/** Plain dot-pulse fallback for terminals that render braille poorly (kept available; default is braille). */
export const DOT_SPINNER_FRAMES = ["·", "•", "●", "•"] as const;

/**
 * A labeled section rule: `── label ───────────…` to a target width, styled muted. The premium way to
 * separate panels in a scrolling (non-alt-screen) UI without heavy boxes.
 */
export function sectionRule(label: string, width: number, style: ChatStyle): string {
  const text = label.length > 0 ? `── ${label} ` : "── ";
  const fillCount = Math.max(0, width - text.length);
  const line = `${text}${"─".repeat(fillCount)}`;
  return style.muted(line);
}

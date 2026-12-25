import { backgroundWithoutAsking } from "./tui/terminal-background.js";
import { readablePalette } from "./tui/readable-palette.js";
import type { TuiTheme } from "./tui/theme.js";

/**
 * The colours of the line chat, whose text scrolls through the terminal instead of being drawn as a screen. Secondary
 * text and hints were "bright black" and the faint attribute: several terminal schemes draw the first as their
 * background, and the second halves whatever contrast there was. They are greys now, corrected like every palette
 * (tui/readable-palette.ts) for the background the environment names, and the terminal's own text colour when it names none.
 */
const LINE_PALETTE = {
  accent: "#d4a06a",
  accentBright: "#e8c9a0",
  success: "#c4a574", // copper and brass, as in the forge theme
  warn: "#e5a24b",
  danger: "#e5675e",
  muted: "#a1a1a1",
  dim: "#808080",
};
/** Added and removed lines of a diff, its hunks and its file names. */
const DIFF_PALETTE = { success: "#3fa34d", danger: "#e5675e", accent: "#4d9dff", muted: "#a1a1a1" };
/** What an answer's Markdown and code are drawn with on a dark terminal: its own hues, which a light background washes out. */
const ANSWER_HUES = {
  cyan: "\x1b[36m",
  brightCyan: "\x1b[96m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  magenta: "\x1b[35m",
};
/** The same hues for a light terminal, and for one that does not say, where they must read on black and on white. */
const ANSWER_PALETTE = {
  accent: "#2aa5b8",
  accentBright: "#1b8a9e",
  success: "#3fa34d",
  warn: "#b58900",
  highlight: "#a347ba",
};

export interface LineColours {
  readonly line: Readonly<Record<keyof typeof LINE_PALETTE, string>>;
  readonly diff: Readonly<Record<"added" | "removed" | "hunk" | "header", string>>;
  readonly answer: Readonly<Record<keyof typeof ANSWER_HUES, string>>;
}

const drawn = new Map<string, LineColours>();

/** The escape codes for the terminal this environment describes. */
export function lineColours(env: NodeJS.ProcessEnv = process.env): LineColours {
  const background = backgroundWithoutAsking(env, undefined);
  const exact = /^(?:truecolor|24bit)$/iu.test(env.COLORTERM ?? "");
  const key = `${background ?? "unknown"} ${exact}`;
  let colours = drawn.get(key);
  if (colours === undefined) {
    // Without 24-bit colour a terminal gets one of the 256 fixed ones, which even the sixteen-colour console maps.
    const codes = <T extends object>(palette: T): Readonly<Record<keyof T, string>> => {
      const readable = readablePalette(
        palette as unknown as TuiTheme,
        { background },
        exact ? "truecolor" : "ansi256",
      );
      return Object.fromEntries(
        Object.entries(readable).map(([token, colour]) => [token, foreground(String(colour))]),
      ) as Record<keyof T, string>;
    };
    const diff = codes(DIFF_PALETTE);
    const answer = codes(ANSWER_PALETTE);
    colours = {
      line: codes(LINE_PALETTE),
      diff: { added: diff.success, removed: diff.danger, hunk: diff.accent, header: diff.muted },
      answer:
        background === "dark"
          ? ANSWER_HUES
          : {
              cyan: answer.accent,
              brightCyan: answer.accentBright,
              green: answer.success,
              yellow: answer.warn,
              magenta: answer.highlight,
            },
    };
    drawn.set(key, colours);
  }
  return colours;
}

function foreground(colour: string): string {
  if (colour === "") return ""; // the terminal's own text colour
  if (!colour.startsWith("#")) return `\x1b[38;5;${colour.slice("ansi256(".length, -1)}m`;
  return `\x1b[38;2;${[1, 3, 5].map((at) => Number.parseInt(colour.slice(at, at + 2), 16)).join(";")}m`;
}

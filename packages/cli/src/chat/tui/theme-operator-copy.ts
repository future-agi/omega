/**
 * Operator-facing /theme glosses shown by App.tsx (configurator + slash receipts).
 * Pixels live in theme.ts. These sentences must not advertise aurora / teal / sky /
 * violet / green cyberpunk — those palettes are gone.
 *
 * The default is NEUTRAL (2f7fd399): the console was rewritten to a greyscale ramp with one blue
 * accent and the TUI was the last surface still carrying a hue. The copper description did not
 * disappear — it moved to `forge`, the theme that is actually copper.
 */
export const TUI_THEME_OPERATOR_GLOSSES: Readonly<Record<string, string>> = {
  "future-agi": "dark titanium — electric cobalt and emerald accents (default)",
  "midnight-obsidian": "minimal monochrome high-contrast obsidian",
  "tokyo-night": "classic developer IDE indigo and cyan on midnight",
  "catppuccin-mocha": "warm pastel dark mocha — lavender and sapphire",
  "nord-frost": "cool Nordic arctic slate — frost blue and polar snow",
  "solarized-light": "crisp daylight warm light — solar blue on parchment",
  "paper-light": "clean high-contrast editorial light — ink on warm paper",
  color: "neutral greyscale — one blue accent, matching /app + /console",
  dark: "neutral greyscale (same palette as color)",
  forge: "forge copper — warm dark on stone (the former default)",
  auto: "match the detected terminal background",
  light: "dark ink for a light terminal",
  plain: "monochrome — no accent hues",
  nebula: "dusk ember — dusty rose on coal",
  matrix: "ember on coal",
  ice: "parchment / warm silver"
};

export const TUI_SKIN_OPERATOR_GLOSSES: Readonly<Record<string, string>> = {
  default: "the accent of the active theme"
};

const LYING_HUE = /\baurora\b|\bteal\b|sky-?blue|\bviolet\b|\bfuchsia\b|\bcyberpunk\b|\bgreen\b/i;

export function themeGlossIsHonest(text: string): boolean {
  return !LYING_HUE.test(text);
}

import { existsSync, readdirSync, statSync } from "node:fs";
import { regExpTest } from "../../own-fields.js";
import { connectHomeDir } from "../../connect/store.js";
import os from "node:os";
import path from "node:path";
import { BUILT_IN_THEME_NAMES, setCustomThemeNames } from "./theme-catalog.js";
import type { TuiTheme } from "./theme.js";

/**
 * 7 Handcrafted, High-Contrast TrueColor Designer TUI Themes.
 *
 * Persisted cleanly in `~/.omega/config.json` (`theme` key) and hot-swappable live via `/theme`
 * (zero restart) or `omega theme <name>`.
 */
export type DesignerThemeId =
  | "future-agi"
  | "midnight-obsidian"
  | "tokyo-night"
  | "catppuccin-mocha"
  | "nord-frost"
  | "solarized-light"
  | "paper-light"
  | "dracula"
  | "gruvbox"
  | "rose-pine"
  | "kanagawa"
  | "one-dark"
  | "everforest"
  | "github-dark"
  | "vesper";

export const DEFAULT_DESIGNER_THEME_ID: DesignerThemeId = "future-agi";

export interface DesignerTuiTheme extends TuiTheme {
  readonly id: DesignerThemeId;
  readonly label: string;
  readonly description: string;
  readonly appearance: "dark" | "light";
  readonly isDefault?: boolean;
  /** Terminal canvas background hex (for rich panels, modals, and TrueColor preview). */
  readonly canvas: string;
  /** Raised card / modal surface background hex. */
  readonly surface: string;
  /** Explicit high-contrast primary foreground hex for this theme's surface. */
  readonly fg: string;
  /** Active pill/badge styling. */
  readonly badgeBg: string;
  readonly badgeFg: string;
  readonly activeBadge: string;
  /** Diff styling tokens. */
  readonly diffAdd: string;
  readonly diffRemove: string;
  readonly diffHunk: string;
  /** Code block styling tokens. */
  readonly codeBg: string;
  readonly codeFg: string;
  readonly codeKeyword: string;
  readonly codeString: string;
  readonly codeComment: string;
  /** Modal chrome tokens. */
  readonly modalBorder: string;
  readonly modalBg: string;
  /** 5 signature TrueColor swatch hexes shown in `/theme` interactive swatch picker. */
  readonly swatches: readonly [string, string, string, string, string];
}

export const DESIGNER_TUI_THEMES: Readonly<Record<DesignerThemeId, DesignerTuiTheme>> = {
  "future-agi": {
    id: "future-agi",
    label: "Future AGI",
    description: "First Light × Cutlight ink — crisp neutral surfaces & periwinkle star accent",
    appearance: "dark",
    isDefault: true,
    canvas: "#111217",
    surface: "#1a1c22",
    panel: "#1a1c22",
    raised: "#1a1c22",
    messageBand: "#313546",
    diffAdded: "#182920",
    diffRemoved: "#321f23",
    fg: "#f6f7fb",
    brand: "#f6f7fb",
    accent: "#b8c5e2",
    accentBright: "#eceff8",
    signature: "#a4b4ff",
    code: "#eceff8",
    highlight: "#c3b2f0",
    text: "#d2d5de",
    muted: "#a3a8b8",
    dim: "#8c91a4",
    success: "#8fc9a3",
    warn: "#e8bd80",
    danger: "#e79a9c",
    border: "#4a4f5e",
    glow: "#a4b4ff",
    userPrefix: "#f6f7fb",
    ctxGood: "#8fc9a3",
    ctxWarn: "#e8bd80",
    ctxBad: "#e79a9c",
    badgeBg: "#24262f",
    badgeFg: "#eceff8",
    activeBadge: "#8fc9a3",
    diffAdd: "#8fc9a3",
    diffRemove: "#e79a9c",
    diffHunk: "#a4b4ff",
    codeBg: "#1a1c22",
    codeFg: "#d2d5de",
    codeKeyword: "#c6a0f6",
    codeCall: "#82aaff",
    codeString: "#a6e3a1",
    codeNumber: "#fab387",
    codeType: "#f9e2af",
    codePunctuation: "#9399b2",
    codeComment: "#9399b2",
    thinkingCode: "#9399b2",
    modalBorder: "#a4b4ff",
    modalBg: "#1a1c22",
    swatches: ["#111217", "#1a1c22", "#24262f", "#a4b4ff", "#8fc9a3"]
  },
  "midnight-obsidian": {
    id: "midnight-obsidian",
    label: "Midnight Obsidian",
    description: "Ultra-clean minimal monochrome high-contrast dark",
    appearance: "dark",
    canvas: "#09090b",
    surface: "#141418",
    panel: "#141418",
    fg: "#fafafa",
    brand: "#ffffff",
    accent: "#e4e4e7",
    accentBright: "#ffffff",
    code: "#ffffff",
    highlight: "#d4d4d8",
    text: "#fafafa",
    muted: "#a1a1aa",
    dim: "#71717a",
    success: "#e4e4e7",
    warn: "#fbbf24",
    danger: "#f87171",
    border: "#27272a",
    glow: "#d4d4d8",
    userPrefix: "#ffffff",
    ctxGood: "#e4e4e7",
    ctxWarn: "#fbbf24",
    ctxBad: "#f87171",
    badgeBg: "#27272a",
    badgeFg: "#fafafa",
    activeBadge: "#ffffff",
    diffAdd: "#d4d4d8",
    diffRemove: "#f87171",
    diffHunk: "#a1a1aa",
    codeBg: "#111114",
    codeFg: "#f4f4f5",
    codeKeyword: "#ffffff",
    codeString: "#d4d4d8",
    codeComment: "#71717a",
    modalBorder: "#52525b",
    modalBg: "#141418",
    swatches: ["#09090b", "#141418", "#52525b", "#a1a1aa", "#fafafa"]
  },
  "tokyo-night": {
    id: "tokyo-night",
    label: "Tokyo Night",
    description: "Classic developer IDE neon indigo & cyan on deep midnight",
    appearance: "dark",
    canvas: "#1a1b26",
    surface: "#24283b",
    panel: "#24283b",
    fg: "#c0caf5",
    brand: "#7aa2f7",
    accent: "#7aa2f7",
    accentBright: "#7dcfff",
    code: "#7dcfff",
    highlight: "#bb9af7",
    text: "#c0caf5",
    muted: "#9aa5ce",
    dim: "#565f89",
    success: "#9ece6a",
    warn: "#e0af68",
    danger: "#f7768e",
    border: "#3b4261",
    glow: "#7dcfff",
    userPrefix: "#7dcfff",
    ctxGood: "#9ece6a",
    ctxWarn: "#e0af68",
    ctxBad: "#f7768e",
    badgeBg: "#292e42",
    badgeFg: "#7dcfff",
    activeBadge: "#9ece6a",
    diffAdd: "#9ece6a",
    diffRemove: "#f7768e",
    diffHunk: "#7aa2f7",
    codeBg: "#16161e",
    codeFg: "#c0caf5",
    codeKeyword: "#bb9af7",
    codeString: "#9ece6a",
    codeComment: "#565f89",
    modalBorder: "#7aa2f7",
    modalBg: "#24283b",
    swatches: ["#1a1b26", "#24283b", "#7aa2f7", "#7dcfff", "#bb9af7"]
  },
  "catppuccin-mocha": {
    id: "catppuccin-mocha",
    label: "Catppuccin Mocha",
    description: "Warm pastel dark — lavender, sapphire, mauve & peach",
    appearance: "dark",
    canvas: "#1e1e2e",
    surface: "#28283d",
    panel: "#28283d",
    fg: "#cdd6f4",
    brand: "#cba6f7",
    accent: "#89b4fa",
    accentBright: "#b4befe",
    code: "#b4befe",
    highlight: "#f5c2e7",
    text: "#cdd6f4",
    muted: "#a6adc8",
    dim: "#6c7086",
    success: "#a6e3a1",
    warn: "#fab387",
    danger: "#f38ba8",
    border: "#45475a",
    glow: "#cba6f7",
    userPrefix: "#b4befe",
    ctxGood: "#a6e3a1",
    ctxWarn: "#fab387",
    ctxBad: "#f38ba8",
    badgeBg: "#313244",
    badgeFg: "#b4befe",
    activeBadge: "#a6e3a1",
    diffAdd: "#a6e3a1",
    diffRemove: "#f38ba8",
    diffHunk: "#89b4fa",
    codeBg: "#181825",
    codeFg: "#cdd6f4",
    codeKeyword: "#cba6f7",
    codeString: "#a6e3a1",
    codeComment: "#6c7086",
    modalBorder: "#b4befe",
    modalBg: "#28283d",
    swatches: ["#1e1e2e", "#313244", "#89b4fa", "#cba6f7", "#a6e3a1"]
  },
  "nord-frost": {
    id: "nord-frost",
    label: "Nord Frost",
    description: "Cool Nordic arctic slate with crisp frost & glacier tones",
    appearance: "dark",
    canvas: "#2e3440",
    surface: "#3b4252",
    panel: "#3b4252",
    fg: "#eceff4",
    brand: "#88c0d0",
    accent: "#88c0d0",
    accentBright: "#8fbcbb",
    code: "#8fbcbb",
    highlight: "#81a1c1",
    text: "#eceff4",
    muted: "#d8dee9",
    dim: "#7b88a1",
    success: "#a3be8c",
    warn: "#ebcb8b",
    danger: "#bf616a",
    border: "#4c566a",
    glow: "#88c0d0",
    userPrefix: "#88c0d0",
    ctxGood: "#a3be8c",
    ctxWarn: "#ebcb8b",
    ctxBad: "#bf616a",
    badgeBg: "#434c5e",
    badgeFg: "#eceff4",
    activeBadge: "#88c0d0",
    diffAdd: "#a3be8c",
    diffRemove: "#bf616a",
    diffHunk: "#81a1c1",
    codeBg: "#272c36",
    codeFg: "#eceff4",
    codeKeyword: "#81a1c1",
    codeString: "#a3be8c",
    codeComment: "#7b88a1",
    modalBorder: "#88c0d0",
    modalBg: "#3b4252",
    swatches: ["#2e3440", "#3b4252", "#88c0d0", "#81a1c1", "#a3be8c"]
  },
  "solarized-light": {
    id: "solarized-light",
    label: "Solarized Light",
    description: "Crisp daylight warm light — solar blue on parchment",
    appearance: "light",
    canvas: "#fdf6e3",
    surface: "#eee8d5",
    panel: "#eee8d5",
    fg: "#073642",
    brand: "#268bd2",
    accent: "#268bd2",
    accentBright: "#0b5cab",
    code: "#0b5cab",
    highlight: "#2aa198",
    text: "#073642",
    muted: "#586e75",
    dim: "#657b83",
    success: "#6b7d00",
    warn: "#b58900",
    danger: "#dc322f",
    border: "#cbbfa4",
    glow: "#268bd2",
    userPrefix: "#268bd2",
    ctxGood: "#6b7d00",
    ctxWarn: "#b58900",
    ctxBad: "#dc322f",
    badgeBg: "#e4ddc8",
    badgeFg: "#073642",
    activeBadge: "#2aa198",
    diffAdd: "#6b7d00",
    diffRemove: "#dc322f",
    diffHunk: "#268bd2",
    codeBg: "#f5efdc",
    codeFg: "#073642",
    codeKeyword: "#268bd2",
    codeString: "#2aa198",
    codeComment: "#657b83",
    modalBorder: "#268bd2",
    modalBg: "#eee8d5",
    swatches: ["#fdf6e3", "#eee8d5", "#268bd2", "#2aa198", "#cb4b16"]
  },
  "paper-light": {
    id: "paper-light",
    label: "Paper Light",
    description: "Clean high-contrast editorial light — deep ink on warm paper",
    appearance: "light",
    canvas: "#fafaf9",
    surface: "#f1f0ec",
    panel: "#f1f0ec",
    fg: "#18181b",
    brand: "#1d4ed8",
    accent: "#1d4ed8",
    accentBright: "#1e40af",
    code: "#1e40af",
    highlight: "#0f766e",
    text: "#18181b",
    muted: "#52525b",
    dim: "#71717a",
    success: "#15803d",
    warn: "#b45309",
    danger: "#b91c1c",
    border: "#d4d4d8",
    glow: "#1d4ed8",
    userPrefix: "#1d4ed8",
    ctxGood: "#15803d",
    ctxWarn: "#b45309",
    ctxBad: "#b91c1c",
    badgeBg: "#e4e4e7",
    badgeFg: "#18181b",
    activeBadge: "#1d4ed8",
    diffAdd: "#15803d",
    diffRemove: "#b91c1c",
    diffHunk: "#1d4ed8",
    codeBg: "#f4f4f5",
    codeFg: "#18181b",
    codeKeyword: "#1d4ed8",
    codeString: "#15803d",
    codeComment: "#71717a",
    modalBorder: "#1d4ed8",
    modalBg: "#f1f0ec",
    swatches: ["#fafaf9", "#f1f0ec", "#18181b", "#1d4ed8", "#15803d"]
  },
  dracula: {
    id: "dracula",
    label: "Dracula",
    description: "Classic dark vampire palette — vivid purple, pink, cyan & mint",
    appearance: "dark",
    canvas: "#282a36",
    surface: "#313444",
    panel: "#313444",
    raised: "#3b3f52",
    fg: "#f8f8f2",
    brand: "#bd93f9",
    accent: "#8be9fd",
    accentBright: "#f8f8f2",
    signature: "#bd93f9",
    code: "#f8f8f2",
    highlight: "#ff79c6",
    text: "#f8f8f2",
    muted: "#b6bdd9",
    dim: "#959ec2",
    success: "#50fa7b",
    warn: "#f1fa8c",
    danger: "#ff6e6e",
    border: "#6272a4",
    glow: "#bd93f9",
    userPrefix: "#f8f8f2",
    ctxGood: "#50fa7b",
    ctxWarn: "#f1fa8c",
    ctxBad: "#ff6e6e",
    badgeBg: "#3b3f52",
    badgeFg: "#f8f8f2",
    activeBadge: "#50fa7b",
    diffAdd: "#50fa7b",
    diffRemove: "#ff6e6e",
    diffHunk: "#8be9fd",
    codeBg: "#313444",
    codeFg: "#f8f8f2",
    codeKeyword: "#ff79c6",
    codeCall: "#8be9fd",
    codeString: "#f1fa8c",
    codeNumber: "#bd93f9",
    codeType: "#8be9fd",
    codePunctuation: "#b6bdd9",
    codeComment: "#959ec2",
    thinkingCode: "#959ec2",
    modalBorder: "#bd93f9",
    modalBg: "#313444",
    swatches: ["#282a36", "#313444", "#bd93f9", "#ff79c6", "#50fa7b"]
  },
  gruvbox: {
    id: "gruvbox",
    label: "Gruvbox Dark",
    description: "Warm retro groove — cream ink with ochre, aqua & moss accents",
    appearance: "dark",
    canvas: "#282828",
    surface: "#32302f",
    panel: "#32302f",
    raised: "#3c3836",
    fg: "#ebdbb2",
    brand: "#fabd2f",
    accent: "#83a598",
    accentBright: "#fbf1c7",
    signature: "#fe8019",
    code: "#fbf1c7",
    highlight: "#d3869b",
    text: "#ebdbb2",
    muted: "#bdae93",
    dim: "#a89984",
    success: "#b8bb26",
    warn: "#fabd2f",
    danger: "#fb4934",
    border: "#665c54",
    glow: "#fe8019",
    userPrefix: "#fbf1c7",
    ctxGood: "#b8bb26",
    ctxWarn: "#fabd2f",
    ctxBad: "#fb4934",
    badgeBg: "#3c3836",
    badgeFg: "#fbf1c7",
    activeBadge: "#b8bb26",
    diffAdd: "#b8bb26",
    diffRemove: "#fb4934",
    diffHunk: "#83a598",
    codeBg: "#32302f",
    codeFg: "#ebdbb2",
    codeKeyword: "#fb4934",
    codeCall: "#8ec07c",
    codeString: "#b8bb26",
    codeNumber: "#d3869b",
    codeType: "#fabd2f",
    codePunctuation: "#bdae93",
    codeComment: "#a89984",
    thinkingCode: "#a89984",
    modalBorder: "#fe8019",
    modalBg: "#32302f",
    swatches: ["#282828", "#32302f", "#fabd2f", "#83a598", "#b8bb26"]
  },
  "rose-pine": {
    id: "rose-pine",
    label: "Rosé Pine",
    description: "All natural pine, faux fur and a bit of soho vibes",
    appearance: "dark",
    canvas: "#191724",
    surface: "#1f1d2e",
    panel: "#1f1d2e",
    raised: "#26233a",
    fg: "#e0def4",
    brand: "#ebbcba",
    accent: "#9ccfd8",
    accentBright: "#e0def4",
    signature: "#c4a7e7",
    code: "#e0def4",
    highlight: "#ebbcba",
    text: "#e0def4",
    muted: "#908caa",
    dim: "#908caa",
    success: "#9ccfd8",
    warn: "#f6c177",
    danger: "#eb6f92",
    border: "#524f67",
    glow: "#c4a7e7",
    userPrefix: "#e0def4",
    ctxGood: "#9ccfd8",
    ctxWarn: "#f6c177",
    ctxBad: "#eb6f92",
    badgeBg: "#26233a",
    badgeFg: "#e0def4",
    activeBadge: "#9ccfd8",
    diffAdd: "#9ccfd8",
    diffRemove: "#eb6f92",
    diffHunk: "#c4a7e7",
    codeBg: "#1f1d2e",
    codeFg: "#e0def4",
    codeKeyword: "#c4a7e7",
    codeCall: "#ebbcba",
    codeString: "#f6c177",
    codeNumber: "#eb6f92",
    codeType: "#9ccfd8",
    codePunctuation: "#908caa",
    codeComment: "#908caa",
    thinkingCode: "#908caa",
    modalBorder: "#c4a7e7",
    modalBg: "#1f1d2e",
    swatches: ["#191724", "#1f1d2e", "#c4a7e7", "#ebbcba", "#9ccfd8"]
  },
  kanagawa: {
    id: "kanagawa",
    label: "Kanagawa",
    description: "Inspired by Katsushika Hokusai — sumi ink, wave blue & sakura",
    appearance: "dark",
    canvas: "#1f1f28",
    surface: "#2a2a37",
    panel: "#2a2a37",
    raised: "#363646",
    fg: "#dcd7ba",
    brand: "#7e9cd8",
    accent: "#7fb4ca",
    accentBright: "#dcd7ba",
    signature: "#957fb8",
    code: "#dcd7ba",
    highlight: "#d27e99",
    text: "#dcd7ba",
    muted: "#a6a69c",
    dim: "#938aa9",
    success: "#98bb6c",
    warn: "#e6c384",
    danger: "#ff5d62",
    border: "#54546d",
    glow: "#7e9cd8",
    userPrefix: "#dcd7ba",
    ctxGood: "#98bb6c",
    ctxWarn: "#e6c384",
    ctxBad: "#ff5d62",
    badgeBg: "#363646",
    badgeFg: "#dcd7ba",
    activeBadge: "#98bb6c",
    diffAdd: "#98bb6c",
    diffRemove: "#ff5d62",
    diffHunk: "#7e9cd8",
    codeBg: "#2a2a37",
    codeFg: "#dcd7ba",
    codeKeyword: "#957fb8",
    codeCall: "#7e9cd8",
    codeString: "#98bb6c",
    codeNumber: "#d27e99",
    codeType: "#e6c384",
    codePunctuation: "#a6a69c",
    codeComment: "#938aa9",
    thinkingCode: "#938aa9",
    modalBorder: "#7e9cd8",
    modalBg: "#2a2a37",
    swatches: ["#1f1f28", "#2a2a37", "#7e9cd8", "#957fb8", "#98bb6c"]
  },
  "one-dark": {
    id: "one-dark",
    label: "One Dark",
    description: "Classic Atom / VS Code One Dark Pro syntax palette",
    appearance: "dark",
    canvas: "#282c34",
    surface: "#2f3440",
    panel: "#2f3440",
    raised: "#383e4c",
    fg: "#c0c7d4",
    brand: "#61afef",
    accent: "#61afef",
    accentBright: "#e5e9f0",
    signature: "#c678dd",
    code: "#e5e9f0",
    highlight: "#c678dd",
    text: "#cfd5e2",
    muted: "#9ca3b2",
    dim: "#8c93a3",
    success: "#98c379",
    warn: "#e5c07b",
    danger: "#e06c75",
    border: "#4b5263",
    glow: "#61afef",
    userPrefix: "#e5e9f0",
    ctxGood: "#98c379",
    ctxWarn: "#e5c07b",
    ctxBad: "#e06c75",
    badgeBg: "#383e4c",
    badgeFg: "#e5e9f0",
    activeBadge: "#98c379",
    diffAdd: "#98c379",
    diffRemove: "#e06c75",
    diffHunk: "#61afef",
    codeBg: "#2f3440",
    codeFg: "#cfd5e2",
    codeKeyword: "#c678dd",
    codeCall: "#61afef",
    codeString: "#98c379",
    codeNumber: "#d19a66",
    codeType: "#e5c07b",
    codePunctuation: "#9ca3b2",
    codeComment: "#8c93a3",
    thinkingCode: "#8c93a3",
    modalBorder: "#61afef",
    modalBg: "#2f3440",
    swatches: ["#282c34", "#2f3440", "#61afef", "#c678dd", "#98c379"]
  },
  everforest: {
    id: "everforest",
    label: "Everforest",
    description: "Comfortable, eye-friendly forest green & warm parchment",
    appearance: "dark",
    canvas: "#2d353b",
    surface: "#343f44",
    panel: "#343f44",
    raised: "#3d484d",
    fg: "#e0d5be",
    brand: "#a7c080",
    accent: "#7fbbb3",
    accentBright: "#e5dcc5",
    signature: "#a7c080",
    code: "#e5dcc5",
    highlight: "#d699b6",
    text: "#d3c6aa",
    muted: "#9da9a0",
    dim: "#9da9a0",
    success: "#a7c080",
    warn: "#dbbc7f",
    danger: "#e67e80",
    border: "#56635f",
    glow: "#a7c080",
    userPrefix: "#e5dcc5",
    ctxGood: "#a7c080",
    ctxWarn: "#dbbc7f",
    ctxBad: "#e67e80",
    badgeBg: "#3d484d",
    badgeFg: "#e5dcc5",
    activeBadge: "#a7c080",
    diffAdd: "#a7c080",
    diffRemove: "#e67e80",
    diffHunk: "#7fbbb3",
    codeBg: "#343f44",
    codeFg: "#d3c6aa",
    codeKeyword: "#e67e80",
    codeCall: "#7fbbb3",
    codeString: "#a7c080",
    codeNumber: "#d699b6",
    codeType: "#dbbc7f",
    codePunctuation: "#9da9a0",
    codeComment: "#9da9a0",
    thinkingCode: "#9da9a0",
    modalBorder: "#a7c080",
    modalBg: "#343f44",
    swatches: ["#2d353b", "#343f44", "#a7c080", "#7fbbb3", "#dbbc7f"]
  },
  "github-dark": {
    id: "github-dark",
    label: "GitHub Dark",
    description: "Crisp GitHub Dark Default — electric blue, coral & mint",
    appearance: "dark",
    canvas: "#0d1117",
    surface: "#161b22",
    panel: "#161b22",
    raised: "#21262d",
    fg: "#e6edf3",
    brand: "#58a6ff",
    accent: "#58a6ff",
    accentBright: "#f0f6fc",
    signature: "#58a6ff",
    code: "#f0f6fc",
    highlight: "#d2a8ff",
    text: "#e6edf3",
    muted: "#9198a1",
    dim: "#8b949e",
    success: "#3fb950",
    warn: "#d29922",
    danger: "#f85149",
    border: "#30363d",
    glow: "#58a6ff",
    userPrefix: "#f0f6fc",
    ctxGood: "#3fb950",
    ctxWarn: "#d29922",
    ctxBad: "#f85149",
    badgeBg: "#21262d",
    badgeFg: "#f0f6fc",
    activeBadge: "#3fb950",
    diffAdd: "#3fb950",
    diffRemove: "#f85149",
    diffHunk: "#58a6ff",
    codeBg: "#161b22",
    codeFg: "#e6edf3",
    codeKeyword: "#ff7b72",
    codeCall: "#d2a8ff",
    codeString: "#a5d6ff",
    codeNumber: "#79c0ff",
    codeType: "#ffa657",
    codePunctuation: "#9198a1",
    codeComment: "#8b949e",
    thinkingCode: "#8b949e",
    modalBorder: "#58a6ff",
    modalBg: "#161b22",
    swatches: ["#0d1117", "#161b22", "#58a6ff", "#d2a8ff", "#3fb950"]
  },
  vesper: {
    id: "vesper",
    label: "Vesper",
    description: "Minimal obsidian dark with warm amber & peppermint accents",
    appearance: "dark",
    canvas: "#101010",
    surface: "#1a1a1a",
    panel: "#1a1a1a",
    raised: "#242424",
    fg: "#ffffff",
    brand: "#ffc799",
    accent: "#99ffe4",
    accentBright: "#ffffff",
    signature: "#ffc799",
    code: "#ffffff",
    highlight: "#ffc799",
    text: "#e4e4e4",
    muted: "#a0a0a0",
    dim: "#8e8e8e",
    success: "#99ffe4",
    warn: "#ffc799",
    danger: "#ff8080",
    border: "#404040",
    glow: "#ffc799",
    userPrefix: "#ffffff",
    ctxGood: "#99ffe4",
    ctxWarn: "#ffc799",
    ctxBad: "#ff8080",
    badgeBg: "#242424",
    badgeFg: "#ffffff",
    activeBadge: "#99ffe4",
    diffAdd: "#99ffe4",
    diffRemove: "#ff8080",
    diffHunk: "#ffc799",
    codeBg: "#1a1a1a",
    codeFg: "#e4e4e4",
    codeKeyword: "#ffc799",
    codeCall: "#99ffe4",
    codeString: "#99ffe4",
    codeNumber: "#ffc799",
    codeType: "#e5c07b",
    codePunctuation: "#a0a0a0",
    codeComment: "#8e8e8e",
    thinkingCode: "#8e8e8e",
    modalBorder: "#ffc799",
    modalBg: "#1a1a1a",
    swatches: ["#101010", "#1a1a1a", "#ffc799", "#99ffe4", "#ffffff"]
  }
};

export const DESIGNER_THEME_IDS: readonly DesignerThemeId[] = [
  "future-agi",
  "midnight-obsidian",
  "tokyo-night",
  "catppuccin-mocha",
  "nord-frost",
  "solarized-light",
  "paper-light"
] as const;

/** Additional curated developer themes selectable via `/theme <name>` or `omega theme <name>`. */
export const DEVELOPER_THEME_IDS: readonly DesignerThemeId[] = [
  "dracula",
  "gruvbox",
  "rose-pine",
  "kanagawa",
  "one-dark",
  "everforest",
  "github-dark",
  "vesper"
] as const;

export const DESIGNER_THEME_LIST: readonly DesignerTuiTheme[] = DESIGNER_THEME_IDS.map(
  (id) => DESIGNER_TUI_THEMES[id]
);

export const DEVELOPER_THEME_LIST: readonly DesignerTuiTheme[] = DEVELOPER_THEME_IDS.map(
  (id) => DESIGNER_TUI_THEMES[id]
);

const CUSTOM_THEME_TOKEN_NAMES = [
  "brand",
  "accent",
  "accentBright",
  "highlight",
  "text",
  "muted",
  "dim",
  "success",
  "warn",
  "danger",
  "border",
  "glow",
  "panel",
  "userPrefix",
  "ctxGood",
  "ctxWarn",
  "ctxBad"
] as const;

export interface CustomTuiTheme extends TuiTheme {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly appearance: "dark" | "light";
  readonly source: string;
  /** Tokens changed to black/white to meet the minimum contrast against `panel`. */
  readonly adjustments: readonly string[];
  readonly swatches: readonly [string, string, string, string, string];
}

export interface CustomThemeDiagnostic {
  readonly path: string;
  readonly message: string;
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const CUSTOM_THEME_ID = /^[a-z][a-z0-9-]{0,31}$/;
const CUSTOM_THEME_RESERVED_NAMES = new Set<string>(BUILT_IN_THEME_NAMES);
let customThemeCatalog: ReadonlyMap<string, CustomTuiTheme> = new Map();
let customThemeDiagnostics: readonly CustomThemeDiagnostic[] = [];

/** As the file is loaded, and as `omega theme --json` reports it; the drawing corrects the rest (theme.ts, `readableOnThisTerminal`). */
function adjustedColor(value: string, background: string, minimum: number): string {
  if (!HEX_COLOR.test(value) || contrastRatio(value, background) >= minimum) return value;
  return contrastRatio("#ffffff", background) >= contrastRatio("#000000", background) ? "#ffffff" : "#000000";
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function parseCustomTheme(filePath: string, source: string): { readonly theme?: CustomTuiTheme; readonly diagnostic?: CustomThemeDiagnostic } {
  let raw: Record<string, unknown>;
  try {
    raw = objectRecord(readJsonFileSync(filePath)) ?? {};
  } catch (error) {
    return { diagnostic: { path: filePath, message: error instanceof SyntaxError ? error.message : "invalid JSON" } };
  }
  const stem = path.basename(filePath, ".json").toLowerCase();
  const idRaw = typeof raw.id === "string" ? raw.id : typeof raw.name === "string" ? raw.name : stem;
  const id = idRaw.trim().toLowerCase();
  if (!regExpTest(CUSTOM_THEME_ID, id) || CUSTOM_THEME_RESERVED_NAMES.has(id)) {
    return { diagnostic: { path: filePath, message: `theme id "${idRaw}" must be a new slug (a-z, 0-9, hyphen)` } };
  }
  const tokens = objectRecord(raw.tokens) ?? raw;
  const missing = CUSTOM_THEME_TOKEN_NAMES.filter((key) => typeof tokens[key] !== "string");
  if (missing.length > 0) {
    return { diagnostic: { path: filePath, message: `missing color token(s): ${missing.join(", ")}` } };
  }
  const invalid = CUSTOM_THEME_TOKEN_NAMES.filter((key) => !HEX_COLOR.test(tokens[key] as string));
  if (invalid.length > 0) {
    return { diagnostic: { path: filePath, message: `invalid color token(s): ${invalid.join(", ")}; use #rrggbb values` } };
  }

  const panel = tokens.panel as string;
  const adjustments: string[] = [];
  const normalized: Record<string, string> = {};
  for (const key of CUSTOM_THEME_TOKEN_NAMES) {
    const value = tokens[key] as string;
    const minimum = key === "text" || key === "brand" || key === "userPrefix" ? 4.5 : 3;
    const next = key === "panel" ? value : adjustedColor(value, panel, minimum);
    if (next !== value) adjustments.push(`${key} ${value}→${next}`);
    normalized[key] = next;
  }
  const appearance = raw.appearance === "light" || raw.appearance === "dark"
    ? raw.appearance
    : relativeLuminance(panel) > 0.5 ? "light" : "dark";
  const description = typeof raw.description === "string" && raw.description.trim().length > 0
    ? raw.description.trim()
    : `Custom ${appearance} theme`;
  const label = typeof raw.label === "string" && raw.label.trim().length > 0 ? raw.label.trim() : id;
  const theme = {
    id,
    label,
    description,
    appearance,
    source,
    adjustments,
    brand: normalized.brand!,
    accent: normalized.accent!,
    accentBright: normalized.accentBright!,
    code: normalized.accentBright!,
    highlight: normalized.highlight!,
    text: normalized.text!,
    muted: normalized.muted!,
    dim: normalized.dim!,
    success: normalized.success!,
    warn: normalized.warn!,
    danger: normalized.danger!,
    border: normalized.border!,
    glow: normalized.glow!,
    panel,
    userPrefix: normalized.userPrefix!,
    ctxGood: normalized.ctxGood!,
    ctxWarn: normalized.ctxWarn!,
    ctxBad: normalized.ctxBad!,
    swatches: [panel, normalized.accent!, normalized.highlight!, normalized.success!, normalized.danger!] as [string, string, string, string, string]
  } satisfies CustomTuiTheme;
  return { theme };
}

function themeFilesIn(directory: string, source: string): { readonly themes: readonly CustomTuiTheme[]; readonly diagnostics: readonly CustomThemeDiagnostic[] } {
  let names: string[];
  try {
    names = readdirSync(directory).filter((name) => name.toLowerCase().endsWith(".json")).sort();
  } catch {
    return { themes: [], diagnostics: [] };
  }
  const themes: CustomTuiTheme[] = [];
  const diagnostics: CustomThemeDiagnostic[] = [];
  for (const name of names) {
    const filePath = path.join(directory, name);
    try {
      if (!statSync(filePath).isFile()) continue;
    } catch {
      continue;
    }
    const parsed = parseCustomTheme(filePath, source);
    if (parsed.theme !== undefined) themes.push(parsed.theme);
    if (parsed.diagnostic !== undefined) diagnostics.push(parsed.diagnostic);
  }
  return { themes, diagnostics };
}

function loadCustomThemeCatalog(env: NodeJS.ProcessEnv, plugins: readonly ThemePlugin[]): { readonly themes: readonly CustomTuiTheme[]; readonly diagnostics: readonly CustomThemeDiagnostic[] } {
  const themes: CustomTuiTheme[] = [];
  const diagnostics: CustomThemeDiagnostic[] = [];
  const homeThemes = path.join(path.dirname(resolveOmegaConfigPath(env)), "themes");
  const home = themeFilesIn(homeThemes, "~/.omega/themes");
  themes.push(...home.themes);
  diagnostics.push(...home.diagnostics);
  for (const plugin of plugins) {
    if (!plugin.enabled) continue;
    const pluginThemes = themeFilesIn(path.join(plugin.root, "themes"), `plugin:${plugin.id}/themes`);
    themes.push(...pluginThemes.themes);
    diagnostics.push(...pluginThemes.diagnostics);
  }
  return { themes, diagnostics };
}

/** What an installed plugin's entry says about its themes. */
export interface ThemePlugin {
  readonly id: string;
  readonly root: string;
  readonly enabled: boolean;
}

/**
 * Load the user's own themes and those of the installed plugins. The plugin registry's reader loads @omega/core, which
 * the first chat screen must not wait for, so it is loaded only where a plugin was installed.
 */
export async function configureInstalledThemes(env: NodeJS.ProcessEnv = process.env): Promise<readonly CustomThemeDiagnostic[]> {
  const installed = existsSync(path.join(connectHomeDir(env), "plugins.json"));
  return configureCustomThemes(env, installed ? (await import("../../plugin-store.js")).readPluginRegistry(env).plugins : []);
}

/** Load user and enabled-plugin themes before the TUI mounts. Invalid tokens are adjusted for contrast. */
export function configureCustomThemes(env: NodeJS.ProcessEnv = process.env, plugins: readonly ThemePlugin[] = []): readonly CustomThemeDiagnostic[] {
  const loaded = loadCustomThemeCatalog(env, plugins);
  const byId = new Map<string, CustomTuiTheme>();
  for (const theme of loaded.themes) {
    // A user theme wins over a plugin theme with the same id; otherwise first one wins deterministically.
    if (!byId.has(theme.id) || theme.source === "~/.omega/themes") byId.set(theme.id, theme);
  }
  customThemeCatalog = byId;
  customThemeDiagnostics = loaded.diagnostics;
  setCustomThemeNames([...byId.keys()]);
  return customThemeDiagnostics;
}

export function resolveCustomTheme(name: string | undefined): CustomTuiTheme | undefined {
  return name === undefined ? undefined : customThemeCatalog.get(name.trim().toLowerCase());
}

export function customThemeList(): readonly CustomTuiTheme[] {
  return [...customThemeCatalog.values()];
}

export function customThemeLoadDiagnostics(): readonly CustomThemeDiagnostic[] {
  return customThemeDiagnostics;
}

/** Check whether a string names one of the 7 handcrafted designer themes. */
export function isDesignerThemeId(name: string | undefined): name is DesignerThemeId {
  if (!name) return false;
  return Object.prototype.hasOwnProperty.call(DESIGNER_TUI_THEMES, name.trim().toLowerCase());
}

/** Resolve one of the 7 designer themes by id (case-insensitive), or `undefined`. */
export function resolveDesignerTheme(name: string | undefined): DesignerTuiTheme | undefined {
  if (!name) return undefined;
  const key = name.trim().toLowerCase();
  return isDesignerThemeId(key) ? DESIGNER_TUI_THEMES[key] : undefined;
}

/** Extract extended designer theme tokens from any `TuiTheme` (falls back gracefully for legacy themes). */
export function asDesignerThemeTokens(theme: TuiTheme): DesignerTuiTheme {
  const maybe = theme as Partial<DesignerTuiTheme>;
  if (maybe.id !== undefined && isDesignerThemeId(maybe.id)) {
    return theme as DesignerTuiTheme; // as resolved for this terminal and skin, not the table's entry
  }
  return {
    ...DESIGNER_TUI_THEMES["future-agi"],
    ...theme,
    canvas: theme.panel ?? "",
    surface: theme.panel ?? "",
    activeBadge: theme.success || theme.accent,
    fg: theme.text || "#e6edf3",
    diffAdd: theme.success || "#10b981",
    diffRemove: theme.danger || "#f43f5e",
    diffHunk: theme.accent || "#3b82f6",
    modalBorder: theme.glow || theme.accent || "#3b82f6",
    modalBg: theme.panel ?? "" // no panel, no fill: a dark one under a light terminal's own text colour hides the text
  };
}

/** Resolve `~/.omega/config.json` honoring `OMEGA_HOME`. */
export function resolveOmegaConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const omegaHome = env["OMEGA_HOME"]?.trim();
  if (omegaHome) return path.join(path.resolve(omegaHome), "config.json");
  const home = env["HOME"]?.trim() || env["USERPROFILE"]?.trim() || os.homedir();
  return path.join(path.resolve(home), ".omega", "config.json");
}

export function readConfigRecord(filePath: string): Record<string, unknown> {
  try {
    if (!existsSync(filePath)) return {};
    const parsed: unknown = readJsonFileSync(filePath);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Read the active theme name (`OMEGA_THEME` env override, else persisted `~/.omega/config.json`). */
export function loadPersistedThemeFromConfig(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env["OMEGA_THEME"]?.trim().toLowerCase();
  if (fromEnv && isDesignerThemeId(fromEnv)) return fromEnv;
  const cfgPath = resolveOmegaConfigPath(env);
  const cfg = readConfigRecord(cfgPath);
  const raw = typeof cfg["theme"] === "string" ? cfg["theme"].trim().toLowerCase() : undefined;
  return raw && raw.length > 0 ? raw : undefined;
}

export interface ThemeCliIo {
  readonly stdout: { write(value: string): boolean };
  readonly stderr?: { write(value: string): boolean };
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * CLI handler for `omega theme [list | <name>] [--json]`.
 * Persists the chosen theme in `~/.omega/config.json` and reports the active palette.
 */
export async function themeCliCommand(args: readonly string[], io: ThemeCliIo): Promise<number> {
  const { paletteTable, TUI_THEME_NAMES } = await import("./theme.js");
  const env = io.env ?? process.env;
  await configureInstalledThemes(env);
  const json = args.includes("--json");

  if (args.includes("--help") || args.includes("-h")) {
    io.stdout.write(
      [
        "Usage: omega theme [list | set <name> | reset | <name>] [--json]",
        "",
        `Switch Omega's TUI theme (${TUI_THEME_NAMES.length} total, persisted in ~/.omega/config.json):`,
        ...DESIGNER_THEME_LIST.map((t) => `  ${t.id.padEnd(20)} ${t.description}`),
        `Built-in modes/palettes: ${TUI_THEME_NAMES.filter((name) => !isDesignerThemeId(name)).join(", ")}`,
        ""
      ].join("\n")
    );
    return 0;
  }

  const badFlag = args.find((a) => a.startsWith("-") && a !== "--json" && a !== "--help" && a !== "-h");
  if (badFlag !== undefined) {
    const msg = `Unknown theme option "${badFlag}". Usage: omega theme [list | set <name> | reset | <name>] [--json]`;
    if (json) io.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
    else (io.stderr ?? io.stdout).write(`${msg}\n`);
    return 2;
  }

  const positionals = args.filter((a) => !a.startsWith("-")).map((a) => a.toLowerCase());
  const firstPositional = positionals[0];
  const positional =
    firstPositional === "set"
      ? (positionals[1] ?? "")
      : firstPositional === "reset"
        ? DEFAULT_DESIGNER_THEME_ID
        : firstPositional;
  const current = loadPersistedThemeFromConfig(env) ?? DEFAULT_DESIGNER_THEME_ID;

  if (firstPositional === "set" && (!positional || positional.length === 0)) {
    const msg = `Missing theme name after "set". Choose one of: ${TUI_THEME_NAMES.join(", ")}`;
    if (json) io.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
    else (io.stderr ?? io.stdout).write(`${msg}\n`);
    return 2;
  }

  if (!positional || positional === "list" || positional === "current") {
    const builtInThemeNames = TUI_THEME_NAMES.filter((name) => !isDesignerThemeId(name));
    if (json) {
      io.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            current,
            count: TUI_THEME_NAMES.length,
            availableThemes: TUI_THEME_NAMES,
            configPath: resolveOmegaConfigPath(env),
            themes: DESIGNER_THEME_LIST.map((t) => ({
              id: t.id,
              label: t.label,
              appearance: t.appearance,
              description: t.description,
              swatches: t.swatches,
              active: t.id === current
            })),
            builtInModes: builtInThemeNames.map((name) => ({
              id: name,
              active: name === current
            }))
          },
          null,
          2
        )}\n`
      );
      return 0;
    }

    const lines = [
      `Ω Omega TUI Themes (${TUI_THEME_NAMES.length} total; active: ${current})`,
      ""
    ];
    for (const t of DESIGNER_THEME_LIST) {
      const marker = t.id === current ? "●" : "○";
      const badge = t.appearance === "light" ? "[light]" : "[dark ]";
      lines.push(`  ${marker} ${t.id.padEnd(19)} ${badge}  ${t.description}`);
    }
    lines.push("", `  Built-in modes (${builtInThemeNames.length}): ${builtInThemeNames.join(", ")}`);
    lines.push("", "Switch theme: `omega theme <name>` or `/theme` inside `omega chat`.", "");
    io.stdout.write(lines.join("\n"));
    return 0;
  }

  const designerResolved = resolveDesignerTheme(positional);
  const resolved = designerResolved ?? (TUI_THEME_NAMES.includes(positional)
    ? (() => {
        const pal = paletteTable(positional);
        return {
          id: positional as DesignerThemeId,
          label: positional,
          description: `Built-in ${positional} palette`,
          swatches: [pal.panel ?? "#111318", pal.brand, pal.accent, pal.highlight, pal.success] as const
        };
      })()
    : undefined);
  if (!resolved) {
    const msg = `Unknown theme "${positional}". Choose one of: ${TUI_THEME_NAMES.join(", ")}`;
    if (json) {
      io.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
    } else {
      (io.stderr ?? io.stdout).write(`${msg}\n`);
    }
    return 1;
  }

  const resolvedAppearance = "appearance" in resolved ? resolved.appearance : resolved.id.includes("light") ? "light" : "dark";
  const { savePersistedThemeToConfig } = await import("./theme-config-write.js"); // it loads @omega/core, and the first chat screen reads this file
  const saved = savePersistedThemeToConfig(resolved.id, env);
  if (json) {
    io.stdout.write(
      `${JSON.stringify(
        {
          ok: saved.ok,
          theme: resolved.id,
          label: resolved.label,
          appearance: resolvedAppearance,
          configPath: saved.configPath,
          swatches: resolved.swatches,
          ...(saved.ok ? {} : { error: saved.error ?? `Failed to save theme to ${saved.configPath}` })
        },
        null,
        2
      )}\n`
    );
    return saved.ok ? 0 : 1;
  }

  if (!saved.ok) {
    const detail = saved.error !== undefined && saved.error.length > 0 ? `: ${saved.error}` : "";
    (io.stderr ?? process.stderr).write(
      `Failed to save theme "${resolved.id}" to ${saved.configPath}${detail}\n`
    );
    return 1;
  }

  io.stdout.write(
    [
      `✓ Theme set to ${resolved.label} (${resolved.id}) [${resolvedAppearance}]`,
      `  Palette : ${resolved.swatches.join("  ")}`,
      `  Saved   : ${saved.configPath}`,
      ""
    ].join("\n")
  );
  return 0;
}
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { readJsonFileSync } from "../../json-file.js";
import { contrastRatio, relativeLuminance } from "./readable-palette.js";

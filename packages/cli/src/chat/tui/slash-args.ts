/**
 * Slash-argument pickers (S3). A slash command whose single argument is a small fixed set is a chore to
 * type, so the composer pops a sub-menu of the valid values (a two-step forms flow: pick the command, then
 * pick its value). This module is the PURE core — detection + filtering + the registry — so it is tested
 * deterministically; the Composer wires it to a dropdown.
 *
 * Every value here MUST match what the live command actually accepts (no theater): verified against the
 * real parsers — `/effort`/`/fast` (operator-controls-surface.ts), `/theme` (`TUI_THEME_NAMES`, the App
 * handler's validity gate), `/skin` (`SKIN_NAMES`), `/verbose` aliases and `/mode` (slash.ts),
 * `/indicator` aliases (`SPINNER_STYLES` keys in theme.ts), `/workflow` aliases (workflow-route-override.ts),
 * `/society-mode` aliases (slash.ts), and `/import` (import-config.ts `detectImportSources`).
 * The ui-truth contract test (ui-truth.test.ts) pins every set to its executable source of truth.
 */
import {
  CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER,
  describeChatWorkflowRouteOverride,
} from "../workflow-route-override.js";
import { SPINNER_STYLE_NAMES, TUI_THEME_NAMES } from "./theme.js";
import { TUI_THEME_OPERATOR_GLOSSES } from "./theme-operator-copy.js";
import { SKIN_NAMES } from "./skin.js";

export interface SlashArgChoice {
  readonly value: string;
  readonly summary: string;
}

const WORKFLOW_ROUTE_CHOICES: readonly SlashArgChoice[] = CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER.map((mode) => ({
  value: mode,
  summary: describeChatWorkflowRouteOverride(mode),
}));

const SOCIETY_MODE_CHOICES: readonly SlashArgChoice[] = [
  { value: "elastic", summary: "recommended adaptive multi-agent team routing" },
  { value: "on", summary: "force fixed multi-agent society routing" },
  { value: "auto", summary: "compatibility gate decides direct/fixed/elastic per turn" },
  { value: "off", summary: "turn society routing off" }
];

const VERBOSITY_CHOICES: readonly SlashArgChoice[] = [
  { value: "verbose", summary: "full tool output + thinking" },
  { value: "compact", summary: "truncated (default)" }
];

// Derived from `SPINNER_STYLES` (theme.ts) so every real style is offered and nothing else is.
const INDICATOR_SUMMARIES: Readonly<Record<string, string>> = {
  braille: "braille dots",
  line: "| / - \\ spinner",
  arc: "arc spinner",
  circle: "circle spinner",
  bounce: "bouncing dot",
  dots: "growing dots",
  pulse: "pulsing circle"
};

const INDICATOR_CHOICES: readonly SlashArgChoice[] = SPINNER_STYLE_NAMES.map((name) => ({
  value: name,
  summary: INDICATOR_SUMMARIES[name] ?? "spinner style"
}));

// Derived from `SKIN_NAMES` (skin.ts) so the picker can never drift from what `resolveSkin` accepts.
const SKIN_SUMMARIES: Readonly<Record<string, string>> = {
  default: "standard Omega skin",
  mono: "minimal monochrome skin",
  neon: "high-contrast branded skin",
  paper: "lightweight paper skin"
};

const SKIN_CHOICES: readonly SlashArgChoice[] = SKIN_NAMES.map((name) => ({
  value: name,
  summary: SKIN_SUMMARIES[name] ?? "branding skin"
}));

// Derived from `TUI_THEME_NAMES` (theme.ts) — the exact validity gate the App theme handler applies —
// so ALL live themes (incl. nebula/matrix/ice) are offered, and never one the handler would reject.
//
// The SENTENCES come from `TUI_THEME_OPERATOR_GLOSSES` rather than a second table here. This file
// used to keep its own copy, and the two drifted the moment the default palette changed: the gloss
// module was updated to say "neutral greyscale" while this table still told operators the default
// was "forge copper — warm dark on stone". Two tables describing one set of palettes is the whole
// mechanism, so there is now one.
const THEME_SUMMARIES: Readonly<Record<string, string>> = TUI_THEME_OPERATOR_GLOSSES;

const THEME_CHOICES: readonly SlashArgChoice[] = TUI_THEME_NAMES.map((name) => ({
  value: name,
  summary: THEME_SUMMARIES[name] ?? "color theme"
}));

const MODE_CHOICES: readonly SlashArgChoice[] = [
  { value: "default", summary: "balanced permissions" },
  { value: "auto-edit", summary: "edit autonomously within normal gates" },
  { value: "plan", summary: "plan before taking actions" },
  { value: "full-access", summary: "maximum local autonomy under configured safety" }
];

// Exactly the sources import-config.ts `detectImportSources` can actually read — nothing else is offered.
const IMPORT_CHOICES: readonly SlashArgChoice[] = [
  { value: "hermes", summary: "preview Hermes config import" },
  { value: "openclaw", summary: "preview OpenClaw config import" }
];

const SLASH_ARG_CHOICES: Record<string, readonly SlashArgChoice[]> = {
  "/effort": [
    { value: "low", summary: "least native reasoning" },
    { value: "medium", summary: "default native reasoning" },
    { value: "high", summary: "strong native reasoning" },
    { value: "xhigh", summary: "maximum tier when the model supports it" }
  ],
  "/theme": THEME_CHOICES,
  "/skin": SKIN_CHOICES,
  "/verbose": VERBOSITY_CHOICES,
  "/details": VERBOSITY_CHOICES,
  "/verbosity": VERBOSITY_CHOICES,
  "/workflow": WORKFLOW_ROUTE_CHOICES,
  "/workflow-mode": WORKFLOW_ROUTE_CHOICES,
  "/route": WORKFLOW_ROUTE_CHOICES,
  "/routing": WORKFLOW_ROUTE_CHOICES,
  "/society-mode": SOCIETY_MODE_CHOICES,
  "/societymode": SOCIETY_MODE_CHOICES,
  "/society_mode": SOCIETY_MODE_CHOICES,
  "/fast": [
    { value: "on", summary: "fast-response steering on" },
    { value: "off", summary: "fast-response steering off" },
    { value: "status", summary: "show current state" }
  ],
  "/indicator": INDICATOR_CHOICES,
  "/spinner": INDICATOR_CHOICES,
  "/mode": MODE_CHOICES,
  "/import": IMPORT_CHOICES
};

/** The set of slash commands that have an argument picker (for tests / discovery). */
export const SLASH_ARG_COMMANDS: readonly string[] = Object.keys(SLASH_ARG_CHOICES);

export interface ActiveSlashArg {
  readonly command: string;
  readonly partial: string;
}

/**
 * Detect `"/command <partial>"` where `command` has an argument picker AND there is whitespace after the
 * command name (so it is unambiguous from command-NAME completion, which never has a space). Returns the
 * command + the partial typed so far (empty right after the command). `undefined` when there is no active
 * pickable argument — the composer then shows the command menu or nothing.
 */
export function activeSlashArg(value: string): ActiveSlashArg | undefined {
  const match = /^(\/[a-z][a-z_-]*)\s+(\S*)$/i.exec(value);
  if (match === null) {
    return undefined;
  }
  const command = match[1]!.toLowerCase();
  if (SLASH_ARG_CHOICES[command] === undefined) {
    return undefined;
  }
  return { command, partial: match[2] ?? "" };
}

/** All choices for a command (empty when the command has no picker). */
export function slashArgChoices(command: string): readonly SlashArgChoice[] {
  return SLASH_ARG_CHOICES[command.toLowerCase()] ?? [];
}

/** The choices for an active argument, prefix-filtered by what has been typed so far. */
export function filterSlashArgChoices(arg: ActiveSlashArg): readonly SlashArgChoice[] {
  const all = slashArgChoices(arg.command);
  if (arg.partial.length === 0) {
    return all;
  }
  const prefix = arg.partial.toLowerCase();
  return all.filter((choice) => choice.value.toLowerCase().startsWith(prefix));
}

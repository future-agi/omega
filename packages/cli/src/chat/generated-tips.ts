import { CHAT_COMMAND_PALETTE } from "./command-palette.js";
import { SLASH_CORE_TIER } from "./tui/slash-discovery.js";

/**
 * W3-11 — welcome tips GENERATED from the slash-command palette registry, ranked by what THIS user
 * has never exercised. The whole point is that they can never rot: there is no hand-maintained corpus
 * of tip prose — every tip's words are the command's own registry summary, so a renamed/removed/edited
 * command changes (or drops) its tip automatically. This module owns only two curated *token* lists
 * (which commands are worth surfacing), never any tip TEXT.
 *
 * Pure + IO-free so every ranking/rotation decision is unit-verifiable; the durable "which commands
 * has this user used" signal comes from the caller (the durable input-history lines W1-13 persists).
 */

/** One generated tip: the command, its live registry summary, and the ready-to-print line. */
export interface GeneratedTip {
  /** The slash token, e.g. `/undo`. */
  readonly token: string;
  /** The command's summary, taken verbatim from the palette registry (so it can't rot). */
  readonly summary: string;
  /** The rendered tip line — `tip: try /undo — <summary>`. */
  readonly text: string;
}

/**
 * Tokens NEVER surfaced as a discovery tip: maintainer/release, diagnostics, account/billing, and the
 * hosted-continuation stubs. This is a list of TOKENS, not tip prose — the tip words still come from the
 * registry, so nothing here can rot into a false claim; it only decides eligibility.
 */
export const GENERATED_TIP_EXCLUDED_TOKENS: ReadonlySet<string> = new Set([
  // maintainer / release / diagnostics
  "/release", "/release-notes", "/ship", "/m1-release", "/release-status", "/dogfood", "/readiness",
  "/progress", "/blockers", "/components", "/framework", "/autonomy", "/heapdump", "/debug",
  "/debug-config", "/todos", "/team-onboarding", "/reload-plugins", "/reload-skills", "/experimental",
  "/enable", "/disable", "/hooks", "/terminal-setup", "/parity", "/compat", "/ide", "/powerup",
  // account / billing / provider bootstrap
  "/passes", "/stickers", "/upgrade", "/usage-credits", "/privacy-settings", "/setup-bedrock",
  "/setup-vertex", "/claude-api", "/fewer-permission-prompts", "/yolo", "/logout",
  // low-value display toggles that read as noise in a one-line tip
  "/raw", "/focus", "/scroll-speed", "/color", "/profile", "/unarchive",
  // hosted-continuation stubs (nothing is opened locally)
  "/desktop", "/app", "/teleport", "/tp", "/remote-control", "/rc", "/mobile", "/ios", "/android",
  "/remote",
]);

/**
 * The commands surfaced FIRST when never-used, in descending everyday value. Ordering only — the copy is
 * still the registry's. Anything not listed keeps its registry order after these, so new palette commands
 * still become tips without a code change here. Note: the always-shown core tier (`/undo`, `/diff`,
 * `/add`, …) is deliberately absent — those are advertised by the bare-"/" core view already, so tipping
 * them would double-advertise; the never-used ones among them ride the one-shot first-touch hints instead.
 */
export const GENERATED_TIP_PRIORITY: readonly string[] = [
  "/review", "/run", "/test", "/compact", "/handoff", "/mention", "/plan", "/skills", "/mcp", "/theme",
  "/tasks", "/background", "/history", "/export", "/verbose", "/effort", "/vim", "/fork", "/cost",
  "/route", "/goal", "/correct", "/learned", "/commit",
];

/** The leading slash token of a submitted line (`/undo x` -> `/undo`), lowercased; undefined if not a slash line. */
export function slashCommandToken(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("/") || trimmed.length < 2) {
    return undefined;
  }
  const token = trimmed.split(/\s+/)[0]?.toLowerCase() ?? "";
  // A bare "/" or something like "/path/to/file" (a shell-ish arg) isn't a command token.
  return /^\/[a-z][a-z0-9-]*$/.test(token) ? token : undefined;
}

/** Every slash-command token this user has ever submitted (derived from the durable input history). */
export function usedCommandTokens(historyLines: readonly string[]): ReadonlySet<string> {
  const used = new Set<string>();
  for (const line of historyLines) {
    const token = slashCommandToken(line);
    if (token !== undefined) {
      used.add(token);
    }
  }
  return used;
}

interface GenerateTipsOptions {
  /** Slash tokens the user has already exercised — those commands are dropped (you don't tip a habit). */
  readonly used: ReadonlySet<string>;
  /** The palette registry (name/summary tuples). Defaults to the live {@link CHAT_COMMAND_PALETTE}. */
  readonly registry?: ReadonlyArray<readonly [name: string, summary: string]>;
  /** Tokens never eligible. Defaults to {@link GENERATED_TIP_EXCLUDED_TOKENS}. */
  readonly excluded?: ReadonlySet<string>;
  /** High-value-first ordering for never-used commands. Defaults to {@link GENERATED_TIP_PRIORITY}. */
  readonly priority?: readonly string[];
}

/**
 * The ranked tip list for this user: ONLY commands they have never exercised, best-first. Excludes the
 * always-shown core tier (W1-16/W2 already advertise those — never double-advertise) and the maintainer/
 * account/stub tokens. Each tip's words are the command's live registry summary, so the list can't rot.
 */
export function generateTips(options: GenerateTipsOptions): readonly GeneratedTip[] {
  const registry = options.registry ?? CHAT_COMMAND_PALETTE;
  const excluded = options.excluded ?? GENERATED_TIP_EXCLUDED_TOKENS;
  const priority = options.priority ?? GENERATED_TIP_PRIORITY;
  const coreTier = new Set(SLASH_CORE_TIER.map((command) => command.token));
  const priorityRank = new Map(priority.map((token, index) => [token, index]));

  const candidates: { token: string; summary: string; order: number }[] = [];
  const seen = new Set<string>();
  registry.forEach(([name, summary], registryIndex) => {
    const token = name.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    if (
      token.length === 0 ||
      seen.has(token) ||
      options.used.has(token) ||
      excluded.has(token) ||
      coreTier.has(token) ||
      typeof summary !== "string" ||
      summary.trim().length === 0
    ) {
      return;
    }
    seen.add(token);
    candidates.push({ token, summary: summary.trim(), order: registryIndex });
  });

  return candidates
    .sort((a, b) => {
      const pa = priorityRank.get(a.token) ?? Number.POSITIVE_INFINITY;
      const pb = priorityRank.get(b.token) ?? Number.POSITIVE_INFINITY;
      return pa !== pb ? pa - pb : a.order - b.order;
    })
    .map(({ token, summary }) => ({ token, summary, text: renderTipLine(token, summary) }));
}

/** The one-line tip form — kept in one place so every generated tip reads identically. */
export function renderTipLine(token: string, summary: string): string {
  return `tip: try ${token} — ${summary}`;
}

/**
 * Pick ONE tip deterministically from the ranked list by a rotation seed (e.g. the session/history count),
 * so successive launches surface a fresh never-used command without repeating. `undefined` when the list is
 * empty (this user has exercised everything worth tipping — the welcome then shows no generated tip).
 */
export function pickRotatingTip(tips: readonly GeneratedTip[], seed: number): GeneratedTip | undefined {
  if (tips.length === 0) {
    return undefined;
  }
  const normalized = Number.isFinite(seed) ? Math.abs(Math.trunc(seed)) : 0;
  return tips[normalized % tips.length];
}

/**
 * Convenience for a welcome surface: the rotating tip LINE for this user, or `undefined`. Combines
 * {@link usedCommandTokens} + {@link generateTips} + {@link pickRotatingTip} so a caller only needs the
 * durable history lines and a rotation seed.
 */
export function rotatingWelcomeTip(input: {
  readonly historyLines: readonly string[];
  readonly seed: number;
  readonly registry?: ReadonlyArray<readonly [name: string, summary: string]>;
}): string | undefined {
  const used = usedCommandTokens(input.historyLines);
  const tips = generateTips({
    used,
    ...(input.registry !== undefined ? { registry: input.registry } : {}),
  });
  return pickRotatingTip(tips, input.seed)?.text;
}

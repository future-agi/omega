import { Box, Text, useStdout } from "ink";
import { memo, useEffect, useState } from "react";
import { useSignWidths } from "../ink-widths.js";
import { cutToCells } from "../../cell-width.js";
import { DESIGNER_TUI_THEMES, type DesignerTuiTheme } from "../themes.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { CACHE_TTL_MS, useCacheExpiryClock } from "../cache-expiry-clock.js";
import { formatChatModelLabel, requestedModelName } from "../../session-model-label.js";
import type { TuiStatus, WithTheme } from "../types.js";
import { contextShare } from "../../context-left.js";
import { modelName } from "../../model-name.js";
import { ownField } from "../../../own-fields.js"; import { nameOnScreen } from "../../terminal-text-sanitizer.js";
import {
  LIST_BELOW,
  opensBelow,
  NOTHING_RUNS,
  STAYS,
  TWO_ROWS_FROM,
  contextOnScreen,
  contextPart,
  firstBottomRow,
  fitBottomRow,
  levelPart,
  levelWords,
  needsSentence,
  type BottomPart,
  type BottomTone,
  type RunningNow,
} from "../bottom-rows.js";

/** The effort beside the model, when it is not the ordinary one (`medium`) and the model takes levels. Exported for tests. */
export function statusEffortTag(status: Pick<TuiStatus, "effort" | "effortLevels" | "effortModelDecides">): string | undefined {
  if (status.effortLevels === undefined || status.effortLevels.length === 0 || status.effortModelDecides === true) return undefined;
  const effort = (status.effort ?? "").trim().toLowerCase();
  if (effort.length === 0 || effort === "medium" || !status.effortLevels.includes(effort)) return undefined;
  return effort;
}

/**
 * The fast-tier tag: `» fast` while the route's fast tier is on. Words, not colour alone, so it reads under
 * NO_COLOR and in a monochrome skin. Exported for tests.
 */
export function statusFastTag(status: Pick<TuiStatus, "fast">): string | undefined {
  return status.fast?.on === true ? "» fast" : undefined;
}

/** Spinner cadence (ms). Fast enough to read as motion, slow enough to spare re-renders. */
const SPINNER_TICK_MS = 90;

/** Humanize a token count for the HUD: `840` · `1.5k` · `21k` · `1.2M` — premium/compact, not `tok=21360` debug noise. */
export function fmtTokens(n: number): string {
  if (n < 1000) return String(Math.max(0, Math.round(n)));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Format a session cost for display: `$0.00` · `<$0.01` (sub-cent) · `$0.21` — 2 decimals, no 4-place over-precision. */
export function fmtCost(usd: number): string {
  if (usd <= 0) return "$0.00";
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}


/**
 * Warn only when the current route's prompt-cache lifetime has elapsed. The warning is deliberately
 * derived from the last request and the context estimate, so it disappears while a new request is
 * running and never claims a cold-cache cost when the route does not declare a TTL.
 */
export function cacheExpiryWarning(
  status: Pick<TuiStatus, "busy" | "cacheWriteTtl" | "cacheWriteTracking" | "lastRequestAtMs" | "contextUsed">,
  nowMs = Date.now(),
): string | undefined {
  if (
    status.busy ||
    status.cacheWriteTracking === false ||
    status.cacheWriteTtl === undefined ||
    status.lastRequestAtMs === undefined ||
    status.lastRequestAtMs < 0 ||
    !Number.isFinite(status.lastRequestAtMs) ||
    status.contextUsed === undefined ||
    !Number.isFinite(status.contextUsed) ||
    status.contextUsed <= 0
  ) {
    return undefined;
  }
  const expiresAt = status.lastRequestAtMs + CACHE_TTL_MS[status.cacheWriteTtl];
  if (nowMs < expiresAt) return undefined;
  return `⚠ next turn will re-send ~${fmtTokens(status.contextUsed)} uncached tokens; /compact first?`;
}

/**
 * Compact model label: drop the `claude-` prefix. The `@providerId` suffix is operator plumbing
 * (it made the model read as a machine id, e.g. `gemini-3.5-flash@vertex`) — it now lives only in
 * `/overview` and `/status`, never in the always-on HUD.
 */
function modelLabel(model: string): string {
  const bare = model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
  return bare.replace(/^claude[-_]/, "");
}

/** The name of the model as the second row says it: `Opus 5.6`. */
export function modelOnScreen(status: Pick<TuiStatus, "model" | "keylessFallback">): string {
  return status.keylessFallback === true ? "none yet" : modelName(modelLabel(status.model));
}

/** Keep workspace identity readable without letting an absolute home path consume the HUD. */
export function shortWorkspacePath(workspacePath: string, home = process.env.HOME): string {
  const normalized = workspacePath.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
  const shortened = home !== undefined && home.length > 0 && (normalized === home || normalized.startsWith(`${home}/`))
    ? `~${normalized.slice(home.length)}`
    : normalized;
  return nameOnScreen(shortened.length <= 28 ? shortened : `…${shortened.slice(-27)}`);
}

/** The folder and the branch, for the second row: the name, `shop`, and with `/verbose` the whole way to it. */
export function workspaceStatusLabel(status: Pick<TuiStatus, "workspacePath" | "branch">, whole = false): { readonly folder?: string; readonly branch?: string } {
  const { workspacePath, branch } = status;
  const folder = workspacePath === undefined
    ? undefined
    : (whole ? undefined : workspacePath.replace(/[\\/]+$/u, "").split(/[\\/]/u).at(-1)) || shortWorkspacePath(workspacePath);
  return { ...(folder === undefined ? {} : { folder: nameOnScreen(folder) }), ...(branch === undefined ? {} : { branch: nameOnScreen(branch) }) };
}

/** Plain words for a permission level, for a sentence: "default" says nothing to a new user. Exported for tests. */
export function permissionModeChipLabel(mode: string): string {
  return levelWords(mode);
}

/** Below this balance the credit stands first in its row. */
const LOW_BALANCE_USD = 1;

/** The colour of the context when little is left; before that it is as quiet as the rest. */
function contextColor(status: TuiStatus, theme: WithTheme["theme"]): string | undefined {
  const now = contextOnScreen(status);
  const pct = now?.counted === true ? contextShare(now.spent, now.max) : 0;
  return pct >= 95 ? theme.ctxBad : pct >= 80 ? theme.ctxWarn : undefined;
}

/** The rows begin where the words of the message begin. */
const INDENT = "  ";

/** Everything that has a clock in the first row is told anew once a second, at every motion level. */
const CLOCK_TICK_MS = 1000;

function useClock(active: boolean, motion: MotionLevel, onTick: ((now: number) => void) | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(
    () =>
      subscribeMotion({
        level: motion,
        baseMs: CLOCK_TICK_MS,
        essential: true,
        active,
        onTick: () => {
          const at = Date.now();
          setNow(at);
          onTick?.(at);
        },
      }),
    [motion, active, onTick],
  );
  return active ? Math.max(now, Date.now()) : now;
}

interface SecondRow {
  readonly status: TuiStatus;
  readonly details: boolean;
  readonly columns: number;
  readonly settle: StatusBarSettle | undefined;
  readonly cacheWarning: string | undefined;
  readonly running: RunningNow;
}

/** Where the chat works, the model with its effort, how full the chat is and what it cost. */
function secondBottomRow({ status, details, columns, settle, cacheWarning, running }: SecondRow): readonly BottomPart[] {
  const parts: BottomPart[] = [];
  const add = (id: string, tone: BottomTone, forms: BottomPart["forms"], bold = false): void => {
    parts.push({ id, tone, forms, bold });
  };
  // How the last answer ended stands above it in the chat; here only with /verbose, and never while something still runs.
  const showSettle = details && !status.busy && settle !== undefined && running.helpers + running.works.length === 0 && SETTLE_SHOWN_OVER.has(status.statusLabel ?? "");
  const gateway = status.gateway;
  const low = gateway?.authenticated === true && gateway.balanceUsd !== undefined && gateway.balanceUsd < LOW_BALANCE_USD;
  const sentence = needsSentence(running, low ? `${fmtCost(gateway.balanceUsd!)} credit left` : undefined);
  if (sentence !== undefined) parts.push(sentence);
  // What the person has to know before the next message: signed out, no model. How the last one ended stands in the chat.
  if (!status.busy && !SETTLE_SHOWN_OVER.has(status.statusLabel ?? "") && !SAID_BY_THE_MODEL.has(status.statusLabel ?? ""))
    add("label", "quiet", [[status.statusLabel, 75]]);
  const { folder, branch } = workspaceStatusLabel(status, details);
  if (folder !== undefined) add("folder", "quiet", [[folder, 50]]);
  if (branch !== undefined) parts.push({ id: "branch", tone: "quiet", ...(folder === undefined ? {} : { before: ", " }), forms: [[branch, 20]] });
  if (status.keylessFallback === true) {
    add("model", "warn", [["no model yet", STAYS]]);
  } else {
    // The name, then what was typed for it while that id is current: `Opus 5.6 (from best)`.
    const compact = modelName(modelLabel(status.model));
    const typed = requestedModelName(status.model, status.requestedModel);
    const model = formatChatModelLabel(compact, typed !== undefined && compact.toLowerCase().includes(typed.toLowerCase()) ? undefined : typed);
    const room = Math.max(12, columns - 20);
    const short = cutToCells(compact, room);
    add("model", "strong", [[model, 58], [short, STAYS]]);
    const effort = statusEffortTag(status);
    if (effort !== undefined) add("effort", "quiet", [[`${effort} effort`, 30]]);
    const fast = statusFastTag(status);
    if (fast !== undefined) add("fast", "quiet", [[fast, 32]]);
  }
  if (cacheWarning !== undefined) add("resend", "warn", [[cacheWarning, 45]], true);
  // The money of the chat, its helpers included; where the price of the model is not known, what it used.
  if (status.usedUsd !== undefined) add("money", "quiet", [[fmtCost(status.usedUsd), 40]]);
  else if ((status.usedTokens ?? 0) > 0 && status.keylessFallback !== true) add("money", "quiet", [[`${fmtTokens(status.usedTokens!)} tokens in all`, 5], [`${fmtTokens(status.usedTokens!)} tokens`, 40]]);
  if (gateway !== undefined) {
    if (gateway.authenticated && gateway.balanceUsd !== undefined && !low) add("credit", "quiet", [[`${fmtCost(gateway.balanceUsd)} credit left`, 36]]);
    const who = gateway.userName || gateway.userEmail;
    if (gateway.authenticated) add("account", "quiet", [[`● ${gateway.orgName ? `${who || "Account"} · ${gateway.orgName}` : who || "Gateway"}`, 12]]);
    else add("account", "warn", [["○ Guest · /login", 26]]);
  }
  if (details) {
    const dreaming = ownField(status, "dreaming");
    if (dreaming !== undefined)
      add("dreaming", "quiet", [[ownField(dreaming, "status") === "running" ? "☾ dreaming" : dreaming.enabled ? "☾ dream" : "☾ dream off", 5]]);
    const tools = status.toolCount !== undefined && status.toolCount > 0 ? `${status.toolCount.toLocaleString("en-US")} tools` : undefined;
    if (tools !== undefined) add("tools", "quiet", [[`⚡ ${tools}`, 6]]);
    if ((status.cacheReadInputTokens ?? 0) > 0 || (status.cacheWriteInputTokens ?? 0) > 0)
      add("cache", "quiet", [[`cache ${fmtTokens(status.cacheReadInputTokens ?? 0)}r/${fmtTokens(status.cacheWriteInputTokens ?? 0)}w${status.cacheHitRate === undefined ? "" : ` · ${Math.round(status.cacheHitRate * 100)}% hit`}${status.cacheMissNotice === undefined ? "" : " · ⚠ drop"}`, 28]]);
  }
  if (showSettle)
    add("settle", settle!.outcome === "failed" ? "danger" : "quiet", [...(settle!.details === undefined ? [] : [[settle!.details, 14] as const]), [settle!.text, 15]]);
  return parts;
}

export interface StatusBarProps extends WithTheme {
  readonly status: TuiStatus;
  readonly columns: number;
  /** The height of the window; a low one gets one row. */
  readonly rows?: number;
  /** The keys of a card that owns the keyboard: they stand in place of the second row. */
  readonly keys?: string; /** What the next key does, for a moment: it stands in place of the second row, so that nothing moves. */ readonly said?: string | undefined;
  readonly details?: boolean;
  /** Down opens the list behind the rows now, and the person may not know it yet. */
  readonly more?: boolean;
  /** The file that the first line of that list opens. */
  readonly opens?: string | undefined;
  readonly settle?: StatusBarSettle;
  readonly motion?: MotionLevel;
  /** What runs beside the answer. */
  readonly running?: RunningNow;
  /** A sign-in that waits, in words. */
  readonly signIn?: ((now: number) => string) | undefined;
  /** Called once a second while something runs, so that the owner looks again at what runs. */
  readonly onTick?: (now: number) => void;
  readonly frames?: readonly string[];
  readonly society?: boolean;
  readonly societyCounts?: { readonly agents: number; readonly tools: number };
  readonly costBudgetUsd?: number;
}

/**
 * The rows at the bottom of the chat, always there: what Omega may do, what runs and how much context is left; below it where
 * the chat works, the model and the money. Never more than two rows, and one in a low window; in a narrow one the parts give
 * way in the order of bottom-rows.ts, and level, number, context and model stay. `details` (`/verbose`) adds the figures.
 */
export const StatusBar = memo(function StatusBar({
  theme,
  status,
  columns,
  rows,
  motion = DEFAULT_MOTION_LEVEL,
  keys, said,
  settle,
  details = false,
  more = false,
  opens,
  running = NOTHING_RUNS,
  signIn,
  onTick,
}: StatusBarProps) {
  useSignWidths();
  const { stdout } = useStdout();
  const effectiveColumns = stdout?.isTTY && (stdout.columns ?? 0) > 0 ? Math.min(columns, stdout.columns) : columns;
  const width = Math.max(1, Math.floor(effectiveColumns || 1));
  const statusWidth = stdout?.isTTY === true && stdout.columns === effectiveColumns ? ("100%" as const) : width;
  const { backgroundColor: lightBg, footerTextColor } = resolveStatusBarSurface(theme);
  const bgProps = lightBg !== undefined ? { backgroundColor: lightBg } : {};
  const cacheClockMs = useCacheExpiryClock(status);
  const cacheWarning = details ? cacheExpiryWarning(status, cacheClockMs) : undefined;
  const now = useClock(running.works.length > 0 || running.ended !== undefined || signIn !== undefined, motion, onTick);

  const colorOf = (tone: BottomTone): string => {
    switch (tone) {
      case "warn":
        return theme.warn;
      case "danger":
        return theme.danger;
      case "strong":
        return theme.text;
      case "context":
        return contextColor(status, theme) ?? footerTextColor;
      case "quiet":
        return footerTextColor;
    }
  };
  const row = (parts: readonly BottomPart[]) => (
    <Box width={statusWidth}>
      <Text wrap="truncate-end" {...bgProps}>
        {INDENT}
        {fitBottomRow(parts, width - INDENT.length).map(({ id, tone, bold, before, text }) => (
          <Text key={id} {...bgProps}>
            {before === "" ? null : <Text color={footerTextColor} {...bgProps}>{before}</Text>}
            <Text color={colorOf(tone)} bold={bold} {...bgProps}>{text}</Text>
          </Text>
        ))}
      </Text>
    </Box>
  );

  // `/statusline off` hides the rows. The one exception is the level at which nearly nothing asks: it is no information but a danger, and with it
  // hidden nothing on the screen would say that every action is approved.
  if (status.statusline === false)
    return status.mode === "full-access" || status.temporaryPermissionMode !== undefined ? row([levelPart(status)]) : said === undefined ? null : row(saidRow(said));

  const low = rows !== undefined && rows < TWO_ROWS_FROM;
  const context = contextOnScreen(status);
  const first = firstBottomRow({
    ...status,
    // The second row says it in a sentence when it is there.
    running: low || keys !== undefined ? running : { ...running, needsYou: 0 },
    context: context === undefined ? undefined : contextPart(context, details),
    signIn: signIn?.(now),
    now,
  });
  // A card that owns the keyboard shows its own keys here, in place of the model and the chat.
  if (keys !== undefined)
    return (
      <Box flexDirection="column" width={statusWidth}>
        {low ? null : row(status.mode === undefined ? [{ id: "level", tone: "quiet", forms: [["nothing runs before you answer", STAYS]] }] : first)}
        <Text wrap="wrap" color={footerTextColor} {...bgProps}>{keys}</Text>
      </Box>
    );
  const second = said !== undefined ? saidRow(said) : secondBottomRow({ status, details, columns: width - INDENT.length, settle, cacheWarning, running: low ? { ...running, needsYou: 0 } : running });
  const listBelow = opens !== undefined ? [opensBelow(opens)] : more ? [LIST_BELOW] : [];
  // In one row the model and the chat give way before anything of the first row but its long words.
  if (low)
    return row([...first, ...second.map((part) => ({ ...part, forms: part.forms.map(([text, givesWay]) => [text, givesWay === STAYS ? 47 : givesWay / 10] as const) })), ...listBelow]);
  return (
    <Box flexDirection="column" width={statusWidth}>
      {row([...first, ...listBelow])}
      {row(second)}
    </Box>
  );
});

/**
 * How the last busy period ended, shown at the left of the idle status line until the next one
 * starts: `✓ done in 12s · 3 tools`, `✗ failed after 4s — rate limited`,
 * `■ interrupted after 9s` (use-live-activity.ts). It replaces only the plain closing labels; any
 * other idle label (a login hint, `no backend`) is the more useful thing to show and stays.
 */
export interface StatusBarSettle {
  readonly text: string;
  /** The same with the number of tokens, where there is room. */
  readonly details?: string;
  readonly outcome: "done" | "failed" | "interrupted";
}

/** The name of the model in the same row says it. */
const SAID_BY_THE_MODEL: ReadonlySet<string> = new Set(["model switched", "setup complete", "offline echo — /login"]);
const SETTLE_SHOWN_OVER: ReadonlySet<string> = new Set(["", "ready", "model switched", "interrupted", "failed", "error", "refused", "declined", "cancelled", "command failed"]);

/**
 * Resolves whether the active theme is a light theme that requires an explicit light surface
 * background canvas behind the footer and key hints so dark text stays readable on dark terminals.
 */
export function resolveStatusBarSurface(theme: WithTheme["theme"]): {
  readonly isLightTheme: boolean;
  readonly backgroundColor: string | undefined;
  readonly footerTextColor: string;
} {
  const maybeDesigner = theme as Partial<DesignerTuiTheme>;
  if (maybeDesigner.appearance === "light") {
    return {
      isLightTheme: true,
      backgroundColor: Object.hasOwn(maybeDesigner, "surface") ? (maybeDesigner.surface ?? theme.panel) : theme.panel,
      footerTextColor: theme.text
    };
  }
  const designerTheme = Object.values(DESIGNER_TUI_THEMES).find(
    (candidate) => candidate.text === theme.text && candidate.muted === theme.muted
  );
  const isLightTheme = designerTheme?.appearance === "light";
  return {
    isLightTheme,
    backgroundColor: isLightTheme ? designerTheme?.surface : undefined,
    footerTextColor: isLightTheme ? theme.text : theme.muted
  };
}

function saidRow(said: string): readonly BottomPart[] {
  return [{ id: "said", tone: "quiet", forms: [[said, STAYS]] }];
}

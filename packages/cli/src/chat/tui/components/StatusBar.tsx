import { homedir } from "node:os";
import path from "node:path";
import { Box, Text, useStdout } from "ink";
import { memo, useEffect, useState } from "react";
import { useSignWidths } from "../ink-widths.js";
import { cutToCells } from "../../cell-width.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { CACHE_TTL_MS, useCacheExpiryClock } from "../cache-expiry-clock.js";
import { formatChatModelLabel, requestedModelName } from "../../session-model-label.js";
import type { StatusLineItemId } from "../preferences.js";
import type { ActiveGoalSnapshot } from "@omega/core/goal-loop-policy";
import type { TuiStatus, WithTheme } from "../types.js";
import { contextShare } from "../../context-left.js";
import { insideMargins, marginOf } from "../page.js";
import { rolesOf } from "../theme.js";
import { Row } from "./surface/Row.js";
import { setLiveComposerMode } from "./surface/WriteBox.js";
import { barWords } from "./surface/TrueBar.js";
import type { Tone, Word } from "./surface/Words.js";
import { modelName } from "../../model-name.js"; import { withVoiceNote } from "../../voice-words.js";
import { ownField } from "../../../own-fields.js"; import { nameOnScreen } from "../../terminal-text-sanitizer.js";
import {
  BETWEEN,
  CONTEXT_BAR,
  LIST_BELOW,
  bottomRowCount,
  inOneRow,
  leftThenRight,
  opensBelow,
  NOTHING_RUNS,
  STAYS,
  TWO_ROWS_FROM,
  contextOnScreen,
  contextPart,
  firstBottomRow,
  fitBottomRow,
  levelWords,
  needsSentence,
  type BottomPart,
  type BottomTone,
  type RunningNow,
} from "../bottom-rows.js";

/** The effort beside the model, when the model takes levels and does not decide it itself. Exported for tests. */
export function statusEffortTag(status: Pick<TuiStatus, "effort" | "effortLevels" | "effortModelDecides">): string | undefined {
  if (status.effortLevels === undefined || status.effortLevels.length === 0 || status.effortModelDecides === true) return undefined;
  const effort = (status.effort ?? "").trim().toLowerCase();
  if (effort === "off") return "off";
  return effort.length === 0 || !status.effortLevels.includes(effort) ? undefined : effort;
}

/**
 * `fast` while Fast is on, on every model. A word, not colour alone, so it reads under NO_COLOR and in a
 * monochrome skin. Exported for tests.
 */
export function statusFastTag(status: Pick<TuiStatus, "fast" | "speed">): string | undefined {
  return (status.speed ?? status.fast)?.on === true ? "fast" : undefined;
}

/**
 * Compact Menlo-safe GOAL badge for StatusBar ONLY when a goal is active / verifying / paused / recovering.
 * Pure inline helper (zero runtime imports) so fast-boot / first-screen bundle adds 0 bytes.
 */
export function activeGoalStatusBadge(
  goal: ActiveGoalSnapshot | undefined,
): { readonly short: string; readonly long: string; readonly tone: BottomTone } | undefined {
  if (goal === undefined || goal.objective.trim().length === 0) return undefined;
  if (
    goal.status !== "active" &&
    goal.status !== "verifying" &&
    goal.status !== "paused" &&
    goal.status !== "recovering"
  ) {
    return undefined;
  }
  const done = goal.milestones.filter((m) => m.status === "completed").length;
  const total = goal.milestones.filter((m) => m.status !== "skipped").length;
  const suffixParts: string[] = [];
  if (goal.iteration > 0) {
    suffixParts.push(
      goal.maxIterations !== undefined ? `${goal.iteration}/${goal.maxIterations}` : `iter ${goal.iteration}`,
    );
  }
  if (total > 0) suffixParts.push(`${done}/${total}`);
  const detail = suffixParts.length > 0 ? ` · ${suffixParts.join(" · ")}` : "";
  switch (goal.status) {
    case "active":
      return { short: "● GOAL", long: `● GOAL${detail}`, tone: "good" };
    case "verifying":
      return { short: "◇ VERIFY", long: `◇ GOAL VERIFY${detail}`, tone: "warn" };
    case "paused":
      return { short: "○ PAUSED", long: `○ GOAL PAUSED${detail}`, tone: "quiet" };
    case "recovering":
      return { short: "⚠ RECOVER", long: `⚠ GOAL RECOVER${detail}`, tone: "warn" };
  }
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
export function modelLabel(model: string): string {
  if (model === "openrouter/free") return "OpenRouter free"; // "free" alone would read like a price
  const bare = model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
  return bare.replace(/^claude[-_](?=(?:opus|sonnet|haiku|fable|mythos|instant|\d)(?:[-._]|$))/iu, "");
}

/** The name of the model as the second row says it: `Opus 5.6`. */
export function modelOnScreen(status: Pick<TuiStatus, "model" | "keylessFallback">): string {
  // Before the first word of the chat's own start, the stand-in without a model stands here.
  return status.keylessFallback === true || status.model === "echo" ? "none yet" : modelName(modelLabel(status.model));
}

/** Keep workspace identity readable without letting an absolute home path consume the HUD. */
export function shortWorkspacePath(workspacePath: string, home = process.env.HOME): string {
  const normalized = workspacePath.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
  const cleanHome = home === undefined ? "" : home.replaceAll("\\", "/").replace(/\/+$/, "");
  const shortened = cleanHome.length > 0 && (normalized === cleanHome || normalized.startsWith(`${cleanHome}/`))
    ? `~${normalized.slice(cleanHome.length)}`
    : normalized;
  return nameOnScreen(shortened.length <= 28 ? shortened : `…${shortened.slice(-27)}`);
}

/** The folder and the branch, for the second row: the name, `shop`, and with `/verbose` the whole way to it. */
export function workspaceStatusLabel(status: Pick<TuiStatus, "workspacePath" | "branch">, whole = false): { readonly folder?: string; readonly branch?: string } {
  const { workspacePath, branch } = status;
  const home = process.env.HOME || homedir();
  const isHome = workspacePath !== undefined && home !== "" && path.resolve(workspacePath) === path.resolve(home);
  const folder = workspacePath === undefined || (isHome && (branch === undefined || branch === ""))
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

/** The part of the context that is left, from 0 to 1; undefined while nobody can say it. */
function contextLeftShare(status: TuiStatus): number | undefined {
  const now = contextOnScreen(status);
  return now?.counted === true ? (100 - contextShare(now.spent, now.max)) / 100 : undefined;
}
/** Below this it is said stronger, below the second one in red. */
const LITTLE_LEFT = 0.25;
const NEARLY_NOTHING_LEFT = 0.1;

const TONES: Readonly<Record<Exclude<BottomTone, "context">, Tone>> = {
  strong: "bright",
  quiet: "muted",
  // Said when Omega asks first: the colour of its star.
  good: "accent",
  runs: "good",
  warn: "waits",
  danger: "bad",
};
/** How long something runs stands behind its name, quieter than the name. */
const WITH_TIMES = /(, (?:\d+h )?\d+[smh](?: \d+s)?)(?= · |$)/u;
const quietTimes = (words: string): readonly Word[] =>
  words.split(WITH_TIMES).map((text, index) => (index % 2 === 0 ? { text } : { text, tone: "muted", bold: false }));
/** `npm run dev, 12m · npm test, 4s`. */
const runWords = (words: string): readonly Word[] =>
  words.split(BETWEEN).flatMap((part, index): readonly Word[] => [
    ...(index === 0 ? [] : [{ text: BETWEEN, tone: "dim", bold: false } as const]),
    ...quietTimes(part),
  ]);

/** Behind these the model and what it cost stand at the right end of the second row. */
const AT_THE_LEFT: ReadonlySet<string> = new Set(["sentence", "label", "folder", "branch", "settle"]);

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

/**
 * Where the chat works, the model with its effort, how full the chat is and what it cost. After `/statusline off` only where it
 * works, the model, and what the person has to know. The row above it has no switch: nobody may take away what Omega may do,
 * what runs and how much context is left.
 */
function secondBottomRow({ status, details, columns, settle, cacheWarning, running }: SecondRow): readonly BottomPart[] {
  const parts: BottomPart[] = [];
  const isShort = status.statusline === false;
  const add = (id: string, tone: BottomTone, forms: BottomPart["forms"], bold = false): void => {
    parts.push({ id, tone, forms, bold });
  };
  // How the last answer ended stands above it in the chat; here only with /verbose, and never while something still runs.
  const showSettle = details && !status.busy && settle !== undefined && running.helpers + running.works.length === 0 && SETTLE_SHOWN_OVER.has(status.statusLabel ?? "");
  const gateway = status.gateway;
  const low = gateway?.authenticated === true && gateway.balanceUsd !== undefined && gateway.balanceUsd < LOW_BALANCE_USD;
  const sentence = needsSentence(running, low ? `gateway credit ${fmtCost(gateway.balanceUsd!)}` : undefined);
  if (sentence !== undefined) parts.push(sentence);
  // What the person has to know before the next message: signed out, no model. How the last one ended stands in the chat.
  // Without a model "no model yet" says it already.
  const isSaid = status.keylessFallback === true && status.statusLabel?.startsWith("signed out") === true;
  if (!status.busy && !isSaid && (details || status.statusLabel !== "no backend") /* the row above says that it has not started */ && !SETTLE_SHOWN_OVER.has(status.statusLabel ?? "") && !SAID_BY_THE_MODEL.has(status.statusLabel ?? ""))
    add("label", "quiet", [[status.statusLabel, 75]]);
  const { folder, branch } = workspaceStatusLabel(status, details);
  if (folder !== undefined) add("folder", "quiet", [[folder, 50]]);
  if (branch !== undefined) parts.push({ id: "branch", tone: "quiet", ...(folder === undefined ? {} : { before: BETWEEN }), forms: [[branch, 20]] });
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
    if (effort !== undefined && !isShort) add("effort", "quiet", [[effort === "off" ? "effort off" : effort, 30]]);
    const fast = statusFastTag(status);
    if (fast !== undefined && !isShort) add("fast", "quiet", [[fast, 32]]);
  }
  if (isShort) return parts;
  if (cacheWarning !== undefined) add("resend", "warn", [[cacheWarning, 5], [`⚠ next turn re-sends ~${fmtTokens(status.contextUsed ?? 0)} tokens`, 45]], true);
  // The money of the chat, its helpers included; where the price of the model is not known, what it used.
  if (status.usedUsd !== undefined) {
    const sum = `${status.usedUsdIsPart === true ? "at least " : ""}${fmtCost(status.usedUsd)}`;
    add("money", "quiet", status.voiceNotCounted === true ? [[withVoiceNote(sum, status), 39], [`${sum} + voice`, 40]] : [[sum, 40]]);
  }
  // Raw total tokens live in /cost; keep the footer uncluttered when no dollar price is known.
  if (gateway !== undefined) {
    if (gateway.authenticated && gateway.balanceUsd !== undefined && !low) add("credit", "quiet", [[`gateway credit ${fmtCost(gateway.balanceUsd)}`, 36]]);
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
    add("settle", settle!.outcome === "failed" ? "danger" : "quiet", [...(settle!.details === undefined ? [] : [[settle!.details, 14] as const]), [settle!.text, 15], ...(settle!.short === undefined ? [] : [[settle!.short, 38] as const])]);
  return parts.map((part) => (AT_THE_LEFT.has(part.id) ? part : { ...part, right: true }));
}

export interface StatusBarProps extends WithTheme {
  readonly status: TuiStatus;
  readonly columns: number;
  /** The height of the window; a low one gets one row also with `details`. */
  readonly rows?: number;
  /** The keys of a card that owns the keyboard: they stand in place of the second row. */
  readonly keys?: string;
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
  /** When the chat goes on by itself, while it waits for a used-up plan. */
  readonly goesOnAt?: number | undefined;
  /** Called once a second while something runs, so that the owner looks again at what runs. */
  readonly onTick?: (now: number) => void;
  readonly frames?: readonly string[];
  readonly society?: boolean;
  readonly societyCounts?: { readonly agents: number; readonly tools: number };
  readonly costBudgetUsd?: number;
  /** Optional ordered subset of customizable `/statusline` items (omitted = default layout). */
  readonly statusLineItems?: readonly StatusLineItemId[] | undefined;
  /** Whether `/statusline` applies theme accent colors (default true; false = muted monochrome). */
  readonly statusLineThemeColors?: boolean | undefined;
  /** Unread/answering badge for a minimized `/btw` side thread (e.g. `"btw · 1 unread"`). */
  readonly btwUnreadBadge?: string | undefined;
}

/**
 * The row at the bottom of the chat, always there: what Omega may do and what runs, where the chat works, the model, how much context is
 * left and the money. In a narrow window the parts give way in the order of bottom-rows.ts, and level, number, context and
 * model stay: below ONE_ROW_FROM_COLUMNS they need a second row. `details` (`/verbose`) adds the figures, and has one too.
 */
export const StatusBar = memo(function StatusBar({
  theme,
  status,
  columns,
  rows,
  motion = DEFAULT_MOTION_LEVEL,
  keys,
  settle,
  details = false,
  more = false,
  opens,
  running = NOTHING_RUNS,
  signIn,
  goesOnAt,
  onTick,
  statusLineItems,
  statusLineThemeColors = true,
  btwUnreadBadge,
}: StatusBarProps) {
  useSignWidths();
  const { stdout } = useStdout();
  const effectiveColumns = stdout?.isTTY && (stdout.columns ?? 0) > 0 ? Math.min(columns, stdout.columns) : columns;
  const width = Math.max(1, Math.floor(effectiveColumns || 1));
  const statusWidth = stdout?.isTTY === true && stdout.columns === effectiveColumns ? ("100%" as const) : width;
  const cacheClockMs = useCacheExpiryClock(status);
  const cacheWarning = details ? cacheExpiryWarning(status, cacheClockMs) : undefined;
  useEffect(() => {
    setLiveComposerMode(status.mode);
    return () => setLiveComposerMode(undefined);
  }, [status.mode]);
  const now = useClock(running.works.length > 0 || running.ended !== undefined || signIn !== undefined, motion, onTick);

  const room = insideMargins(width);
  const context = contextOnScreen(status);
  const left = contextLeftShare(status);
  const isLittle = left !== undefined && left < LITTLE_LEFT;
  const contextTone: Tone =
    left !== undefined && left < NEARLY_NOTHING_LEFT
      ? "bad"
      : left !== undefined && left < LITTLE_LEFT
        ? "waits"
        : "muted";
  const row = (parts: readonly BottomPart[]) => (
    <Row
      theme={theme}
      columns={width}
      pieces={[
        {
          at: 0,
          words: fitBottomRow(leftThenRight(parts), room).flatMap(({ id, tone, bold, before, text }): readonly Word[] => {
            const words: readonly Word[] =
              id === "bar"
                ? barWords({ theme, share: left ?? 0, cells: text.length, tone: isLittle ? contextTone : "accent" })
                : id === "running"
                  ? runWords(text)
                  : [{ text }];
            const toneNow = !statusLineThemeColors && tone !== "danger" && tone !== "warn" ? "muted" : tone === "context" ? contextTone : TONES[tone];
            return [
              { text: before, tone: "dim" },
              ...words.map((word) => ({ tone: toneNow, bold: bold || (tone === "context" && isLittle), ...word })),
            ];
          }),
        },
      ]}
    />
  );

  const low = rows !== undefined && rows < TWO_ROWS_FROM;
  const first = firstBottomRow({
    ...status,
    // In one row the question above says itself that it waits, and the model needs the room.
    running: low ? { ...running, isAsked: false } : running,
    context: context === undefined ? undefined : contextPart(context, details),
    signIn: signIn?.(now),
    goesOnAt,
    now,
  }).concat(
    (() => {
      const badge = activeGoalStatusBadge(status.activeGoal);
      if (badge === undefined) return [];
      const forms: readonly (readonly [string, number])[] =
        badge.long === badge.short ? [[badge.short, 52]] : [[badge.long, 44], [badge.short, 52]];
      return [{ id: "goal", tone: badge.tone, bold: true, forms }];
    })(),
  ).concat(
    btwUnreadBadge !== undefined && btwUnreadBadge.length > 0
      ? [{ id: "btw", tone: "warn" as const, bold: true, forms: [[btwUnreadBadge, 48]] }]
      : [],
  ).concat(left === undefined ? [] : [CONTEXT_BAR]);
  // A card that owns the keyboard shows its own keys here, in place of the model and the chat.
  if (keys !== undefined)
    return (
      <Box flexDirection="column" width={statusWidth}>
        {low ? null : row(status.mode === undefined ? [{ id: "level", tone: "quiet", forms: [["nothing runs before you answer", STAYS]] }] : first)}
        <Box marginLeft={marginOf(width)} width={room}><Text wrap="wrap" color={rolesOf(theme).muted}>{keys}</Text></Box>
      </Box>
    );
  const rawSecond = secondBottomRow({ status, details, columns: room, settle, cacheWarning, running });
  const second = statusLineItems === undefined
    ? rawSecond
    : (() => {
        const enabled = new Set<StatusLineItemId>(statusLineItems);
        const keepPart = (id: string): boolean => {
          switch (id) {
            case "model":
            case "effort":
            case "fast":
              return enabled.has("model");
            case "folder":
              return enabled.has("cwd");
            case "branch":
              return enabled.has("git-branch");
            case "money":
              return enabled.has("session-cost");
            case "cache":
              return enabled.has("cache-hit");
            default:
              return true;
          }
        };
        const filtered = rawSecond.filter((part) => keepPart(part.id));
        const rankOf = (id: string): number => {
          const mapped: StatusLineItemId | undefined =
            id === "model" || id === "effort" || id === "fast" ? "model"
            : id === "folder" ? "cwd"
            : id === "branch" ? "git-branch"
            : id === "money" ? "session-cost"
            : id === "cache" ? "cache-hit"
            : undefined;
          if (mapped === undefined) return 999;
          const idx = statusLineItems.indexOf(mapped);
          return idx >= 0 ? idx : 998;
        };
        return [...filtered].sort((a, b) => rankOf(a.id) - rankOf(b.id));
      })();
  // What opens the list is said where the list has something new: a file of the answer, or what runs.
  const hasWork = running.works.length > 0 || running.helpers > 0 || running.ended !== undefined;
  const listBelow = opens !== undefined ? [opensBelow(opens)] : more && hasWork ? [LIST_BELOW] : [];
  if (bottomRowCount(rows, width, details) === 1)
    return (
      <Box flexDirection="column" width={statusWidth}>
        {row(inOneRow(first, second, listBelow))}
      </Box>
    );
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
  /** What did not run and what failed: this stays where there is no room for the rest. */
  readonly short?: string;
  readonly outcome: "done" | "failed" | "interrupted";
}

/** The name of the model in the same row says it. */
const SAID_BY_THE_MODEL: ReadonlySet<string> = new Set(["model switched", "setup complete", "offline echo — /login"]);
const SETTLE_SHOWN_OVER: ReadonlySet<string> = new Set(["", "ready", "model switched", "interrupted", "failed", "error", "refused", "declined", "cancelled", "command failed"]);

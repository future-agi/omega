import { Box, Text, useStdout } from "ink";
import { useEffect, useState } from "react";
import { TUI_SPINNER_FRAMES } from "../theme.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { formatChatModelLabel, requestedModelName } from "../../session-model-label.js";
import { formatCreditBalanceChip, formatToolCountChip } from "./GatewayStatusHeader.js";
import type { TuiStatus, WithTheme } from "../types.js";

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
 * Compact model label: drop the `claude-` prefix. The `@providerId` suffix is operator plumbing
 * (it made the model read as a machine id, e.g. `gemini-3.5-flash@vertex`) — it now lives only in
 * `/overview` and `/status`, never in the always-on HUD.
 */
function modelLabel(model: string): string {
  const bare = model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
  return bare.replace(/^claude[-_]/, "");
}

/**
 * Plain words for the permission-mode chip: "default"/"on-request" say nothing to a new user — what
 * they MEAN is that Omega asks before acting. Exported for tests. Unknown modes pass through as-is
 * (mode ids are stable API; only the display copy is translated).
 */
export function permissionModeChipLabel(mode: string): string {
  if (mode === "default" || mode === "on-request") return "asks first";
  if (mode === "full-access") return "⚠ full access"; // plain words; stays red + bold below — must not be missable
  return mode; // auto-edit · read-only · plan — already plain words
}

/** Context-fill color by pressure, using only the three theme context tones. */
function ctxColor(pct: number, theme: WithTheme["theme"]): string {
  if (pct >= 95) {
    return theme.ctxBad;
  }
  if (pct >= 80) {
    return theme.ctxWarn;
  }
  return theme.ctxGood;
}

/** Animated spinner; cycles the given frame set (default braille) while `busy`, clears on unmount/idle. */
function Spinner({ color, frames = TUI_SPINNER_FRAMES, motion = DEFAULT_MOTION_LEVEL }: { color: string; frames?: readonly string[]; motion?: MotionLevel }) {
  const cels = frames.length > 0 ? frames : TUI_SPINNER_FRAMES;
  const [index, setIndex] = useState(0);
  // Motion-routed (W2-12): motion.ts owns the timer; `off` holds frame 0 (static), `reduced` slows it.
  useEffect(
    () => subscribeMotion({ level: motion, baseMs: SPINNER_TICK_MS, onTick: () => setIndex((n) => (n + 1) % cels.length) }),
    [motion, cels.length],
  );
  return <Text color={color}>{cels[index % cels.length] ?? cels[0]}</Text>;
}

/** A muted ` · ` segment divider. */
function Sep({ color }: { color: string }) {
  return <Text color={color}>{" · "}</Text>;
}

/**
 * The bottom status row for the chat TUI — ONE dim line, essential-only (CALM DEFAULT, 2026-07-05):
 * (spinner + label while busy) · model · (⚠ full access when on) · context%. Everything else —
 * effort, agents, branch, background, sandbox, token totals, cost, route internals, provider ids —
 * lives behind `/status` and `/overview`, which carry the full truth. The ONE posture kept always-on
 * is the full-access danger tag: it silently auto-approves irreversible actions, so it must scream.
 *
 * `society`/`societyCounts`/`costBudgetUsd`/`frames` remain in the prop type so App.tsx's call site is
 * untouched; only `frames`/`motion` drive rendering now (the rest are intentionally not consumed).
 */
export function StatusBar({ theme, status, columns, frames, motion = DEFAULT_MOTION_LEVEL, keys }: WithTheme & { status: TuiStatus; columns: number; keys?: string; frames?: readonly string[]; society?: boolean; societyCounts?: { readonly agents: number; readonly tools: number }; costBudgetUsd?: number; motion?: MotionLevel }) {
  const { stdout } = useStdout();
  const effectiveColumns = stdout?.isTTY && (stdout.columns ?? 0) > 0 ? Math.min(columns, stdout.columns) : columns;
  const statusWidth = stdout?.isTTY === true && stdout.columns === effectiveColumns ? ("100%" as const) : Math.max(1, Math.floor(effectiveColumns || 1));
  // `/statusline off` hides the HUD. The receipt used to say `statusline=off` while the bar stayed on
  // screen, because nothing downstream of `state.statusline` ever read the flag (OMEGA-QA-020).
  // The ONE exception is the full-access danger tag: it is a safety posture, not HUD information.
  // Hiding it with the rest left nothing on screen to say every action was being auto-approved.
  if (status.statusline === false) {
    if (status.mode !== "full-access") return null;
    return (
      <Box width={statusWidth}>
        <Text wrap="truncate-end" color={theme.danger} bold>{permissionModeChipLabel(status.mode)}</Text>
      </Box>
    );
  }
  // A card that owns the keyboard shows its own keys here, in place of the model and context.
  if (keys !== undefined) {
    return (
      <Box width={statusWidth}>
        <Text wrap="wrap" color={theme.muted}>{keys}</Text>
      </Box>
    );
  }
  const label = status.statusLabel || (status.busy ? "working" : "ready");
  // The compact id, then the name typed for it while that id is current: `fable-5-1 (from fable)`.
  const model = formatChatModelLabel(modelLabel(status.model), requestedModelName(status.model, status.requestedModel));

  const hasContext =
    status.keylessFallback !== true &&
    status.contextMax !== undefined &&
    status.contextMax > 0 &&
    status.contextUsed !== undefined;
  const pct = hasContext ? Math.round((status.contextUsed! / status.contextMax!) * 100) : 0;

  // ONE clipped line: a fixed-width Box + a single `truncate-end` Text wrapping every (Text-only) segment. This
  // GUARANTEES the HUD never wraps mid-word onto a second row. The line is essential-only, so truncation is
  // a hard safety net only (it would cut the context% tail first, never the spinner/label/model).
  return (
    <Box width={statusWidth}>
      <Text wrap="truncate-end">
      {/* CALM DEFAULT (2026-07-05): the always-on line is essential-only — status · model · context%.
          Everything else (effort, agents, branch, background, sandbox, token totals) moved to `/status`
          and `/overview`, which already carry the full truth. The ONE exception that stays always-on is
          the full-access danger tag: it silently auto-approves irreversible actions, so it must scream. */}

      {/* NO spinner or "working"/"thinking" here (2026-07-05): the WorkingIndicator / StreamingAssistant /
          society line already own the ONE animated working signal — a status-bar spinner made "thinking"
          appear twice. The status line stays quiet info; only a terminal non-ready idle state
          (interrupted/error) surfaces, and that is not the animated working state. */}
      {!status.busy && status.statusLabel !== undefined && status.statusLabel.length > 0 && status.statusLabel !== "ready" ? (
        <>
          <Text color={theme.muted}>{status.statusLabel}</Text>
          <Sep color={theme.muted} />
        </>
      ) : null}

      {/* Live Gateway user/org badge when Gateway status is populated on TuiStatus. */}
      {status.gateway !== undefined ? (
        <>
          <Text color={status.gateway.authenticated ? theme.success : theme.warn} bold>
            {status.gateway.authenticated ? "● " : "○ "}
          </Text>
          <Text color={status.gateway.authenticated ? theme.text : theme.warn}>
            {status.gateway.authenticated
              ? (status.gateway.orgName
                  ? `${status.gateway.userName || status.gateway.userEmail || "Account"} · ${status.gateway.orgName}`
                  : (status.gateway.userName || status.gateway.userEmail || "Gateway"))
              : "Guest · /login"}
          </Text>
          <Sep color={theme.muted} />
        </>
      ) : null}

      {/* Model — compact name only. With no model bound (the keyless fallback) it says how to connect one. */}
      {status.keylessFallback === true ? (
        <Text color={theme.warn}>{"no model — /login to connect a model"}</Text>
      ) : (
        <Text color={theme.text} bold>{model}</Text>
      )}

      {/* Live Gateway credit balance & real-time session spend (e.g. `$24.82 cr · -$0.014`). */}
      {status.gateway?.authenticated === true && formatCreditBalanceChip(status.gateway.balanceUsd, status.gateway.sessionSpendUsd) !== undefined ? (
        <>
          <Sep color={theme.muted} />
          <Text
            color={
              (status.gateway.balanceUsd ?? 0) <= 0
                ? theme.danger
                : (status.gateway.balanceUsd ?? 0) < 1
                  ? theme.warn
                  : theme.success
            }
            bold
          >
            {formatCreditBalanceChip(status.gateway.balanceUsd, status.gateway.sessionSpendUsd)}
          </Text>
        </>
      ) : null}

      {/* Memory/Dreaming posture badge when populated. */}
      {status.dreaming !== undefined ? (
        <>
          <Sep color={theme.muted} />
          <Text color={status.dreaming.status === "running" ? theme.accentBright : theme.muted}>
            {status.dreaming.status === "running"
              ? "☾ dreaming"
              : status.dreaming.enabled
                ? "☾ dream"
                : "☾ dream off"}
          </Text>
        </>
      ) : null}

      {/* Available tool count badge when populated. */}
      {formatToolCountChip(status.toolCount) !== undefined ? (
        <>
          <Sep color={theme.muted} />
          <Text color={theme.muted}>{`⚡ ${formatToolCountChip(status.toolCount)}`}</Text>
        </>
      ) : null}

      {/* Full-access danger tag — the only always-on posture signal. Silent auto-approve of irreversible
          actions must be impossible to miss; every other permission mode lives in `/status`. */}
      {status.mode === "full-access" ? (
        <>
          <Sep color={theme.muted} />
          <Text color={theme.danger} bold>{permissionModeChipLabel(status.mode)}</Text>
        </>
      ) : null}

      {/* Context — a LABELLED percentage, pressure-colored (green/amber/rose). No bar. WOW-4: the bare
          number read as "5%" of nothing on a first run; every comparable CLI names this figure
          ("context: 0%" / "ctx --"). Three extra cells buy a first-time reader the meaning. */}
      {hasContext ? (
        <>
          <Sep color={theme.muted} />
          <Text color={theme.muted}>{"ctx "}</Text>
          <Text color={ctxColor(pct, theme)}>{`${pct}%`}</Text>
        </>
      ) : null}
      </Text>
    </Box>
  );
}

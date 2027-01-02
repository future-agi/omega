/** Shared 70/90 crossing policy for chat. Both surfaces dispatch `/compact --dry-run`
 * for forecasts and `/compact` for folds; an explicit opt-out keeps folding manual.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  hasSavedAutoCompactOptIn,
  isAutoCompactEnabledForArgs,
  mergeAutoCompactPreference,
  resolveAutoCompactOptIn,
  resolveAutoCompactionThresholds,
  type AutoCompactionThresholds,
} from "@omega/core/prompt-discipline";
import { effectiveCompactionSettings } from "../connect/model-registry-overlay.js";
import { connectHomeDir } from "../connect/store.js";
import { readJsonFileSync } from "../json-file.js";
import { replaceFileSync } from "../replace-file.js";

export {
  ANTI_STALE_SUMMARY_FRAMING,
  AUTO_COMPACT_CONSENT_PCT,
  AUTO_COMPACT_FORECAST_PCT,
  COMPACT_SUMMARY_FENCE_HEADER,
  COMPACT_SUMMARY_HEADER,
  createAutoCompactionMonitor,
  formatAutoCompactAutoRunIntro,
  formatAutoCompactConsentPrompt,
  formatAutoCompactFailedNote,
  formatAutoCompactForecastIntro,
  formatAutoCompactForecastLine,
  formatAutoCompactHeldInputNote,
  formatAutoCompactLandedAfterReleaseNote,
  formatAutoCompactReleasedNote,
  formatAutoCompactStoppedNote,
  readableCompactSummary,
  type AutoCompactAutoRunIntroOptions,
  type AutoCompactConsentPromptOptions,
  type AutoCompactionAction,
  type AutoCompactionMonitor,
  type AutoCompactionPressure,
  type AutoCompactionThresholds,
} from "@omega/core/prompt-discipline";

/** The thresholds for a model under the session's vendor: its overlay settings, else the overlay-wide settings, else 70/90. */
export function autoCompactionThresholdsFor(
  model: string | undefined,
  vendor?: string,
): AutoCompactionThresholds {
  return resolveAutoCompactionThresholds(effectiveCompactionSettings(model, vendor));
}

/** The turns a bare `/compact` keeps for a model (under the session's vendor) when its strategy names a count (undefined: the default split). */
export function compactionKeepRecentTurnsFor(
  model: string | undefined,
  vendor?: string,
): number | undefined {
  return effectiveCompactionSettings(model, vendor).keepRecentTurns;
}

/** The opt-in lives in the terminal-preferences file (same OMEGA_HOME resolution as W1-06). */
export function autoCompactOptInFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "tui-preferences.json");
}

/** No file means no preference. An unreadable file may contain an opt-out. */
function readRawPreferences(filePath: string): Record<string, unknown> | undefined {
  try {
    const parsed = readJsonFileSync(filePath);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : undefined;
  }
}

/** A stored own preference wins over the legacy enable switch. With neither, chat folds by default. */
export function loadAutoCompactOptIn(filePath = autoCompactOptInFilePath()): boolean {
  return resolveAutoCompactOptIn(readRawPreferences(filePath));
}

/** Whether the preferences file stores an own `autoCompact: true` (a saved `/compact --auto on`). */
export function autoCompactSavedOptIn(filePath = autoCompactOptInFilePath()): boolean {
  return hasSavedAutoCompactOptIn(readRawPreferences(filePath));
}

/** The launch override is scoped to this invocation; it does not rewrite the preference. */
export function chatAutoCompactEnabled(args: readonly string[], env: NodeJS.ProcessEnv): boolean {
  return isAutoCompactEnabledForArgs(args, () =>
    loadAutoCompactOptIn(autoCompactOptInFilePath(env)),
  );
}

/**
 * Persist (or clear) the auto-yes opt-in. Read-merge-write on the RAW disk object (every other
 * key round-trips untouched) with an atomic 0600 tmp+rename, so a crash never half-writes the
 * shared preferences file. Returns whether the write actually LANDED — callers key their
 * "saved" receipts on this, never on intent.
 */
export function saveAutoCompactOptIn(on: boolean, filePath = autoCompactOptInFilePath()): boolean {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    const next = mergeAutoCompactPreference(readRawPreferences(filePath), on);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    replaceFileSync(tmp, filePath);
    return true;
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* best-effort tmp cleanup */
    }
    return false;
  }
}

/** A preferences file that exists but does not parse to an object keeps folds off; `/compact --auto status` reports it. */
export function autoCompactPreferencesUnreadable(filePath = autoCompactOptInFilePath()): boolean {
  return readRawPreferences(filePath) === undefined;
}

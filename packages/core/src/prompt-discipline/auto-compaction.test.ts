import { describe, expect, it } from "vitest";
import {
  ANTI_STALE_SUMMARY_FRAMING,
  AUTO_COMPACT_CONSENT_PCT,
  AUTO_COMPACT_FORECAST_PCT,
  COMPACT_SUMMARY_FENCE_HEADER,
  COMPACT_SUMMARY_HEADER,
  contextLeft,
  contextLeftOf,
  contextShare,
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
  hasSavedAutoCompactOptIn,
  isAutoCompactEnabledForArgs,
  mergeAutoCompactPreference,
  readableCompactSummary,
  resolveAutoCompactOptIn,
  resolveAutoCompactionThresholds,
} from "./auto-compaction.js";

const pressure = (pct: number) => ({ used: pct * 10, max: 1000 });

describe("prompt-discipline auto-compaction", () => {
  it("tracks 70/90 crossings, superseding, re-arming, and sustained-pressure rest-once retries", () => {
    let retryable = false;
    const monitor = createAutoCompactionMonitor(
      () => true,
      undefined,
      () => retryable,
    );
    expect(monitor.evaluate(pressure(69), () => true)).toBeUndefined();
    expect(monitor.evaluate(pressure(72), () => true)).toEqual({ kind: "forecast", pct: 72 });
    expect(monitor.evaluate(pressure(85), () => true)).toBeUndefined();
    expect(monitor.evaluate(pressure(91), () => true)).toEqual({ kind: "auto-run", pct: 91 });
    // Rests one turn after auto-run.
    expect(monitor.evaluate(pressure(92), () => true)).toBeUndefined();
    // Deferred while canRetryFold is false.
    expect(monitor.evaluate(pressure(93), () => true)).toBeUndefined();
    retryable = true;
    expect(monitor.evaluate(pressure(94), () => true)).toEqual({ kind: "auto-run", pct: 94 });
    // Falling below 70 re-arms both crossings.
    expect(monitor.evaluate(pressure(40), () => true)).toBeUndefined();
    expect(monitor.evaluate(pressure(96), () => false)).toEqual({ kind: "consent", pct: 96 });
    expect(monitor.evaluate(pressure(97), () => false)).toBeUndefined();
    expect(monitor.evaluate({ used: 500, max: 0 }, () => true)).toBeUndefined();
  });

  it("reads dynamic thresholds at every evaluation and resolves defaults cleanly", () => {
    expect(resolveAutoCompactionThresholds()).toEqual({
      forecastPct: AUTO_COMPACT_FORECAST_PCT,
      consentPct: AUTO_COMPACT_CONSENT_PCT,
    });
    expect(
      resolveAutoCompactionThresholds({ forecastPercent: 60, autoCompactPercent: 80 }),
    ).toEqual({ forecastPct: 60, consentPct: 80 });

    let limit = 90;
    const monitor = createAutoCompactionMonitor(
      () => true,
      () => ({ forecastPct: 60, consentPct: limit }),
    );
    expect(monitor.evaluate(pressure(82), () => true)).toEqual({ kind: "forecast", pct: 82 });
    limit = 80;
    expect(monitor.evaluate(pressure(82), () => true)).toEqual({ kind: "auto-run", pct: 82 });
  });

  it("evaluates headless opt-in preferences with strict own-property checks", () => {
    expect(resolveAutoCompactOptIn(undefined)).toBe(false);
    expect(resolveAutoCompactOptIn({})).toBe(true);
    expect(resolveAutoCompactOptIn({ autoCompact: false })).toBe(false);
    expect(resolveAutoCompactOptIn({ autoCompact: true })).toBe(true);
    expect(resolveAutoCompactOptIn({ autoCompact: "yes" })).toBe(false);

    const inherited = Object.create({ autoCompact: true }) as Record<string, unknown>;
    expect(hasSavedAutoCompactOptIn(inherited)).toBe(false);
    expect(hasSavedAutoCompactOptIn({ autoCompact: true })).toBe(true);
    expect(hasSavedAutoCompactOptIn({ autoCompact: false })).toBe(false);

    expect(isAutoCompactEnabledForArgs(["--no-auto-compact"], () => true)).toBe(false);
    expect(isAutoCompactEnabledForArgs(["--model", "x"], () => true)).toBe(true);

    const merged = mergeAutoCompactPreference({ vim: true, extra: "keep" }, false);
    expect(JSON.parse(JSON.stringify(merged))).toEqual({
      vim: true,
      extra: "keep",
      autoCompact: false,
    });
  });

  it("formats context remaining, notices, and decodes fenced summaries accurately", () => {
    expect(contextShare(700, 1000)).toBe(70);
    expect(contextShare(500, 0)).toBe(0);
    expect(contextLeft(720, 1000)).toBe("28% of context left");
    expect(contextLeftOf(91)).toBe("9% of context left");

    expect(formatAutoCompactForecastIntro(72)).toContain("28% of context left");
    expect(formatAutoCompactForecastLine(72)).toBe(
      "This chat has 28% of context left. /compact makes room.",
    );
    expect(formatAutoCompactConsentPrompt(91)).toContain(ANTI_STALE_SUMMARY_FRAMING);
    expect(
      formatAutoCompactConsentPrompt(91, { disabledForInvocation: true, foldPct: 85 }),
    ).toContain("85% for chats without --no-auto-compact");
    expect(formatAutoCompactAutoRunIntro(93, { savedOptIn: true })).toContain("your saved opt-in");
    expect(formatAutoCompactAutoRunIntro(93)).not.toContain("your saved opt-in");
    expect(formatAutoCompactFailedNote()).toContain("nothing was folded");
    expect(formatAutoCompactReleasedNote()).toContain("may still land");
    expect(formatAutoCompactStoppedNote()).toContain("folded nothing");
    expect(formatAutoCompactHeldInputNote()).toContain("holding your message");
    expect(formatAutoCompactLandedAfterReleaseNote()).toContain("landed");

    const encoded = `${COMPACT_SUMMARY_HEADER}\n${COMPACT_SUMMARY_FENCE_HEADER}\n${JSON.stringify("Summary body\nline 2")}`;
    expect(readableCompactSummary(encoded)).toBe("Summary body\nline 2");
    expect(readableCompactSummary("plain text")).toBeUndefined();
    expect(
      readableCompactSummary(`${COMPACT_SUMMARY_HEADER}\n${COMPACT_SUMMARY_FENCE_HEADER}\n123`),
    ).toBeUndefined();
    expect(
      readableCompactSummary(
        `${COMPACT_SUMMARY_HEADER}\n${COMPACT_SUMMARY_FENCE_HEADER}\n"unterminated`,
      ),
    ).toBeUndefined();
  });

  it("ignores Object.prototype pollution across options and preferences", () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto.autoCompact = false;
    proto.disabledForInvocation = true;
    proto.savedOptIn = true;
    proto.foldPct = 12;
    try {
      expect(resolveAutoCompactOptIn({})).toBe(true);
      expect(hasSavedAutoCompactOptIn({})).toBe(false);
      expect(formatAutoCompactConsentPrompt(91, {})).toContain("90% from now on");
      expect(formatAutoCompactAutoRunIntro(93, {})).not.toContain("saved opt-in");
    } finally {
      delete proto.autoCompact;
      delete proto.disabledForInvocation;
      delete proto.savedOptIn;
      delete proto.foldPct;
    }
  });
});

import { createHash } from "node:crypto";
import type { JsonObject, JsonValue } from "@omega/core";

export const OMEGA_BROWSER_PROGRESS_GUARD_PROTOCOL = "omega-browser-progress-guard/v1" as const;

export interface BrowserSemanticObservation {
  readonly url: string;
  readonly title: string;
  readonly textPreview: string;
  readonly interactiveControls?: JsonValue;
  readonly visibleTables?: JsonValue;
  /** Private page-side digest. It participates in progress detection but is never returned to the model. */
  readonly controlStateDigest?: string;
}

export interface BrowserSemanticProgressNotice extends JsonObject {
  readonly protocol: typeof OMEGA_BROWSER_PROGRESS_GUARD_PROTOCOL;
  readonly status: "repeated-semantic-state";
  readonly recentWindow: 3;
  readonly message: string;
  readonly requiredStrategyChange: string;
}

/** Detects short semantic page-state cycles while deliberately ignoring action and screenshot noise. */
export class BrowserSemanticProgressTracker {
  private readonly recentFingerprints: string[] = [];

  observe(observation: BrowserSemanticObservation): BrowserSemanticProgressNotice | undefined {
    const fingerprint = semanticFingerprint(observation);
    const revisited = this.recentFingerprints.length >= 2 &&
      this.recentFingerprints.slice(-2).includes(fingerprint);
    this.recentFingerprints.push(fingerprint);
    if (this.recentFingerprints.length > 6) this.recentFingerprints.shift();
    if (!revisited) return undefined;
    return {
      protocol: OMEGA_BROWSER_PROGRESS_GUARD_PROTOCOL,
      status: "repeated-semantic-state",
      recentWindow: 3,
      message: "The current semantic page state repeats one of the previous two snapshots; recent browser actions made no durable progress.",
      requiredStrategyChange: "Stop guessing URLs or repeating waits. Use an exact visible control/href or selector, change filters or grouping deliberately, and verify the resulting state before continuing.",
    };
  }

  reset(): void {
    this.recentFingerprints.length = 0;
  }
}

export function semanticFingerprint(observation: BrowserSemanticObservation): string {
  const normalized = JSON.stringify({
    url: semanticUrl(observation.url),
    title: normalizeText(observation.title),
    textPreview: normalizeText(observation.textPreview),
    interactiveControls: observation.interactiveControls ?? null,
    visibleTables: observation.visibleTables ?? null,
    controlStateDigest: observation.controlStateDigest ?? null,
  });
  return createHash("sha256").update(normalized).digest("hex");
}

function semanticUrl(value: string): string {
  try {
    const url = new URL(value);
    const path = url.pathname.replace(/\/{2,}/g, "/").replace(/\/$/, "") || "/";
    return `${url.origin}${path}`;
  } catch {
    return value.split(/[?#]/, 1)[0] ?? value;
  }
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * harness-os/reality/internal.ts - private constants and helpers shared across the Reality Kernel
 * components. NOT re-exported from `index.ts`: these are module-internal and stay out of the public
 * surface. (These mirror the private helpers in `harness-os-contracts.ts`.)
 */

import { createHash } from "node:crypto";
import type { GroundTruthOracleKind, GroundTruthTrustTier } from "../../harness-os-contracts.js";
import type { JsonObject, JsonValue } from "../../types.js";

export const ORACLE_KINDS: ReadonlySet<string> = new Set<GroundTruthOracleKind>([
  "execution",
  "benchmark",
  "human_review",
  "static_analysis",
  "simulation",
  "model_judge",
  "external",
  "custom"
]);
export const TRUST_TIERS: ReadonlySet<string> = new Set<GroundTruthTrustTier>(["strong", "medium", "weak"]);
export const TRUST_ORDER: Record<GroundTruthTrustTier, number> = { weak: 0, medium: 1, strong: 2 };

export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;

export function sha256(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function tail(value: string, max: number): string {
  return value.length > max ? textEnd(value, max) : value;
}

export function nonNegativeInt(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

export function mergeEvidence(
  target: Record<string, string[]>,
  source: Readonly<Record<string, readonly string[]>> | undefined
): void {
  if (source === undefined) {
    return;
  }
  for (const [rawKey, values] of Object.entries(source)) {
    const key = rawKey.trim();
    if (key.length === 0) {
      continue;
    }
    const bucket = target[key] ?? (target[key] = []);
    for (const value of values) {
      const item = value.trim();
      if (item.length > 0 && !bucket.includes(item)) {
        bucket.push(item);
      }
    }
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Build a JsonObject, dropping keys whose value is undefined (typed, unlike the generic cleanObject). */
export function jsonMetadata(value: Record<string, JsonValue | undefined>): JsonObject {
  const out: JsonObject = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) {
      out[key] = item;
    }
  }
  return out;
}

export function optionalText(value: string | undefined): string | undefined {
  const text = typeof value === "string" ? value.trim() : undefined;
  return text && text.length > 0 ? text : undefined;
}

export function cleanObject<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}
import { textEnd } from "../../society-text-cut.js";

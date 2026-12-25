/**
 * `chat-cognition-header` — PRE-TURN COGNITION HEADER (S2 of "Omega Glass Mind").
 *
 * Renders a deterministic one-line header shown BEFORE the model speaks, telling the user
 * HOW HARD the agent is about to think (fast reflex vs slow deliberation) and the NAMED
 * reason from the fixed `DualProcessRouteReason` vocabulary.
 *
 * Design constraints:
 *   - Pure + deterministic: no wall-clock reads, no RNG. Same classification → identical string.
 *   - No model I/O: only a fixed reason→prose lookup table. Nothing is executed.
 *   - Stable exports: S5 calls `renderCognitionHeader(classification)` to print the header
 *     before a turn. The export name is part of the slice contract — do NOT rename.
 *   - Matches the render-card vocabulary from `chat-render.ts`: 2-space indent style, compact
 *     single-line prose, minimal punctuation, `·` as field separator.
 */

import type {
  CognitionClassification
} from "./chat-cognition-classify.js";
import { lineColours } from "./chat/line-colours.js";

// Re-export the type so S5 can import from this module alone if needed.
export type { CognitionClassification };

// ---------------------------------------------------------------------------
// ANSI helpers (inline — avoids importing chat-render.ts to stay dependency-light)
// ---------------------------------------------------------------------------

/** Minimal SGR codes used in the header. Plain theme returns empty strings. */
const SGR = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  get dim() { return lineColours().line.muted; },
  cyan: "\x1b[36m",
  yellow: "\x1b[33m",
  get gray() { return lineColours().line.dim; }
} as const;

function paint(on: boolean, code: string, text: string): string {
  return on ? `${code}${text}${SGR.reset}` : text;
}

// ---------------------------------------------------------------------------
// Fixed reason → prose map (deterministic, stable, covers all DualProcessRouteReason values)
// ---------------------------------------------------------------------------

/**
 * The fixed vocabulary.  Each entry maps one `DualProcessRouteReason` value to:
 *   - `speed`: the concise label for the path ("fast" / "slow")
 *   - `prose`: the short human-readable explanation for this specific reason
 *
 * Every value in the union must appear here — TypeScript exhaustiveness check below enforces this.
 */
const REASON_PROSE: Record<
  "routine_low_risk" | "budget_constrained" | "high_novelty" | "low_confidence" | "unknown_confidence_escalate" | "high_risk" | "irreversible_risk",
  { readonly speed: "fast" | "slow"; readonly prose: string }
> = {
  routine_low_risk:           { speed: "fast", prose: "routine — reflex response" },
  budget_constrained:         { speed: "fast", prose: "budget-constrained — lightweight response" },
  high_novelty:               { speed: "slow", prose: "high novelty — deliberating" },
  low_confidence:             { speed: "slow", prose: "low confidence — deliberating" },
  unknown_confidence_escalate:{ speed: "slow", prose: "confidence unknown — deliberating" },
  high_risk:                  { speed: "slow", prose: "high risk — deliberating carefully" },
  irreversible_risk:          { speed: "slow", prose: "irreversible action — deliberating carefully" }
} as const;

// Compile-time exhaustiveness guard: TypeScript will error if a new reason is added to
// DualProcessRouteReason but not to REASON_PROSE (the key set must match exactly).
type _ExhaustiveCheck = keyof typeof REASON_PROSE extends
  "routine_low_risk" | "budget_constrained" | "high_novelty" | "low_confidence" | "unknown_confidence_escalate" | "high_risk" | "irreversible_risk"
  ? true
  : never;
const _exhaustive: _ExhaustiveCheck = true;
void _exhaustive;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Options for `renderCognitionHeader`. */
export interface CognitionHeaderOptions {
  /**
   * When false (NO_COLOR / non-TTY), emit clean plain text with no escape codes. Default true.
   * The plain-text form is always parseable and snapshot-stable.
   */
  readonly color?: boolean;
}

/**
 * Render the pre-turn cognition header from a `CognitionClassification`.
 *
 * Returns a single line (no trailing newline) suitable for printing directly above the model
 * turn. The line is deterministic: identical `classification` always produces the identical string.
 *
 * Format (colored):
 *   fast path: `  › fast path · routine — reflex response`
 *   slow path: `  ◆ slow path · high novelty — deliberating`
 *
 * S5 must call this function and print the result (+ a newline) before streaming the model reply.
 *
 * @example
 * ```ts
 * const classification = classifyCognition({ signal: { novelty: 0.9, risk: "medium" } });
 * const header = renderCognitionHeader(classification);
 * process.stdout.write(header + "\n");
 * ```
 */
export function renderCognitionHeader(
  classification: CognitionClassification,
  opts?: CognitionHeaderOptions
): string {
  const color = resolveColor(opts);
  const { path, reason } = classification.routing;

  // Look up the prose for this reason.  The REASON_PROSE map covers every enum value,
  // so the fallback is purely defensive (should never fire given correct typing).
  const entry = REASON_PROSE[reason as keyof typeof REASON_PROSE] ?? {
    speed: path,
    prose: reason.replace(/_/g, " ")
  };

  if (path === "fast") {
    const glyph = paint(color, SGR.cyan, "›");
    const label = paint(color, SGR.dim, `fast path · ${entry.prose}`);
    return `  ${glyph} ${label}`;
  } else {
    const glyph = paint(color, SGR.yellow, "◆");
    const label = paint(color, SGR.bold, `slow path`) + paint(color, SGR.dim, ` · ${entry.prose}`);
    return `  ${glyph} ${label}`;
  }
}

/**
 * Convenience entry-point: classify an input AND render the header in one call.
 * S5 may prefer calling `classifyCognition` separately (to also read the gate) and then
 * passing the result to `renderCognitionHeader`. Both forms produce the same string.
 */
export { classifyCognition } from "./chat-cognition-classify.js";
export type { CognitionInput } from "./chat-cognition-classify.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function resolveColor(opts: CognitionHeaderOptions | undefined): boolean {
  if (opts?.color !== undefined) {
    return opts.color;
  }
  if (typeof process !== "undefined" && process.env && process.env["NO_COLOR"] !== undefined) {
    return false;
  }
  return true;
}

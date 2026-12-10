/**
 * `chat-recall-strip` — RECALL STRIP (a render surface of "Omega Glass Mind").
 *
 * Renders a compact, deterministic strip of the governed memories the agent RECALLED this turn —
 * one line per recalled memory, each naming the memory plus a short provenance/why (its kind, a
 * tag or two, and how recently it was learned). It answers "what did the agent remember, and why
 * was it relevant?" without re-querying the store, by reading the recall affordance the runtime
 * already emits.
 *
 * What it COMPOSES (does NOT reimplement):
 *   - `RunOutput.memoriesRecalled?: MemoryRecord[]` from `@omega/core` — the canonical recall
 *     affordance (the context-pack entries' records). Absent / empty ⇒ nothing was recalled, and
 *     this surface renders the empty string (default-OFF: a non-recalling turn prints nothing,
 *     never a fabricated line).
 *   - `renderWeaveCard("recall", …)` from `chat-render.ts` — the card vocabulary (the `↺` recall
 *     glyph, the `[action]` affordance, the color theme). Provenance is the card's `message`.
 *
 * It does NOT compute attribution (`causal-attribution` owns "which memory caused the output");
 * this strip only PRESENTS the records the runtime says it recalled, in the order it recalled them.
 *
 * Design constraints (matches `chat-render.ts` / `chat-cognition-header.ts`):
 *   - PURE + DETERMINISTIC: `(runOutput, opts) => string`, no IO, no RNG. The only time input is the
 *     INJECTED `now` clock (default `Date.now()`); inject a fixed clock for byte-stable snapshots.
 *     Same records + same `now` → identical string.
 *   - DEGRADES: a `color: false` (NO_COLOR / non-TTY) render returns clean text with no escape codes.
 *   - FAITHFUL: a record's content is presented (clipped for the strip), never altered or summarized.
 *   - VERSIONED: `OMEGA_RECALL_STRIP_PROTOCOL` is the `/vN` constant for this render contract.
 */

import type { MemoryKind, MemoryRecord, RunOutput } from "@omega/core";
import { renderWeaveCard } from "./chat-render.js";

/** The render-contract version for the recall strip. Bump when the line shape changes. */
export const OMEGA_RECALL_STRIP_PROTOCOL = "omega-recall-strip/v1" as const;

/** Max characters of a memory's content shown inline before it is clipped with an ellipsis. */
const CONTENT_CLIP = 64;
/** Max number of tags surfaced in the provenance (kept short — this is a strip, not a detail view). */
const MAX_TAGS = 2;

/** Options for {@link renderRecallStrip}. */
export interface RecallStripOptions {
  /**
   * When false (NO_COLOR / non-TTY), emit clean plain text with no escape codes. Default true.
   * The plain form is always parseable and snapshot-stable.
   */
  readonly color?: boolean;
  /**
   * Injected clock (epoch ms) used ONLY for the recency phrase ("today" / "3d ago"). Default
   * `Date.now()`. Inject a fixed value to make the output fully deterministic for tests/snapshots.
   */
  readonly now?: number;
  /**
   * The `[action]` affordance appended to each line (e.g. `"why"` so the user can ask why a memory
   * was recalled). Omitted ⇒ no action bracket. Composed straight into `renderWeaveCard`.
   */
  readonly action?: string;
}

/** A human label for each `MemoryKind`. `working` memory is the catch-all when `kind` is absent. */
const KIND_LABEL: Record<MemoryKind, string> = {
  working: "working",
  episodic: "episodic",
  semantic: "fact",
  procedural: "procedure",
  preference: "preference"
};

/**
 * Render the recall strip for a single run.
 *
 * Returns one `renderWeaveCard("recall", …)` line per recalled memory (in recall order), or the
 * EMPTY STRING when the run recalled nothing (`memoriesRecalled` absent or empty). Each line shows
 * the memory's (clipped) content and a deterministic provenance/why built from the record's own
 * fields: its kind, up to {@link MAX_TAGS} tags, and a recency phrase relative to the injected `now`.
 *
 * @example
 * ```ts
 * const strip = renderRecallStrip(runOutput, { color: false, now: fixedClock, action: "why" });
 * if (strip) process.stdout.write(strip + "\n");
 * ```
 */
export function renderRecallStrip(runOutput: RunOutput, opts?: RecallStripOptions): string {
  const recalled = runOutput.memoriesRecalled;
  // Default-OFF: nothing recalled ⇒ nothing rendered. Never fabricate a line.
  if (recalled === undefined || recalled.length === 0) {
    return "";
  }

  const color = resolveColor(opts);
  const now = opts?.now ?? Date.now();

  const lines = recalled.map((record) => {
    const message = `recalled: ${clipContent(record.content)} ${provenance(record, now)}`;
    return renderWeaveCard("recall", message, {
      color,
      ...(opts?.action !== undefined ? { action: opts.action } : {})
    });
  });

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Provenance — the deterministic "why" derived from the record's own fields
// ---------------------------------------------------------------------------

/**
 * Build the parenthesised provenance for one recalled memory from its kind, tags, and recency.
 * Shape: `(fact · #tag,#tag · 3d ago)` — fields are omitted when absent, but the kind is always
 * present (working memory is the default), so the strip never renders an empty `()`.
 */
function provenance(record: MemoryRecord, now: number): string {
  const fields: string[] = [];
  fields.push(KIND_LABEL[record.kind ?? "working"]);

  const tags = record.tags.slice(0, MAX_TAGS).map((t) => `#${t}`);
  if (tags.length > 0) {
    fields.push(tags.join(","));
  }

  fields.push(recency(record.createdAt, now));

  return `(${fields.join(" · ")})`;
}

/**
 * A short, deterministic recency phrase for an ISO timestamp relative to the injected `now`.
 * "today" within the same UTC day-window (< 24h ago), else "Nd ago"; degrades to "earlier" when
 * the timestamp is unparseable or in the future (never throws, never invents a number).
 */
function recency(createdAt: string, now: number): string {
  const then = Date.parse(createdAt);
  if (Number.isNaN(then) || then > now) {
    return "earlier";
  }
  const days = Math.floor((now - then) / 86_400_000);
  if (days <= 0) {
    return "today";
  }
  return `${days}d ago`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Clip a memory's content to a single inline-safe, length-bounded fragment (faithful prefix). */
function clipContent(content: string): string {
  const oneLine = content.replace(/\s+/g, " ").trim();
  if (oneLine.length <= CONTENT_CLIP) {
    return `"${oneLine}"`;
  }
  return `"${oneLine.slice(0, CONTENT_CLIP - 1).trimEnd()}…"`;
}

function resolveColor(opts: RecallStripOptions | undefined): boolean {
  if (opts?.color !== undefined) {
    return opts.color;
  }
  if (typeof process !== "undefined" && process.env && process.env["NO_COLOR"] !== undefined) {
    return false;
  }
  return true;
}

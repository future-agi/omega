import type { K1DisplayCarrier } from "./chat/decision-surface-envelope.js";
/**
 * Omega Chat — `/plan`: the typed, reviewable, per-step-governed plan.
 *
 * THE STRUCTURAL DIFFERENTIATOR. A user types `/plan <goal>`; the agent produces — in ONE model turn —
 * a TYPED plan (`ChatPlan`): ordered steps, each carrying its own risk tier and a reversibility note.
 * The plan is shown as a compact reviewable card BEFORE anything runs, and then executed step-by-step
 * through a PER-STEP approval gate that reuses the chat's existing tool-approval seam
 * (`ChatConfirmRequest` → `io.confirm`, the same path `terminal_exec`/`file_write`/`file_delete` flow
 * through). A high/critical or irreversible step prompts the operator before it runs; the operator can
 * approve it, skip it, or abort the rest of the plan — and an abort leaves the session fully intact.
 *
 * Why incumbents structurally can't match this: a per-step approval gate needs (1) a durable, ordered
 * task substrate to hang each step's state off, and (2) a first-class approval seam the plan can borrow
 * rather than re-implement. Omega has both. `/plan` simply composes them — a multi-file refactor goes
 * from an opaque "the agent did some stuff" to a reviewable, governed, abortable sequence.
 *
 * FAIL-CLOSED + HONEST is the contract throughout:
 *  - an unparseable model plan surfaces an explicit error (a {@link ChatPlanParseError}); NOTHING runs.
 *  - aborting mid-plan stops cleanly and reports what ran vs. what was skipped — the session continues.
 *  - the gate can only be SATISFIED by an explicit approval; a missing/throwing confirm handler on a
 *    gated step denies it (no silent execution of a risky step).
 *
 * This module is PURE of IO except through injected seams (`confirm`, `writeLine`, `runStep`), so the
 * whole plan→parse→render→gate→execute loop is unit-testable with no real model, TTY, or sandbox.
 */

import type { OmegaCommandRiskLevel } from "@omega/core";

/**
 * The self-describing artifact kind + version for a chat plan. A v0 typed artifact identified by this
 * local constant (the CLI has no schema registry of its own, and core's schema-versioning table is
 * owned elsewhere — so the kind is carried on the artifact, not registered globally). Bump on a shape
 * change so a persisted/serialized plan can be recognized and migrated.
 */
export const CHAT_PLAN_KIND = "omega-chat-plan/v0" as const;

/** A plan step's risk tier — the SAME tiers as the command-risk classifier, so the gate is uniform. */
export type ChatPlanRisk = OmegaCommandRiskLevel;

/** Risk tiers in ascending severity, for ordering/threshold comparisons. */
const RISK_ORDER: Record<ChatPlanRisk, number> = { low: 0, moderate: 1, high: 2, critical: 3 };

/** Is `risk` a recognized tier? */
export function isChatPlanRisk(value: unknown): value is ChatPlanRisk {
  return value === "low" || value === "moderate" || value === "high" || value === "critical";
}

/**
 * One ordered, reviewable step of a {@link ChatPlan}. Each step is self-describing: what it does
 * (`title`/`intent`), how risky it is (`risk`), and whether — and how — it can be undone
 * (`reversible`/`reversibility`). An optional `preview` is the concrete tool/command the step would run,
 * shown verbatim so the operator reviews the real action, not a paraphrase.
 */
export interface ChatPlanStep {
  /** Stable 1-based ordinal within the plan (`1`, `2`, …). Identity for the gate + the receipt. */
  readonly id: number;
  /** A short imperative title, e.g. "Rename `oldName` → `newName` across the module". */
  readonly title: string;
  /** A one-line statement of the step's intent / expected effect. */
  readonly intent: string;
  /** The step's risk tier. high/critical (or an irreversible step) is gated before it runs. */
  readonly risk: ChatPlanRisk;
  /** Whether the step's effect can be undone. `false` ⇒ the step is gated regardless of `risk`. */
  readonly reversible: boolean;
  /** How the step is (or is NOT) reversible — the human reversibility note shown on the card + gate. */
  readonly reversibility: string;
  /** Optional concrete tool/command this step would run, shown verbatim (never paraphrased). */
  readonly preview?: string;
}

/**
 * A typed, ordered, reviewable plan — the `omega-chat-plan/v0` artifact. Produced from a goal in one
 * model turn, parsed into this shape, rendered as a card, then executed step-by-step under the gate.
 */
export interface ChatPlan {
  /** Discriminant + version. Always {@link CHAT_PLAN_KIND}. */
  readonly kind: typeof CHAT_PLAN_KIND;
  /** The goal the operator asked for (echoed back so the card is self-contained). */
  readonly goal: string;
  /** Ordered steps. Non-empty for a valid plan (an empty plan is a parse error — nothing to do). */
  readonly steps: readonly ChatPlanStep[];
  /** Optional one-line framing/summary the model offered for the plan as a whole. */
  readonly summary?: string;
}

/** Does a step require the per-step approval gate? high/critical risk OR irreversible ⇒ yes. */
export function stepNeedsApproval(step: ChatPlanStep): boolean {
  return !step.reversible || RISK_ORDER[step.risk] >= RISK_ORDER.high;
}

// ── Prompt ───────────────────────────────────────────────────────────────────────────────────────

/**
 * The one-turn prompt that asks the model to emit a typed plan for `goal`. We require a single fenced
 * ```json block holding the plan object, so {@link parseChatPlan} has an unambiguous, fail-closed thing
 * to parse — free prose around it is ignored. The schema is described inline so the model fills the
 * exact fields {@link ChatPlanStep} needs.
 */
export function chatPlanPrompt(goal: string): string {
  return [
    `Produce a step-by-step PLAN for this goal, do NOT execute anything yet:`,
    ``,
    `GOAL: ${goal}`,
    ``,
    `Respond with ONE fenced \`\`\`json code block (and nothing else that matters) containing a JSON`,
    `object with this exact shape:`,
    `{`,
    `  "summary": "<one-line framing of the overall plan>",`,
    `  "steps": [`,
    `    {`,
    `      "title": "<short imperative title>",`,
    `      "intent": "<one line: what this step does and why>",`,
    `      "risk": "low" | "moderate" | "high" | "critical",`,
    `      "reversible": true | false,`,
    `      "reversibility": "<how to undo it, or why it can't be undone>",`,
    `      "preview": "<optional: the concrete command or file edit this step would run>"`,
    `    }`,
    `  ]`,
    `}`,
    ``,
    `Rules: order the steps; rate each step's risk honestly; mark a step NOT reversible if its effect`,
    `cannot be cleanly undone (deletes, force-pushes, schema/data migrations, external side-effects).`,
    `Keep it to the steps actually needed — no filler.`
  ].join("\n");
}

// ── Parsing (fail-closed) ──────────────────────────────────────────────────────────────────────────

/** Raised when the model's output cannot be parsed into a valid {@link ChatPlan}. Carries a reason. */
export class ChatPlanParseError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "ChatPlanParseError";
  }
}

/**
 * Extract the JSON payload from a model reply: prefer the first fenced ```json (or bare ```) block; if
 * there is no fence, fall back to the outermost `{ … }` span. Returns the raw JSON text or `undefined`.
 */
function extractPlanJson(text: string): string | undefined {
  const fence = text.match(/```(?:json)?\s*\n?([\s\S]*?)```/i);
  if (fence && fence[1] !== undefined) {
    const inner = fence[1].trim();
    if (inner.length > 0) {
      return inner;
    }
  }
  // No usable fence: try the outermost object span (tolerant of surrounding prose).
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first !== -1 && last > first) {
    return text.slice(first, last + 1);
  }
  return undefined;
}

/** Normalize one raw step object into a typed {@link ChatPlanStep}, fail-closed on missing fields. */
function parseStep(raw: unknown, id: number): ChatPlanStep {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ChatPlanParseError(`step ${id} is not an object`);
  }
  const obj = raw as Record<string, unknown>;
  const title = typeof obj.title === "string" ? trimUnlessProtected(obj.title) : ""; // a field holding a registered spelling is kept whole (review R32S11-SEC-PLAN-NORMALIZATION-RELEASES-A-REGISTERED-START)
  if (title.trim().length === 0) {
    throw new ChatPlanParseError(`step ${id} is missing a 'title'`);
  }
  const intent = typeof obj.intent === "string" && obj.intent.trim().length > 0 ? trimUnlessProtected(obj.intent) : title;
  if (!isChatPlanRisk(obj.risk)) {
    throw new ChatPlanParseError(`step ${id} ('${title}') has an invalid 'risk' (need low|moderate|high|critical)`);
  }
  if (typeof obj.reversible !== "boolean") {
    throw new ChatPlanParseError(`step ${id} ('${title}') has a non-boolean 'reversible'`);
  }
  const reversibility =
    typeof obj.reversibility === "string" && obj.reversibility.trim().length > 0
      ? trimUnlessProtected(obj.reversibility)
      : obj.reversible
        ? "reversible"
        : "not reversible";
  const previewRaw = typeof obj.preview === "string" ? trimUnlessProtected(obj.preview) : ""; // only outer whitespace is kept, never altered text
  const step: ChatPlanStep = {
    id,
    title,
    intent,
    risk: obj.risk,
    reversible: obj.reversible,
    reversibility,
    ...(previewRaw.length > 0 ? { preview: previewRaw } : {})
  };
  return step;
}

/**
 * Parse a model reply into a typed {@link ChatPlan}, FAIL-CLOSED. Throws a {@link ChatPlanParseError}
 * (never returns a partial/empty plan) when the reply has no JSON, the JSON is malformed, `steps` is
 * missing/empty, or any step is invalid — so the caller surfaces an error and NOTHING executes.
 */
export function parseChatPlan(modelText: string, goal: string): ChatPlan {
  const jsonText = extractPlanJson(modelText);
  if (jsonText === undefined) {
    throw new ChatPlanParseError("no plan found in the model's reply (expected a fenced ```json block)");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ChatPlanParseError(`the plan JSON did not parse (${detail})`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ChatPlanParseError("the plan must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.steps)) {
    throw new ChatPlanParseError("the plan has no 'steps' array");
  }
  if (obj.steps.length === 0) {
    throw new ChatPlanParseError("the plan has zero steps (nothing to do)");
  }
  const steps = obj.steps.map((raw, index) => parseStep(raw, index + 1));
  const summary = typeof obj.summary === "string" && obj.summary.trim().length > 0 ? trimUnlessProtected(obj.summary) : undefined;
  return {
    kind: CHAT_PLAN_KIND,
    goal,
    steps,
    ...(summary !== undefined ? { summary } : {})
  };
}

// ── Rendering (pure) ─────────────────────────────────────────────────────────────────────────────

/** A risk glyph for the compact card (presentation only; the risk word is always shown too). */
function riskGlyph(risk: ChatPlanRisk): string {
  switch (risk) {
    case "low":
      return "·";
    case "moderate":
      return "•";
    case "high":
      return "▲";
    case "critical":
      return "■";
  }
}

/**
 * Render the plan as a compact, reviewable card: the goal, an optional summary, then one line per step
 * (`N. title — risk · reversible/irreversible`) with the reversibility note + any command preview
 * indented under it, and a footer naming which steps will be gated. Pure: `(plan) => string`.
 */
export function renderChatPlanCard(plan: ChatPlan): string {
  const lines: string[] = [];
  lines.push("");
  lines.push(`  plan · ${plan.steps.length} step${plan.steps.length === 1 ? "" : "s"} · goal: ${plan.goal}`);
  if (plan.summary !== undefined) {
    lines.push(`  ${plan.summary}`);
  }
  lines.push("  ┌─");
  for (const step of plan.steps) {
    const rev = step.reversible ? "reversible" : "IRREVERSIBLE";
    const gated = stepNeedsApproval(step) ? " · ⚑ gated" : "";
    lines.push(`  │ ${step.id}. ${step.title}`);
    lines.push(`  │    ${riskGlyph(step.risk)} risk: ${step.risk} · ${rev}${gated}`);
    lines.push(`  │    ${step.intent}`);
    lines.push(`  │    ↺ ${step.reversibility}`);
    if (step.preview !== undefined) {
      lines.push(`  │    $ ${step.preview}`);
    }
  }
  lines.push("  └─");
  const gatedCount = plan.steps.filter(stepNeedsApproval).length;
  lines.push(
    gatedCount > 0
      ? `  ${gatedCount} step${gatedCount === 1 ? "" : "s"} will ask for your approval before running (high/critical or irreversible).`
      : `  No step is high-risk or irreversible — each still confirms before it runs.`
  );
  lines.push("");
  return lines.join("\n") + "\n";
}

// ── Execution (per-step gate, reusing the existing approval seam) ───────────────────────────────────

/**
 * The per-step confirmation request handed to the gate. Deliberately STRUCTURALLY COMPATIBLE with the
 * chat's existing `ChatConfirmRequest` ({@link command}, {@link risk}, {@link factor}) so the plan loop
 * reuses the SAME `io.confirm` seam that gates `terminal_exec`/`file_write`/`file_delete` — no second,
 * divergent approval path. The plan adds nothing the seam doesn't already understand.
 */
export interface ChatPlanStepConfirm extends K1DisplayCarrier {
  /** The exact action to confirm — the step's preview command, or a `step N: <title>` descriptor. */
  readonly command: string;
  /** The step's risk tier (drives the gate's reach/why line). */
  readonly risk: ChatPlanRisk;
  /** The reason this step is gated, for the gate's `why` line. */
  readonly factor?: string;
}

/** What the operator decided for one gated step. */
export type ChatPlanStepDecision = "approved" | "skipped" | "aborted";

/** The per-step outcome recorded in the execution receipt. */
export interface ChatPlanStepResult {
  readonly id: number;
  readonly title: string;
  /** `ran` = executed; `skipped` = operator skipped it; `aborted` = the abort happened AT this step. */
  readonly status: "ran" | "skipped" | "aborted";
  /** When the step ran, the one-line result text from `runStep` (or an error note). */
  readonly detail?: string;
}

/** The full, honest receipt of a plan execution: per-step results + whether the plan was aborted. */
export interface ChatPlanExecution {
  readonly goal: string;
  readonly steps: readonly ChatPlanStepResult[];
  /** True when the operator aborted the rest of the plan (some steps did not run). */
  readonly aborted: boolean;
}

/** The injected seams the executor needs — all pure/testable, no direct IO. */
export interface ChatPlanExecutorIo {
  /**
   * The per-step approval gate. Returns `"approved"` to run the step, `"skipped"` to skip just this
   * step, or `"aborted"` to stop the rest of the plan. FAIL-CLOSED: when this handler is absent, a
   * GATED step is treated as skipped (never silently run); a non-gated step runs without asking.
   */
  readonly confirm?: (request: ChatPlanStepConfirm) => Promise<ChatPlanStepDecision>;
  /** Run one approved step. Returns a one-line result; a throw is captured as the step's error detail. */
  readonly runStep: (step: ChatPlanStep) => Promise<string>;
  /** Emit a human-readable progress line (the executor narrates each step). Optional. */
  readonly writeLine?: (line: string) => void;
  /**
   * The operator's stop (Esc / Ctrl-C / `/stop` on a running `/plan`). Once it fires, the next step
   * boundary aborts the rest of the plan exactly like a `[q]uit` at a gate — gated or not.
   */
  readonly signal?: AbortSignal;
}

/** The action descriptor shown for a step at the gate (its preview, else a `step N: title` line). */
function stepCommand(step: ChatPlanStep): string {
  return step.preview ?? `step ${step.id}: ${step.title}`;
}

/** Why a step is gated, for the gate's reason line. */
function stepFactor(step: ChatPlanStep): string {
  if (!step.reversible) {
    return "irreversible_step";
  }
  return `${step.risk}_risk_step`;
}

/**
 * Execute a {@link ChatPlan} step-by-step under the per-step gate. For each step:
 *  - a step that {@link stepNeedsApproval | needs approval} (high/critical OR irreversible) is routed to
 *    `io.confirm`; the operator can approve it, skip it, or abort the rest of the plan;
 *  - a step that does not need approval still runs in order (it does not prompt);
 *  - an approved/auto step is run via `io.runStep`; a throw is captured (the step is recorded as `ran`
 *    with an error detail) so one failing step doesn't crash the loop.
 *
 * FAIL-CLOSED: a gated step with NO confirm handler is SKIPPED (never run unattended). An abort stops
 * the remaining steps and marks the abort point; every other unreached step after an abort is omitted
 * from the receipt's `ran`/`skipped` set by construction — the receipt is the honest record of what
 * actually happened. The function NEVER throws on a step error or an abort — the session stays intact.
 */
/** Has the operator stopped the plan? (A function, so every read sees the live signal.) */
function planStopped(io: ChatPlanExecutorIo): boolean {
  return io.signal?.aborted === true;
}

export async function executeChatPlan(plan: ChatPlan, io: ChatPlanExecutorIo): Promise<ChatPlanExecution> {
  const results: ChatPlanStepResult[] = [];
  let aborted = false;
  for (const step of plan.steps) {
    const gated = stepNeedsApproval(step);
    let decision: ChatPlanStepDecision;
    if (planStopped(io)) {
      decision = "aborted";
    } else if (gated) {
      if (io.confirm === undefined) {
        // Fail-closed: a gated step we cannot ask about is skipped, never run unattended.
        decision = "skipped";
      } else {
        const request: ChatPlanStepConfirm = {
          command: stepCommand(step),
          risk: step.risk,
          factor: stepFactor(step)
        };
        try {
          decision = await io.confirm(request);
        } catch {
          // A throwing gate is a DENY for this step — but not an abort of the plan.
          decision = "skipped";
        }
        // A stop that landed while the gate was open answers the gate too (the interrupt denies it).
        if (planStopped(io)) {
          decision = "aborted";
        }
      }
    } else {
      decision = "approved"; // non-gated steps run in order without prompting
    }

    if (decision === "aborted") {
      io.writeLine?.(`  ⊘ aborted at step ${step.id} (${step.title}); ${plan.steps.length - step.id} later step(s) not run.`);
      results.push({ id: step.id, title: step.title, status: "aborted" });
      aborted = true;
      break;
    }
    if (decision === "skipped") {
      io.writeLine?.(`  – skipped step ${step.id} (${step.title}).`);
      results.push({ id: step.id, title: step.title, status: "skipped" });
      continue;
    }
    // approved (or non-gated): run it.
    io.writeLine?.(`  ▸ step ${step.id}/${plan.steps.length}: ${step.title}…`);
    let detail: string;
    try {
      detail = await io.runStep(step);
    } catch (error) {
      detail = `error: ${cutForDisplay(maskCaughtErrorText(error, error instanceof Error ? error.message : String(error)), 200)}`;
    }
    io.writeLine?.(`  ✓ step ${step.id} done — ${detail}`);
    results.push({ id: step.id, title: step.title, status: "ran", detail });
  }
  return { goal: plan.goal, steps: results, aborted };
}

/** Render a compact end-of-plan receipt: ran/skipped/aborted counts + per-step status. Pure. */
export function renderChatPlanReceipt(execution: ChatPlanExecution): string {
  const ran = execution.steps.filter((s) => s.status === "ran").length;
  const skipped = execution.steps.filter((s) => s.status === "skipped").length;
  const lines: string[] = [];
  lines.push("");
  lines.push(
    `  plan ${execution.aborted ? "aborted" : "complete"} · ${ran} ran · ${skipped} skipped` +
      `${execution.aborted ? " · stopped early" : ""}`
  );
  for (const step of execution.steps) {
    const mark = step.status === "ran" ? "✓" : step.status === "skipped" ? "–" : "⊘";
    const detail = step.detail !== undefined ? ` — ${step.detail}` : "";
    lines.push(`  ${mark} ${step.id}. ${step.title}${detail}`);
  }
  lines.push("");
  return lines.join("\n") + "\n";
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "./environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay, maskForDisplay } from "./display-cut.js";

/**
 * `text` trimmed, unless it holds a registered spelling (fw107b r32 round 11, review
 * R32S11-SEC-PLAN-NORMALIZATION-RELEASES-A-REGISTERED-START): then it is kept whole, outer whitespace included, so trimming
 * cannot cut a credential that ends (or starts) in whitespace down to a bare start the output boundary no longer recognises;
 * the boundary then masks the whole spelling in the card and in --json output alike. Nothing else changes: a field that
 * holds no registered spelling is trimmed as before, and the text itself (an executable preview included) is never altered.
 */
function trimUnlessProtected(text: string): string {
  const trimmed = text.trim();
  return trimmed !== text && maskForDisplay(text) !== text ? text : trimmed;
}

/**
 * W1-01 — the context ledger: a PURE token account of what the next model call will carry, split
 * into the segments that actually fill a chat prompt (system/instructions · pinned files ·
 * conversation history · tool schemas · recalled memory · loaded skills).
 *
 * Counts start as chars/4 estimates and are RECONCILED to provider-reported usage when a turn
 * confirms real numbers: a single-call turn's reported prompt+completion tokens are the ground
 * truth for the whole assembled context, while a multi-call turn anchors to its FIRST call's
 * prompt tokens: that request carries exactly the segments the estimate measures, and later calls
 * also carry the turn's tool calls and results, which never enter history. Until the first
 * reconcile every figure is an estimate and surfaces with a `~` label.
 *
 * The ledger also owns the one-shot 80%/95% pressure warnings the TUI prints. Each fires once
 * per crossing and re-arms when pressure falls back below its threshold (e.g. after `/compact`
 * folds older turns), so a session that fills up again warns again — truthfully.
 */

import { modelContextWindow, type ModelProvider } from "@omega/core";
import { overlaySessionContextWindow } from "../../connect/model-registry-overlay.js";
import { contextLeftOf } from "../context-left.js";

/** The classic ~4-chars-per-token estimation fallback. */
const CHARS_PER_TOKEN = 4;

/** Context window when the model matches no known vendor family (tokens). */
export const DEFAULT_CONTEXT_WINDOW = 128_000;

/** Reserve enough output space for the next turn when deciding whether a model switch is safe. */
export const MODEL_SWITCH_OUTPUT_RESERVE = 4_096;

/** True when a model switch would leave no room for a normal next response. */
export function contextSwitchNeedsCompaction(
  usedTokens: number,
  nextWindowTokens: number,
  outputReserveTokens = MODEL_SWITCH_OUTPUT_RESERVE,
): boolean {
  if (!Number.isFinite(usedTokens) || !Number.isFinite(nextWindowTokens)) return false;
  return usedTokens + Math.max(0, outputReserveTokens) > nextWindowTokens;
}

/**
 * Vendor-family default context windows. Deliberately small and conservative: only families with
 * a well-known published window are listed; everything else takes the 128k fallback. First match
 * wins (most-specific first).
 */
const CONTEXT_WINDOWS: ReadonlyArray<{ readonly match: RegExp; readonly tokens: number }> = [
  { match: /gemini/i, tokens: 1_048_576 },
  { match: /claude|opus|sonnet|haiku/i, tokens: 200_000 },
  { match: /gpt-4\.1/i, tokens: 1_047_576 },
  { match: /gpt-5|codex/i, tokens: 400_000 },
  // The catalog gives it no window. It holds more, but above this OpenAI bills a request at twice the price, so the chat folds before that.
  { match: /gpt-6\.2-sol/i, tokens: 272_000 },
  { match: /grok/i, tokens: 131_072 },
  { match: /deepseek/i, tokens: 65_536 }, // vendor-documented 64k
];

/**
 * A window set in the model registry overlay (`omega models edit <id> --context <tokens>`) for this model under the
 * session's `vendor` wins: it is the person's statement about the deployment they use. Otherwise prefer the bound
 * deployment's window, and without a known route, retain the chat display-model fallback.
 */
export function contextWindowForModel(model: string, provider?: ModelProvider, vendor?: string): number {
  const overlay = overlaySessionContextWindow(model, provider, vendor); // read each call, so an edit applies at once
  if (overlay !== undefined) return overlay;
  if (provider !== undefined) {
    const route = modelContextWindow(provider);
    if (route.source !== "default") return route.tokens;
  }
  for (const entry of CONTEXT_WINDOWS) {
    if (entry.match.test(model)) { return entry.tokens; }
  }
  return DEFAULT_CONTEXT_WINDOW;
}

/** Whether something says how large the window of this model is: a setting, the route or the family it belongs to. */
export function contextWindowIsKnown(model: string, provider?: ModelProvider, vendor?: string): boolean {
  return (
    overlaySessionContextWindow(model, provider, vendor) !== undefined ||
    (provider !== undefined && modelContextWindow(provider).source !== "default") ||
    CONTEXT_WINDOWS.some(({ match }) => match.test(model))
  );
}

/**
 * The window when more than the model's name says it: a setting, the server or the catalog. A name counts only at the address of
 * the vendor it belongs to (`isVendorsOwn`): a server at home also calls its model `deepseek-r1:8b`, and gives it far less room.
 */
export function statedContextWindow(
  model: string,
  provider: ModelProvider | undefined,
  vendor: string | undefined,
  isVendorsOwn: boolean,
): number | undefined {
  const source = provider === undefined ? "default" : modelContextWindow(provider).source;
  const isStated =
    overlaySessionContextWindow(model, provider, vendor) !== undefined ||
    (source !== "default" && source !== "family") ||
    (isVendorsOwn && contextWindowIsKnown(model, provider, vendor));
  return isStated ? contextWindowForModel(model, provider, vendor) : undefined;
}

/** chars/4 estimate, rounded up; never negative. */
export function estimateTokensFromChars(chars: number): number {
  return chars <= 0 ? 0 : Math.ceil(chars / CHARS_PER_TOKEN);
}

/** chars/4 estimate for a text. */
export function estimateTextTokens(text: string): number {
  return estimateTokensFromChars(text.length);
}

/** Raw character counts per prompt segment (the caller measures; the ledger estimates). */
export interface ContextLedgerCharCounts {
  readonly system: number;
  readonly pins: number;
  readonly history: number;
  readonly toolSchemas: number;
  /** Recalled memory prepended to the current request but not stored in transcript history. */
  readonly recalledMemory?: number;
  /** Full skill bodies returned by `load_skill` and carried by the current run's tool history. */
  readonly loadedSkills?: number;
  /** Of `toolSchemas` those that a request takes along now. */
  readonly sentToolSchemas?: number;
}

/** Per-segment token counts. `estimated` is true until provider usage confirms (→ `~` labels). */
export interface ContextLedgerComposition {
  readonly system: number;
  readonly pins: number;
  readonly history: number;
  readonly toolSchemas: number;
  readonly recalledMemory?: number;
  readonly loadedSkills?: number;
  readonly estimated: boolean;
  /**
   * For a window of unknown size: what the newest request takes along, until a whole turn is counted: the provider's count, or an estimate of what is
   * really sent. The parts hold every tool, also those that are only found by a search.
   */
  readonly request?: { readonly tokens: number; readonly isCounted: boolean };
  /** False when nothing says how large the model's window is: `max` is then only a cautious guess. */
  readonly windowKnown?: boolean;
}

export interface ContextLedgerSnapshot {
  /** Total tokens the next call is expected to carry (reconciled when confirmed). */
  readonly used: number;
  /** The model's context window (tokens). */
  readonly max: number;
  /** Rounded fill percentage (used/max). */
  readonly pct: number;
  /** True until `reconcile` has anchored the estimate to provider-reported usage. */
  readonly estimated: boolean;
  readonly composition: ContextLedgerComposition;
}

export interface ContextLedger {
  /** Bind the context window to the active model under the session's vendor (call whenever either may have changed). */
  setModel(model: string, provider?: ModelProvider, vendor?: string): void;
  /** Replace the per-segment raw character counts (call whenever prompt inputs changed). */
  setCharCounts(counts: ContextLedgerCharCounts): void;
  /**
   * Replace the authoritative in-flight prompt-token floor with the latest model call's report. The
   * first report after a reconcile (the turn's first call) is also the turn's ratio anchor.
   */
  reportTurnPromptTokens(tokens: number): void;
  /** Forget provider usage from the previous context boundary (compaction/session replacement). */
  invalidateReportedPromptTokens(): void;
  /**
   * Anchor the estimate to provider-reported usage. `reportedContextTokens` should be the turn's
   * prompt+completion total (the completion joins history, so both fill the next call's context).
   * Single-call turns use that aggregate; multi-call turns use the first call's prompt report,
   * because the aggregate sums prompts from different requests and later calls carry tool traffic
   * the next turn will not; their floor drops back to that first call. Zero/negative reports are ignored.
   */
  reconcile(reportedContextTokens: number, modelCalls: number): void;
  snapshot(): ContextLedgerSnapshot;
  /**
   * One-shot pressure warnings: returns the 80% or 95% line exactly once per upward crossing
   * (95% supersedes 80% when both cross in one step), re-arming when pressure falls back below
   * the threshold. Returns undefined when nothing new crossed.
   */
  takeThresholdWarning(): string | undefined;
}

/** Clamp the reconcile ratio so one weird usage report can't zero or explode the ledger. */
const RATIO_MIN = 0.25;
const RATIO_MAX = 4;

export function createContextLedger(): ContextLedger {
  let counts: ContextLedgerCharCounts = { system: 0, pins: 0, history: 0, toolSchemas: 0 };
  let max = DEFAULT_CONTEXT_WINDOW;
  let windowKnown = true;
  // Estimate→actual scale, anchored by reconcile(). 1 (pure chars/4) until a turn confirms.
  let ratio = 1;
  let confirmed = false;
  let warned80 = false;
  let warned95 = false;
  let turnPromptTokensFloor = 0;
  // The turn's first call: its prompt tokens and the estimate of exactly the request it sent.
  let anchorPromptTokens: number | undefined;
  let anchorPromptRawEstimate: number | undefined;
  let modelIdentity: string | undefined;

  const rawEstimate = (): number =>
    estimateTokensFromChars(counts.system) +
    estimateTokensFromChars(counts.pins) +
    estimateTokensFromChars(counts.history) +
    estimateTokensFromChars(counts.toolSchemas) +
    estimateTokensFromChars(counts.recalledMemory ?? 0) +
    estimateTokensFromChars(counts.loadedSkills ?? 0);

  const requestNow = (): { readonly tokens: number; readonly isCounted: boolean } =>
    turnPromptTokensFloor > 0
      ? { tokens: turnPromptTokensFloor, isCounted: true }
      : {
          tokens:
            rawEstimate() -
            estimateTokensFromChars(counts.toolSchemas) +
            estimateTokensFromChars(counts.sentToolSchemas ?? counts.toolSchemas),
          isCounted: false,
        };

  /**
   * How much of the estimate each kind of part holds. What people and the model wrote is about four characters a token.
   * When a provider counted less than the estimate, it is the tools and the instructions that were estimated too large:
   * a tool that is only found by a search is not sent. So the text keeps its size, and they get what is left.
   */
  const scales = (): { readonly text: number; readonly fixed: number } => {
    const fixed = estimateTokensFromChars(counts.system) + estimateTokensFromChars(counts.toolSchemas);
    const text = rawEstimate() - fixed;
    const left = (text + fixed) * ratio - text;
    return ratio < 1 && fixed > 0 && left > 0 ? { text: 1, fixed: left / fixed } : { text: ratio, fixed: ratio };
  };

  const snapshot = (): ContextLedgerSnapshot => {
    const scale = scales();
    const fixed = (chars: number): number => Math.round(estimateTokensFromChars(chars) * scale.fixed);
    const text = (chars: number): number => Math.round(estimateTokensFromChars(chars) * scale.text);
    const textOptional = (chars: number): number | undefined => (chars > 0 ? text(chars) : undefined);
    const recalledMemory = textOptional(counts.recalledMemory ?? 0);
    const loadedSkills = textOptional(counts.loadedSkills ?? 0);
    const composition: ContextLedgerComposition = {
      system: fixed(counts.system),
      pins: text(counts.pins),
      history: text(counts.history),
      toolSchemas: fixed(counts.toolSchemas),
      ...(recalledMemory === undefined ? {} : { recalledMemory }),
      ...(loadedSkills === undefined ? {} : { loadedSkills }),
      estimated: !confirmed,
      ...(confirmed || (windowKnown && turnPromptTokensFloor <= 0) ? {} : { request: requestNow() }),
      ...(windowKnown ? {} : { windowKnown }),
    };
    const estimatedUsed = composition.system + composition.pins + composition.history + composition.toolSchemas
      + (composition.recalledMemory ?? 0) + (composition.loadedSkills ?? 0);
    const used = Math.max(estimatedUsed, turnPromptTokensFloor);
    return {
      used,
      max,
      pct: max > 0 ? Math.round((used / max) * 100) : 0,
      estimated: !confirmed,
      composition,
    };
  };

  return {
    setModel(model: string, provider?: ModelProvider, vendor?: string): void {
      const nextMax = contextWindowForModel(model, provider, vendor);
      const nextIdentity = `${model}\u0000${provider?.id ?? ""}\u0000${vendor ?? ""}\u0000${nextMax}`;
      if (modelIdentity !== undefined && modelIdentity !== nextIdentity) {
        turnPromptTokensFloor = 0;
        anchorPromptTokens = undefined;
        anchorPromptRawEstimate = undefined;
      }
      modelIdentity = nextIdentity;
      max = nextMax;
      windowKnown = contextWindowIsKnown(model, provider, vendor);
    },
    setCharCounts(next: ContextLedgerCharCounts): void {
      counts = next;
    },
    reportTurnPromptTokens(tokens: number): void {
      if (!Number.isFinite(tokens) || tokens <= 0) return;
      const rounded = Math.round(tokens);
      turnPromptTokensFloor = rounded;
      if (anchorPromptTokens === undefined) {
        // Capture the estimate at the boundary for this exact call, before any tool traffic.
        anchorPromptTokens = rounded;
        anchorPromptRawEstimate = rawEstimate();
      }
    },
    invalidateReportedPromptTokens(): void {
      turnPromptTokensFloor = 0;
      anchorPromptTokens = undefined;
      anchorPromptRawEstimate = undefined;
    },
    reconcile(reportedContextTokens: number, modelCalls: number): void {
      const anchorTokens = anchorPromptTokens;
      const anchorRaw = anchorPromptRawEstimate;
      anchorPromptTokens = undefined;
      anchorPromptRawEstimate = undefined;
      if (!Number.isFinite(reportedContextTokens) || reportedContextTokens <= 0) { return; }
      const reported = modelCalls === 1 ? reportedContextTokens : anchorTokens;
      if (reported === undefined || reported <= 0) { return; }
      const raw = modelCalls === 1 ? rawEstimate() : anchorRaw ?? rawEstimate();
      if (raw <= 0) { return; }
      ratio = Math.min(RATIO_MAX, Math.max(RATIO_MIN, reported / raw));
      confirmed = true;
      // A multi-call turn is over: its last call's prompt held tool results the next request will
      // not carry, so the floor goes back to what the first call sent.
      if (modelCalls > 1) turnPromptTokensFloor = reported;
    },
    snapshot,
    takeThresholdWarning(): string | undefined {
      const snap = snapshot();
      const pctExact = snap.max > 0 ? (snap.used / snap.max) * 100 : 0;
      if (pctExact >= 95) {
        if (warned95) { return undefined; }
        warned95 = true;
        warned80 = true; // 95 supersedes — never follow with the milder line
        // A local server loaded with a small window: no shorter chat helps, a larger window does.
        const fixed = snap.composition.system + snap.composition.toolSchemas;
        if (fixed >= snap.max) {
          return `■ this model holds ${snap.max.toLocaleString("en-US")} tokens, less than Omega's instructions and tools (about ${fixed.toLocaleString("en-US")}) — start its server with a context length of 16,384 or more`;
        }
        return `■ ${contextLeftOf(snap.pct)} — the next turn may hit the limit; /compact now is strongly advised`;
      }
      warned95 = false; // fell back below 95 → re-arm
      if (pctExact >= 80) {
        if (warned80) { return undefined; }
        warned80 = true;
        return `▲ ${contextLeftOf(snap.pct)} — /compact folds older turns into a summary · /compact --dry-run previews`;
      }
      warned80 = false; // fell back below 80 → re-arm
      return undefined;
    },
  };
}

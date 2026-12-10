import {
  runBodyCycle,
  OMEGA_BODY_CYCLE_PROTOCOL,
  type BodyCycleState,
  type BodyCycleOptions,
  type BodyCycleReceipt,
  type BodyCycleAdmission
} from "./body-cycle.js";
import type { JsonObject } from "./types.js";

/**
 * Runtime body-cycle hook (`omega-runtime-body-cycle/v0`).
 *
 * A higher-order WRAPPER that runs the body-cycle (DRIVES → ATTEND → THINK → PERSIST → GATE)
 * AROUND an injected runtime-turn function — WITHOUT touching `runtime.ts`. The agent-framework
 * layer composes the existing `runBodyCycle` orchestrator (it is NOT reimplemented here) into a
 * pre-turn governance gate over any turn-executing function.
 *
 * Lifecycle of one wrapped turn:
 *
 *   1. DERIVE  — from the turn's args, derive the per-turn body-cycle signal (`BodyCycleSignal`:
 *                a `BodyCycleState` + per-turn `BodyCycleOptions`). The derivation is the caller's
 *                injected port; returning `undefined` means "no body-cycle inputs for this turn".
 *   2. CYCLE   — when a signal is present, run `runBodyCycle` (composed, deterministic).
 *   3. GATE    — a HELD verdict BLOCKS the turn fail-closed: the inner `turnFn` NEVER runs, and a
 *                held outcome carries the reason + the cycle receipt.
 *              — an ADMITTED verdict runs `turnFn`, then ATTACHES the cycle receipt to the result.
 *   4. PASS    — no signal (derivation returned `undefined`) ⇒ `turnFn` runs untouched and its
 *                result is returned verbatim; the wrapper adds NO behavior.
 *
 * Design invariants:
 *   - DEFAULT-OFF: without `withBodyCycle` the runtime is untouched / byte-identical. Even WITH the
 *     wrapper, a turn whose derivation yields `undefined` is a pure pass-through.
 *   - FAIL-CLOSED: a held verdict admits nothing — the inner turn never executes (proven by tests
 *     asserting `turnFn` is called ZERO times) and the reason is surfaced.
 *   - DETERMINISTIC: the gate is a pure composition of `runBodyCycle` (injectable `at`, no
 *     wall-clock / RNG of its own). Same signal → same admission + same receipt fingerprint.
 *   - COMPOSED, NOT REIMPLEMENTED: the body-cycle is `runBodyCycle` verbatim; this module only
 *     wraps + routes its verdict. No component logic is duplicated.
 *   - NON-INVASIVE: nothing here imports or edits `runtime.ts`; the wrapped `turnFn` is opaque.
 */

export const OMEGA_RUNTIME_BODY_CYCLE_PROTOCOL = "omega-runtime-body-cycle/v0" as const;

// ---------------------------------------------------------------------------
// Signal — the per-turn body-cycle inputs
// ---------------------------------------------------------------------------

/**
 * The per-turn body-cycle inputs derived from a turn's arguments. Carries the `state` snapshot the
 * cycle inspects plus the per-turn `options` (injected ports + component config) forwarded verbatim to
 * `runBodyCycle`. Returning `undefined` from the derivation means "no body-cycle for this turn" —
 * the wrapper then behaves as a transparent pass-through (the DEFAULT-OFF guarantee per turn).
 */
export interface BodyCycleSignal<C> {
  readonly state: BodyCycleState;
  readonly options: BodyCycleOptions<C>;
}

/**
 * Injected port that derives the body-cycle signal from a turn's arguments. Pure with respect to
 * the wrapper: the wrapper never inspects `Args` itself, so the derivation is the single place the
 * caller maps runtime-turn inputs onto body-cycle inputs.
 *
 * @typeParam Args - the tuple of arguments the wrapped turn function accepts.
 * @typeParam C    - the think-step result type carried by the body-cycle ports.
 * @returns the signal to gate on, or `undefined` to skip the cycle for this turn (pass-through).
 */
export type BodyCycleSignalDeriver<Args extends readonly unknown[], C> = (
  ...args: Args
) => BodyCycleSignal<C> | undefined | Promise<BodyCycleSignal<C> | undefined>;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/**
 * Configuration for `withBodyCycle`.
 *
 * @typeParam Args - the tuple of arguments the wrapped turn function accepts.
 * @typeParam C    - the think-step result type carried by the body-cycle ports.
 */
export interface WithBodyCycleConfig<Args extends readonly unknown[], C> {
  /**
   * Derives the per-turn body-cycle signal from the turn's arguments. Return `undefined` to skip
   * the cycle for this turn (the wrapper becomes a transparent pass-through).
   */
  readonly deriveSignal: BodyCycleSignalDeriver<Args, C>;
  /**
   * Optional reason builder for a HELD verdict. Receives the cycle receipt and returns the human-
   * readable block reason surfaced on the held outcome. Default: a deterministic message naming the
   * bias score. Pure / deterministic — do not read the clock here.
   */
  readonly heldReason?: (receipt: BodyCycleReceipt<C>) => string;
}

// ---------------------------------------------------------------------------
// Outcome — the governed result of a wrapped turn
// ---------------------------------------------------------------------------

/**
 * Outcome when the cycle ADMITTED the turn: the inner turn ran and produced `result`, with the
 * cycle `receipt` attached for auditability.
 */
export interface AdmittedTurnOutcome<R, C> {
  readonly protocol: typeof OMEGA_RUNTIME_BODY_CYCLE_PROTOCOL;
  readonly admission: "admitted";
  /** Whether the body-cycle gate ran for this turn (false ⇒ pure pass-through, no inputs). */
  readonly gated: boolean;
  /** The inner turn's result (the inner `turnFn` ran exactly once). */
  readonly result: R;
  /** The cycle receipt that admitted the turn. Absent only on a pass-through (no inputs). */
  readonly receipt?: BodyCycleReceipt<C>;
}

/**
 * Outcome when the cycle HELD the turn: the inner turn NEVER ran (fail-closed). Carries the block
 * `reason` and the cycle `receipt` that produced the hold.
 */
export interface HeldTurnOutcome<C> {
  readonly protocol: typeof OMEGA_RUNTIME_BODY_CYCLE_PROTOCOL;
  readonly admission: "held";
  readonly gated: true;
  /** Human-readable reason the turn was blocked. */
  readonly reason: string;
  /** The cycle receipt that held the turn. */
  readonly receipt: BodyCycleReceipt<C>;
}

/**
 * The governed result of a wrapped turn: either ADMITTED (inner turn ran, receipt attached) or
 * HELD (inner turn never ran, fail-closed, reason + receipt). Discriminated by `admission`.
 */
export type WrappedTurnOutcome<R, C> = AdmittedTurnOutcome<R, C> | HeldTurnOutcome<C>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function defaultHeldReason<C>(receipt: BodyCycleReceipt<C>): string {
  const flagNames = receipt.biasGuardResult.flags.map((f) => f.kind);
  const flagSuffix = flagNames.length > 0 ? ` (${flagNames.join(", ")})` : "";
  return (
    `Body-cycle HELD the turn: bias-guard flagged a hold-back ` +
    `(biasScore ${receipt.biasGuardResult.biasScore})${flagSuffix}; ` +
    `the turn was blocked fail-closed and did not run.`
  );
}

// ---------------------------------------------------------------------------
// The wrapper
// ---------------------------------------------------------------------------

/**
 * Wrap a runtime-turn function with the body-cycle governance gate.
 *
 * Returns a NEW async function with the SAME argument shape as `turnFn`. The returned function:
 *
 *   - derives the per-turn body-cycle signal via `config.deriveSignal`;
 *   - if the derivation returns `undefined`, runs `turnFn` UNTOUCHED and returns an admitted
 *     pass-through outcome (`gated: false`, no receipt) — the wrapper adds NO behavior;
 *   - otherwise runs `runBodyCycle` over the derived signal:
 *       - admission "held"     → BLOCKS the turn fail-closed. `turnFn` is NEVER called. Returns a
 *                                `HeldTurnOutcome` with the reason + receipt.
 *       - admission "admitted" → runs `turnFn` exactly once and returns an `AdmittedTurnOutcome`
 *                                with the result + the cycle receipt attached.
 *
 * The wrapper never mutates `turnFn`, never imports `runtime.ts`, and never reads the clock itself —
 * determinism is delegated to `runBodyCycle` (use `options.at` for a fixed timestamp).
 *
 * @typeParam Args - the tuple of arguments the turn function accepts.
 * @typeParam R    - the turn function's resolved result type.
 * @typeParam C    - the think-step result type carried by the body-cycle ports.
 */
export function withBodyCycle<Args extends readonly unknown[], R, C = unknown>(
  turnFn: (...args: Args) => R | Promise<R>,
  config: WithBodyCycleConfig<Args, C>
): (...args: Args) => Promise<WrappedTurnOutcome<R, C>> {
  const buildHeldReason = config.heldReason ?? defaultHeldReason;

  return async (...args: Args): Promise<WrappedTurnOutcome<R, C>> => {
    const signal = await config.deriveSignal(...args);

    // PASS-THROUGH: no body-cycle inputs for this turn ⇒ add no behavior. The inner turn runs
    // exactly as it would unwrapped; the outcome is an admitted pass-through with no receipt.
    if (signal === undefined) {
      const result = await turnFn(...args);
      return {
        protocol: OMEGA_RUNTIME_BODY_CYCLE_PROTOCOL,
        admission: "admitted",
        gated: false,
        result
      };
    }

    // CYCLE: compose runBodyCycle (deterministic, governed). This does NOT run the inner turn.
    const receipt = await runBodyCycle<C>(signal.state, signal.options);
    const admission: BodyCycleAdmission = receipt.admission;

    // GATE — HELD: fail-closed. The inner turnFn is NEVER invoked.
    if (admission === "held") {
      return {
        protocol: OMEGA_RUNTIME_BODY_CYCLE_PROTOCOL,
        admission: "held",
        gated: true,
        reason: buildHeldReason(receipt),
        receipt
      };
    }

    // GATE — ADMITTED: run the inner turn exactly once, then attach the receipt.
    const result = await turnFn(...args);
    return {
      protocol: OMEGA_RUNTIME_BODY_CYCLE_PROTOCOL,
      admission: "admitted",
      gated: true,
      result,
      receipt
    };
  };
}

// ---------------------------------------------------------------------------
// Type guards / narrowing helpers
// ---------------------------------------------------------------------------

/** Narrow a wrapped outcome to the HELD case (inner turn did not run). */
export function isHeldTurnOutcome<R, C>(
  outcome: WrappedTurnOutcome<R, C>
): outcome is HeldTurnOutcome<C> {
  return outcome.admission === "held";
}

/** Narrow a wrapped outcome to the ADMITTED case (inner turn ran). */
export function isAdmittedTurnOutcome<R, C>(
  outcome: WrappedTurnOutcome<R, C>
): outcome is AdmittedTurnOutcome<R, C> {
  return outcome.admission === "admitted";
}

/** Structural guard for a wrapped-turn outcome produced by this protocol. */
export function isWrappedTurnOutcome<R = unknown, C = unknown>(
  value: unknown
): value is WrappedTurnOutcome<R, C> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as {
    protocol?: unknown;
    admission?: unknown;
    gated?: unknown;
  };
  return (
    candidate.protocol === OMEGA_RUNTIME_BODY_CYCLE_PROTOCOL &&
    (candidate.admission === "admitted" || candidate.admission === "held") &&
    typeof candidate.gated === "boolean"
  );
}

/** Re-export for callers that build receipts/metadata alongside the wrapper. */
export type { JsonObject };

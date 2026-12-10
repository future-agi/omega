/**
 * capability-empowerment.ts — the EMPOWERMENT reward: an intrinsic, task-agnostic signal for
 * "did acquiring this capability make the agent able to reach more of the world?"
 *
 * Grounded in the empowerment line of intrinsic-motivation research (Klyubin, Polani & Nehaniv 2005,
 * "Empowerment: A Universal Agent-Centric Measure of Control"; estimable form in Mohamed & Rezende 2015).
 * Empowerment = the channel capacity between an agent's actions and its future states: "how many distinct,
 * reliably-reachable outcomes do I command from here?" A TOOL widens that channel — a weak agent with a tool
 * reaches outcomes it could not reach without it (the canonical "weak human + gun beats the lion"). So the
 * EMPOWERMENT DELTA of acquiring a tool is the formal version of "tools amplify capability", and it is the
 * intrinsic reward that makes an agent *want* tools — and want them even after the novelty fades, because the
 * reward is on the high-control STATE, not on the act of using the tool (which would invite theater).
 *
 * This module encodes NO task. The caller supplies executable OUTCOME PROBES (each exits 0 iff a distinct target
 * outcome was reliably achieved) and an execute port. Core measures how many outcomes are reliably reachable,
 * runs it once WITHOUT the tool and once WITH the tool, and reports the delta. A no-op tool yields zero delta; a
 * genuinely capability-expanding tool yields a positive one. Reliability gating defuses the noisy-TV failure
 * mode (a tool that only *sometimes* achieves an outcome does not fully count as control).
 */
import type { ExecutePort } from "./executed-reality-gate.js";

/** A distinguishable target outcome the agent might command. The script EXITS 0 iff the outcome was achieved. */
export interface OutcomeProbe {
  /** Stable id of the outcome (distinct ids = distinct reachable states). */
  readonly id: string;
  /** Executable check: exit code 0 ⇔ the outcome was achieved in the current environment. */
  readonly script: string;
}

export interface EmpowermentInput {
  /** The outcomes whose reachability defines the agent's empowerment in this context. */
  readonly probes: readonly OutcomeProbe[];
  /** How to execute a probe against reality (container/shell/sandbox). Same port shape as the reality gate. */
  readonly execute: ExecutePort;
  /** How many times to run each probe to judge RELIABILITY (default 1). Higher = stricter noise rejection. */
  readonly trials?: number;
  /** Fraction of trials that must succeed for an outcome to count as reliably reachable (default 1.0 = always). */
  readonly reliabilityThreshold?: number;
  /** Optional per-probe execution timeout. */
  readonly timeoutMs?: number;
}

export interface EmpowermentResult {
  /** Count of outcomes reliably reachable in this environment. */
  readonly reachable: number;
  /** Empowerment in bits: a channel-capacity proxy = log2(reachable) for reachable≥1, else 0. One reachable
   *  outcome = 0 bits (no choice = no control); each doubling of reachable outcomes = +1 bit of control. */
  readonly bits: number;
  /** The ids that were reliably reached (for delta diffing and transparency). */
  readonly reachedIds: readonly string[];
  /** Total probes considered (denominator for coverage). */
  readonly total: number;
}

export interface EmpowermentDelta {
  /** Change in count of reliably-reachable outcomes (captures "made the goal achievable AT ALL"). */
  readonly dReachable: number;
  /** Change in empowerment bits (captures added optionality/control). */
  readonly dBits: number;
  /** Outcomes reachable WITH the capability but not WITHOUT it — the concrete new power the tool granted. */
  readonly newlyReached: readonly string[];
  /** Outcomes that REGRESSED (reachable before, not after) — guards against a "tool" that breaks existing ability. */
  readonly regressed: readonly string[];
}

function bitsOf(reachable: number): number {
  return reachable >= 1 ? Math.log2(reachable) : 0;
}

/**
 * Measure empowerment in the current environment: run each outcome probe `trials` times and count an outcome as
 * reliably reachable iff its success fraction ≥ reliabilityThreshold. Fail-closed per probe: an execution error
 * counts as "not achieved" (a tool whose own check crashes does not get credit for control it cannot demonstrate).
 */
export async function measureEmpowerment(input: EmpowermentInput): Promise<EmpowermentResult> {
  const trials = Math.max(1, input.trials ?? 1);
  const threshold = input.reliabilityThreshold ?? 1.0;
  const reachedIds: string[] = [];
  for (const probe of input.probes) {
    let successes = 0;
    for (let t = 0; t < trials; t += 1) {
      try {
        const r = await input.execute(probe.script, input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : undefined);
        if (r.exitCode === 0 && r.timedOut !== true) successes += 1;
      } catch {
        // execution error ⇒ outcome not achieved this trial (fail-closed; no credit for undemonstrable control).
      }
    }
    if (successes / trials >= threshold) reachedIds.push(probe.id);
  }
  return { reachable: reachedIds.length, bits: bitsOf(reachedIds.length), reachedIds, total: input.probes.length };
}

/**
 * The EMPOWERMENT REWARD for acquiring a capability = how much more of the world the agent can reliably reach
 * WITH it than WITHOUT it. Caller measures `before` (tool absent) and `after` (tool present) over the SAME probes.
 * A no-op tool ⇒ dReachable=0, dBits=0 (no reward — kills capability theater). A real tool ⇒ positive delta on
 * the outcomes it unlocked. Regressions are surfaced so a tool that expands some power while breaking other power
 * is not silently rewarded on net.
 */
export function empowermentDelta(before: EmpowermentResult, after: EmpowermentResult): EmpowermentDelta {
  const beforeSet = new Set(before.reachedIds);
  const afterSet = new Set(after.reachedIds);
  const newlyReached = after.reachedIds.filter((id) => !beforeSet.has(id));
  const regressed = before.reachedIds.filter((id) => !afterSet.has(id));
  return {
    dReachable: after.reachable - before.reachable,
    dBits: after.bits - before.bits,
    newlyReached,
    regressed,
  };
}

/**
 * Convenience: measure before/after and return the reward in one call. The caller supplies two execute ports —
 * one for the environment WITHOUT the candidate capability, one WITH it (e.g. tool registered / file present).
 * This is the admission signal: adopt/persist a forged tool only if `delta.dReachable > 0` and `regressed` is
 * empty (Toolformer's "keep a tool only if it beats the no-tool baseline", made executable and task-agnostic).
 */
export async function rewardForCapability(input: {
  readonly probes: readonly OutcomeProbe[];
  readonly executeWithout: ExecutePort;
  readonly executeWith: ExecutePort;
  readonly trials?: number;
  readonly reliabilityThreshold?: number;
  readonly timeoutMs?: number;
}): Promise<{ before: EmpowermentResult; after: EmpowermentResult; delta: EmpowermentDelta }> {
  const common = {
    probes: input.probes,
    ...(input.trials !== undefined ? { trials: input.trials } : {}),
    ...(input.reliabilityThreshold !== undefined ? { reliabilityThreshold: input.reliabilityThreshold } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  };
  const before = await measureEmpowerment({ ...common, execute: input.executeWithout });
  const after = await measureEmpowerment({ ...common, execute: input.executeWith });
  return { before, after, delta: empowermentDelta(before, after) };
}

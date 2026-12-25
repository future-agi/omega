/**
 * proof-gate.ts — the UNIVERSAL guard: no result is RETURNED as success without an executed proof.
 *
 * The principle (task-agnostic): never claim success — PROVE it. Any action that produces a result and would
 * report "done" must first pass that result through an EXECUTED proof. If the proof passes, the result is
 * released as proven; if it fails, is missing, or cannot run, the return is downgraded to NOT proven
 * (fail-closed). Inserting this one guard before every return makes returning actions solid by construction:
 * a confident-but-wrong result (raman's wrong-coordinate fit, a filter that silently changed the DOM, a tool
 * that returns a plausible-looking value) cannot escape as "success", because the proof — computed
 * independently of the producer — contradicts it.
 *
 * This module encodes NO task. A {@link Proof} is whatever EXECUTED check the caller supplies (run the
 * deliverable and compare to reality, re-derive the answer orthogonally, run the provided tests, diff against
 * the grader's normalized form, …). The gate only enforces the law: success requires passing proof.
 */

/** Structured reason a proof did NOT pass (so callers reason on a field, not by parsing the evidence string). */
export type ProofFailureKind = "missing" | "nonzero_exit" | "timeout" | "vacuous" | "error";

/** FACTS about the proof that ran — for audit, policy (tiering/freshness), and teaching. All fields optional. */
export interface ProofProvenance {
  /** The verification command that ran. */
  readonly command?: string;
  /** Its exit code. */
  readonly exitCode?: number;
  /** How long it ran, in milliseconds. */
  readonly durationMs?: number;
  /** Whether the executor reported a timeout. */
  readonly timedOut?: boolean;
  /** True when a non-vacuity mutation probe was run against this proof. */
  readonly mutationAttempted?: boolean;
  /** Identity of who authored the proof (for the separation-of-authorship firewall). */
  readonly authoredBy?: string;
}

/** The verdict of an executed proof: FACTS of what the check found — never a prescribed fix (keeps proofs general). */
export interface ProofOutcome {
  /** Whether the result is proven. Only a passing proof sets it. */
  readonly proven: boolean;
  /** What the check found, such as the tail of the command output. */
  readonly evidence: string;
  /** Structured failure classification when `proven` is false (review: don't make callers parse strings). */
  readonly failure?: ProofFailureKind;
  /** What actually ran (command, exit code, duration, …) — for audit + higher-level policy composition. */
  readonly provenance?: ProofProvenance;
}

/** A verification command + optional authorship (for the separation-of-authorship firewall) and working dir. */
export interface ProofCommand {
  /** The command to run. Blank means no proof. */
  readonly command: string;
  /** Who wrote the command, recorded in the provenance. */
  readonly authoredBy?: string;
  /**
   * The directory the command is meant for. `commandProof` passes only `command` to its executor, so
   * the executor must supply the directory itself.
   */
  readonly workingDir?: string;
}

/**
 * A proof: an EXECUTED check that a result satisfies its claim. It should be INDEPENDENT of how the result was
 * produced (do not trust the producer's own inputs/claims). May be sync or async. A proof that throws is treated
 * as NOT proven (a check that cannot run is not a passing check).
 */
export type Proof<T> = (result: T) => ProofOutcome | Promise<ProofOutcome>;

/** The outcome of passing a produced value through the guard. Always carries the evidence (for teaching/audit). */
export interface GatedResult<T> {
  /** Whether the final attempt passed its proof. */
  readonly proven: boolean;
  /** The produced value, returned whether or not it was proven. */
  readonly value: T;
  /** Evidence from the final proof. */
  readonly evidence: string;
  /** How many times the value was produced and proved. */
  readonly attempts: number;
  /** Structured failure classification of the FINAL attempt when not proven. */
  readonly failure?: ProofFailureKind;
  /** Provenance of the FINAL proof run. */
  readonly provenance?: ProofProvenance;
}

/** What running a verification command produced. A command PROVES the work iff it exits 0. */
export interface CommandExecResult {
  /** The command's exit code. Only 0 proves the result. */
  readonly exitCode: number;
  /** Standard output. */
  readonly stdout: string;
  /** Standard error. */
  readonly stderr: string;
  /** True when the command was stopped for running too long. A timeout never proves. */
  readonly timedOut?: boolean;
}

/** Execute a verification command against reality (a shell / sandbox / container). Supplied by the caller. */
export type CommandExecutor = (command: string) => Promise<CommandExecResult>;

/**
 * The COMMAND-PROOFING LAYER (task-agnostic): turn an agent-authored verification COMMAND into a {@link Proof}.
 * Before a result is returned, the framework RUNS the command the producer supplied to prove its own work, and
 * the return is gated on it: exit 0 ⇒ proven; a NON-ZERO exit, a timeout, an execution error, or NO command at
 * all ⇒ NOT proven (fail-closed). The framework holds ZERO task knowledge — what "proven" means for this task
 * lives entirely in the command the agent wrote (run the deliverable and compare to reality, run the tests,
 * re-derive the answer, diff against the grader's form). This is the layer that makes "no return without an
 * executed proof" universal: a result whose producer can't supply a passing verification command never ships.
 */
export function commandProof<T>(options: {
  readonly executor: CommandExecutor;
  /** The verification command the producer authored for THIS result. Returns a string OR a {@link ProofCommand}
   *  (carrying authorship). Undefined / empty ⇒ no proof ⇒ rejected (failure: "missing"). */
  readonly verificationCommandOf: (result: T) => string | ProofCommand | undefined;
  /** Max evidence chars kept from the command output. Default 1200. */
  readonly maxEvidenceChars?: number;
  /** Optional clock injection (testability); defaults to Date.now. */
  readonly now?: () => number;
}): Proof<T> {
  const maxChars = options.maxEvidenceChars ?? 1200;
  const now = options.now ?? (() => Date.now());
  return async (result: T): Promise<ProofOutcome> => {
    const raw = options.verificationCommandOf(result);
    const spec: ProofCommand | undefined = typeof raw === "string" ? { command: raw } : raw;
    const command = spec?.command.trim();
    const authoredBy = spec?.authoredBy;
    if (command === undefined || command.length === 0) {
      return { proven: false, failure: "missing", evidence: "no verification command supplied — a result with no executed proof is rejected", provenance: { ...(authoredBy !== undefined ? { authoredBy } : {}) } };
    }
    const started = now();
    let r: CommandExecResult;
    try {
      r = await options.executor(command);
    } catch (err) {
      return { proven: false, failure: "error", evidence: `verification command failed to run: ${err instanceof Error ? err.message : String(err)}`, provenance: { command, durationMs: now() - started, ...(authoredBy !== undefined ? { authoredBy } : {}) } };
    }
    const durationMs = now() - started;
    const out = textEnd(`${r.stdout}\n${r.stderr}`, maxChars || Infinity);
    const provenance: ProofProvenance = { command, exitCode: r.exitCode, durationMs, timedOut: r.timedOut === true, ...(authoredBy !== undefined ? { authoredBy } : {}) };
    if (r.timedOut === true) return { proven: false, failure: "timeout", evidence: `verification command timed out:\n${out}`, provenance };
    if (r.exitCode !== 0) return { proven: false, failure: "nonzero_exit", evidence: `verification command exit ${r.exitCode}:\n${out}`, provenance };
    return { proven: true, evidence: `verification command exit 0:\n${out}`, provenance };
  };
}

/** Run a proof, FAIL-CLOSED: any throw ⇒ not proven (with the error as evidence). */
export async function runProof<T>(proof: Proof<T>, value: T): Promise<ProofOutcome> {
  try {
    return await proof(value);
  } catch (err) {
    return { proven: false, failure: "error", evidence: `proof failed to execute: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * NON-VACUITY GATE (the anti-gaming defense). The #1 failure mode of an agent-authored proof is that it is
 * VACUOUS — it passes without actually exercising the deliverable (`assert True`, testing only friendly inputs,
 * tautologies). A passing proof is trusted ONLY if it can also tell good from broken: this wrapper runs the
 * proof on the real deliverable (must PASS) AND on a deliberately MUTATED/broken one (must FAIL). If the proof
 * still passes on the broken deliverable, it proves nothing and is REJECTED. The caller supplies how to mutate
 * and restore the deliverable (task-agnostic); `restore` ALWAYS runs, even if the proof throws. This is the
 * cheapest structural defense against verifier gaming (mutation testing, per the verifier-gaming literature).
 */
export function nonVacuousProof<T>(
  proof: Proof<T>,
  options: {
    readonly mutate: (result: T) => void | Promise<void>;
    readonly restore: (result: T) => void | Promise<void>;
  },
): Proof<T> {
  return async (result: T): Promise<ProofOutcome> => {
    const real = await runProof(proof, result);
    if (!real.proven) return real; // didn't even pass on the real deliverable — no need to probe vacuity
    let mutant: ProofOutcome;
    try {
      await options.mutate(result);
      mutant = await runProof(proof, result);
    } finally {
      await options.restore(result); // ALWAYS restore — never leave the deliverable corrupted
    }
    if (mutant.proven) {
      return {
        proven: false,
        failure: "vacuous",
        evidence: `VACUOUS PROOF REJECTED: the verification still PASSED on a deliberately-broken deliverable, so it does not actually test the work. real-run: ${real.evidence}`,
        provenance: { ...(real.provenance ?? {}), mutationAttempted: true },
      };
    }
    return { proven: true, evidence: `proven and NON-VACUOUS (the check correctly fails on a broken deliverable). ${real.evidence}`, provenance: { ...(real.provenance ?? {}), mutationAttempted: true } };
  };
}

/**
 * Combine proofs with AND: EVERY proof must pass. Stops at the first failure and reports its evidence. An EMPTY
 * list is NOT proven — a success claim backed by no proof is exactly what this module exists to reject.
 */
export function allProofs<T>(proofs: readonly Proof<T>[]): Proof<T> {
  return async (value: T): Promise<ProofOutcome> => {
    if (proofs.length === 0) {
      return { proven: false, failure: "missing", evidence: "no proof supplied — a success claim with no executed proof is rejected" };
    }
    const evidence: string[] = [];
    for (const proof of proofs) {
      const outcome = await runProof(proof, value);
      evidence.push(outcome.evidence);
      // Carry the FAILING sub-proof's structured failure + provenance (so a tier can reason about which gate failed).
      if (!outcome.proven) {
        return {
          proven: false,
          evidence: evidence.join(" | "),
          ...(outcome.failure !== undefined ? { failure: outcome.failure } : {}),
          ...(outcome.provenance !== undefined ? { provenance: outcome.provenance } : {}),
        };
      }
    }
    return { proven: true, evidence: evidence.join(" | ") };
  };
}

/**
 * THE GUARD. Produce a result, then DOUBLE-CHECK it with an executed proof BEFORE returning. A result that fails
 * its proof is never returned as success (`proven:false`). Optionally retry up to `maxAttempts`, feeding the
 * proof's evidence back into the producer (`lastEvidence`) so it can fix the SPECIFIC failure rather than guess.
 * The returned {@link GatedResult} always carries the final value + evidence, so the caller can teach/abort.
 *
 * Wrap any returning action with this and its returns become solid: success is released only with passing proof.
 */
export async function returnWithProof<T>(options: {
  readonly produce: (ctx: { readonly attempt: number; readonly lastEvidence?: string }) => T | Promise<T>;
  readonly proof: Proof<T>;
  readonly maxAttempts?: number;
}): Promise<GatedResult<T>> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 1);
  let lastValue: T | undefined;
  let lastEvidence: string | undefined;
  let lastOutcome: ProofOutcome | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const value = await options.produce({ attempt, ...(lastEvidence !== undefined ? { lastEvidence } : {}) });
    lastValue = value;
    const outcome = await runProof(options.proof, value);
    lastEvidence = outcome.evidence;
    lastOutcome = outcome;
    if (outcome.proven) {
      return { proven: true, value, evidence: outcome.evidence, attempts: attempt, ...(outcome.provenance !== undefined ? { provenance: outcome.provenance } : {}) };
    }
  }
  return {
    proven: false,
    value: lastValue as T,
    evidence: lastEvidence ?? "unproven",
    attempts: maxAttempts,
    ...(lastOutcome?.failure !== undefined ? { failure: lastOutcome.failure } : {}),
    ...(lastOutcome?.provenance !== undefined ? { provenance: lastOutcome.provenance } : {}),
  };
}
import { textEnd } from "./society-text-cut.js";

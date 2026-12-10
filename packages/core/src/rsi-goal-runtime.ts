/**
 * rsi-goal-runtime.ts — give the RSI a GOAL; it works it on a verified tree, then the tree's answer is graded
 * by the PRODUCER-INDEPENDENT held-out gate. This is the Phase-1 ↔ Phase-2 join: decomposition + per-node and
 * combined-parent verification (verified-task-tree) under ENTROPY-DRIVEN depth (entropy-depth), with the FINAL
 * deliverable accepted only by the held-out grader (held-out-answer-verifier) — never the producer's own check.
 *
 * Model-agnostic and society-agnostic: the solve / certify / decompose ports are injected, so the same runtime
 * serves a single agent (concurrency 1) or a whole society (subSocietyNodeSolver). The "test" is of the
 * FRAMEWORK — stub the ports and it runs deterministically, no model required.
 */

import {
  runVerifiedTaskTree,
  type NodeSolver,
  type NodeCertifier,
  type NodeDecomposer,
  type ChildComposer,
  type TaskNode,
  type TreeEvent,
} from "./verified-task-tree.js";
import type { VerifiedTreeMemory } from "./verified-tree-memory.js";
import { entropyShouldDecompose, type EntropyDepthPolicyOptions } from "./entropy-depth.js";
import { heldOutGate, type HeldOutSource, type HeldOutScorer } from "./held-out-answer-verifier.js";
import type { OrganHook, OrganHookEvent, TaskTreeFanOutOptions } from "./task-tree-lifecycle.js";

/** How to grade the tree's FINAL deliverable against a held-out reference (producer-independent). */
export interface HeldOutGrading {
  readonly source: HeldOutSource;
  readonly scorer: HeldOutScorer;
  /** Extract the final answer string from the verified root (e.g. the composed root output). */
  readonly answerOf: (root: TaskNode) => string;
}

export interface RunRsiGoalOptions {
  readonly goal: string;
  readonly solve: NodeSolver;
  readonly certify: NodeCertifier;
  readonly decompose: NodeDecomposer;
  /** Entropy estimate per node (0..1) driving the depth policy. Default: a heuristic from status + attempts. */
  readonly entropyOf?: (node: TaskNode) => number;
  readonly depthPolicyOptions?: EntropyDepthPolicyOptions;
  /** Grade the FINAL deliverable with the held-out gate (the real bar). Omit to run the tree without grading. */
  readonly heldOut?: HeldOutGrading;
  readonly compose?: ChildComposer;
  readonly memory?: VerifiedTreeMemory;
  readonly concurrency?: number;
  readonly onEvent?: (event: TreeEvent) => void;
  readonly runId?: string;
  readonly treeId?: string;
  readonly hooks?: readonly OrganHook[];
  readonly onLifecycleEvent?: (event: OrganHookEvent) => void;
  readonly fanOut?: TaskTreeFanOutOptions;
  readonly now?: () => number;
}

export interface RunRsiGoalResult {
  /** The tree's internal verification (per-node + combined-parent composition certificates). */
  readonly verified: boolean;
  readonly root: TaskNode;
  readonly nodes: TaskNode[];
  readonly runId?: string;
  readonly treeId?: string;
  /** Whether the FINAL deliverable passed the HELD-OUT grader (the producer-independent bar). Undefined if not graded. */
  readonly heldOutProven?: boolean;
  readonly heldOutEvidence?: string;
  readonly reason?: string;
  readonly lifecycleEvents?: readonly OrganHookEvent[];
}

/** Default entropy heuristic: verified → 0 (certain), else rises with failed attempts (more contested → split). */
export function defaultEntropyOf(node: TaskNode): number {
  if (node.status === "verified" || node.status === "pruned") return 0;
  return Math.min(1, 0.55 + 0.2 * Math.max(0, node.attempts - 1));
}

/**
 * Run a single goal through the verified-decomposition tree with entropy-driven depth, then (optionally) grade
 * the final deliverable with the held-out gate. The internal `verified` is the tree's own certificate chain;
 * `heldOutProven` is the producer-independent verdict — the one that counts for RSI acceptance.
 */
export async function runRsiGoal(options: RunRsiGoalOptions): Promise<RunRsiGoalResult> {
  const entropyOf = options.entropyOf ?? defaultEntropyOf;
  const tree = await runVerifiedTaskTree(options.goal, {
    solve: options.solve,
    certify: options.certify,
    decompose: options.decompose,
    depthPolicy: (node) =>
      entropyShouldDecompose({ depth: node.depth, entropy: entropyOf(node) }, options.depthPolicyOptions ?? {}),
    ...(options.compose !== undefined ? { compose: options.compose } : {}),
    ...(options.memory !== undefined ? { memory: options.memory } : {}),
    ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
    ...(options.onEvent !== undefined ? { onEvent: options.onEvent } : {}),
    ...(options.runId !== undefined ? { runId: options.runId } : {}),
    ...(options.treeId !== undefined ? { treeId: options.treeId } : {}),
    ...(options.hooks !== undefined ? { hooks: options.hooks } : {}),
    ...(options.onLifecycleEvent !== undefined ? { onLifecycleEvent: options.onLifecycleEvent } : {}),
    ...(options.fanOut !== undefined ? { fanOut: options.fanOut } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  let heldOutProven: boolean | undefined;
  let heldOutEvidence: string | undefined;
  if (options.heldOut !== undefined && tree.verified) {
    const gate = heldOutGate<string>({
      outputOf: (s) => s,
      source: options.heldOut.source,
      scorer: options.heldOut.scorer,
    });
    const graded = await gate(options.heldOut.answerOf(tree.root));
    heldOutProven = graded.proven;
    heldOutEvidence = graded.evidence;
  }

  return {
    verified: tree.verified,
    root: tree.root,
    nodes: tree.nodes,
    ...(tree.runId !== undefined ? { runId: tree.runId } : {}),
    ...(tree.treeId !== undefined ? { treeId: tree.treeId } : {}),
    ...(heldOutProven !== undefined ? { heldOutProven } : {}),
    ...(heldOutEvidence !== undefined ? { heldOutEvidence } : {}),
    ...(tree.reason !== undefined ? { reason: tree.reason } : {}),
    ...(tree.lifecycleEvents !== undefined ? { lifecycleEvents: tree.lifecycleEvents } : {}),
  };
}

/** A goal in a multi-goal portfolio (Phase-2 `--goals`). */
export interface PortfolioGoal extends Omit<RunRsiGoalOptions, "goal"> {
  readonly id: string;
  readonly goal: string;
}

export interface PortfolioResult {
  readonly id: string;
  readonly result: RunRsiGoalResult;
}

/**
 * Run a PORTFOLIO of goals (multi-goal RSI). Goals are independent, so they run concurrently up to `limit`
 * (default 2). Each goal gets its own verified tree + held-out grade. (Marginal-progress reallocation across
 * goals is the `multi-goal-rsi` allocator — wired separately; this is the per-goal execution substrate.)
 */
export async function runRsiPortfolio(goals: readonly PortfolioGoal[], limit = 2): Promise<PortfolioResult[]> {
  const results = new Array<PortfolioResult>(goals.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, goals.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= goals.length) return;
      const g = goals[i]!;
      results[i] = { id: g.id, result: await runRsiGoal(g) };
    }
  });
  await Promise.all(workers);
  return results;
}

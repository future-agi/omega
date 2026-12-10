// Verified society mode — one concern: run one task through core's proof-gated recursive
// decomposition (verified-task-tree.ts) instead of the flat roster (society.ts).
//
// FAIL-CLOSED BY DESIGN (audited, not a bug to work around): a node only advances when an EXECUTED
// certificate passes. Without a real, checkable certificate, `certify` returns "insufficient", which
// verified-task-tree.ts NEVER treats as a pass — it forces decomposition, or ABANDONS at the depth
// limit. This mode is only meaningful for tasks that carry a real `metadata.verifyCommand` (a shell
// command whose exit code is the ground truth); an open-ended goal with no such command will
// correctly abandon rather than fabricate success — this is the mechanism doing its job, not a
// missing feature. Opt-in via `profile.society = { mode: "verified" }`; the flat mode (society.ts)
// remains the default and is unaffected.
//
// WHOLE-TASK CERTIFICATE SEMANTICS (a real, accepted limitation): the ONE verifyCommand certifies
// EVERY node — leaves and compositions alike. A "pass" therefore means "the TASK's check passes as
// of this node", not "this sub-goal specifically was achieved": once the overall check passes, later
// leaves verify without doing anything, and a leaf whose sub-goal is genuinely done can still fail
// while the whole is incomplete (burning its retries before decomposing). This is the honest meaning
// of a single end-state check; per-node certificates would need per-node checks the task envelope
// does not carry today. Nodes run SERIALLY (concurrency 1) because they share one mutable workdir —
// exactly the case core's verified-task-tree option docs say must not fan out.

import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createSandbox,
  generateViaStream,
  runVerifiedTaskTree,
  type ModelProvider,
  type OmegaSpendBudgetLedger,
  type NodeCertifier,
  type NodeDecomposer,
  type NodeSolver,
  type Sandbox
} from "@omega/core";
import type { AgentRunner, AgentTaskInput, AgentTaskResult, AgentUsage } from "./contract.js";
import { plannerTurns, taskHistory } from "./task-history.js";

export interface RunVerifiedSocietyTaskOptions {
  /** The composed single-agent runner each tree node's solve step executes through. */
  readonly runner: AgentRunner;
  /** Provider for the decomposition step's own model call. */
  readonly provider: ModelProvider;
  readonly spendLedger?: OmegaSpendBudgetLedger;
  /** Depth bound for the proof-gated tree. Default 2 — kept shallow; each level re-verifies by execution. */
  readonly maxDepth?: number;
  /** Root for an ephemeral shared workdir when the task carries none. Default os tmpdir. */
  readonly workdirRoot?: string;
}

const DECOMPOSER_INSTRUCTIONS =
  "Split the given goal into 2-3 independent, concrete sub-goals that together achieve it. " +
  "Reply with ONLY one sub-goal per line, each line starting with '- '. No other text, no numbering, no explanation.";

/**
 * Run one task through the proof-gated verified tree. Same `AgentTaskResult` contract as the flat
 * society/single-agent paths. `task.metadata.verifyCommand`, when present, is the real fail-closed
 * certificate (a shell command run in the task's shared workdir; pass iff exit code 0). Absent ⇒
 * every node is "insufficient" — the tree decomposes/abandons rather than fabricating a pass.
 */
export async function runVerifiedSocietyTask(
  task: AgentTaskInput,
  options: RunVerifiedSocietyTaskOptions
): Promise<AgentTaskResult> {
  const startedAtMs = Date.now();
  const workdir = task.workdir ?? mkdtempSync(join(options.workdirRoot ?? tmpdir(), "omega-verified-"));
  mkdirSync(workdir, { recursive: true });
  const verifySandbox: Sandbox = createSandbox({ mode: "local", root: workdir, inheritEnv: true }); // benchmark runs keep the host environment
  const verifyCommand = typeof task.metadata?.["verifyCommand"] === "string" ? (task.metadata["verifyCommand"] as string) : undefined;

  // Seed the SHARED workdir once, up front — node tasks deliberately carry no seedFiles of their
  // own (they all share this workspace), so without this a seeded bench task would run unseeded.
  for (const file of task.seedFiles ?? []) {
    await verifySandbox.writeFile(file.path, file.contents);
  }

  const nodeResults: AgentTaskResult[] = [];
  // The task's earlier turns (a multi-turn caller's history): every node run starts from them, as a single run does
  // (core's RunInput.history), and the decomposer reads them before the goal it splits.
  const history = taskHistory(task), earlierTurns = plannerTurns(history);

  const solve: NodeSolver = async (node, ctx) => {
    const nodeTask: AgentTaskInput = {
      taskId: `${task.taskId}/${node.id}`,
      goal: ctx.feedback !== undefined ? `${node.goal}\n\nA prior attempt at this exact goal failed verification: ${ctx.feedback}` : node.goal,
      workdir,
      ...(task.allowedTools !== undefined ? { allowedTools: task.allowedTools } : {}),
      ...(task.maxTurns !== undefined ? { maxTurns: task.maxTurns } : {}),
      ...(history !== undefined ? { history: [...history] } : {}),
      sessionId: `${task.sessionId ?? task.taskId}:${node.id}`,
      ...(task.signal !== undefined ? { signal: task.signal } : {}),
      metadata: { ...(task.metadata ?? {}), verifiedTreeNodeId: node.id }
    };
    const result = await options.runner(nodeTask);
    nodeResults.push(result);
    return { output: result.output, claim: result.output };
  };

  const certify: NodeCertifier = async () => {
    if (verifyCommand === undefined) {
      return {
        verdict: "insufficient",
        evidence: "no metadata.verifyCommand supplied for this task — cannot certify by execution (fail-closed)",
        certificateKind: "none"
      };
    }
    const result = await verifySandbox.run({
      command: "sh",
      args: ["-c", verifyCommand],
      timeoutMs: 30_000,
      ...(task.signal !== undefined ? { signal: task.signal } : {})
    });
    return result.exitCode === 0
      ? { verdict: "pass", evidence: `exit 0: ${result.stdout.slice(0, 500)}`, certificateKind: "execute" }
      : { verdict: "fail", evidence: `exit ${result.exitCode}: ${(result.stderr || result.stdout).slice(0, 500)}`, certificateKind: "execute" };
  };

  const decompose: NodeDecomposer = async (node) => {
    const response = await generateViaStream(options.provider, {
      agent: { id: "harness-verified-decomposer", name: "Verified Decomposer", instructions: DECOMPOSER_INSTRUCTIONS, model: options.provider.id },
      messages: [...earlierTurns, { role: "user", content: `Goal: ${node.goal}` }],
      tools: [],
      modalities: ["text"],
      ...(task.signal !== undefined ? { signal: task.signal } : {})
    });
    // ContentPart[] responses must be flattened via their text parts — JSON.stringify would keep
    // "\n" escaped, so split("\n") would never split and every decomposition would come back empty.
    const text =
      typeof response.content === "string"
        ? response.content
        : response.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    // Cap fan-out at 4: the model was asked for 2-3, and each extra subgoal is a FULL agent run —
    // an over-enthusiastic reply must not multiply the task's cost unboundedly.
    const subgoals = text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("- "))
      .map((line) => ({ goal: line.slice(2).trim() }))
      .filter((s) => s.goal.length > 0)
      .slice(0, 4);
    return { subgoals };
  };

  let thrown: unknown;
  const endedAtMs = () => Date.now();
  try {
    const treeResult = await runVerifiedTaskTree(task.goal, {
      solve,
      certify,
      decompose,
      maxDepth: options.maxDepth ?? 2,
      // Siblings share ONE mutable workdir — core's own option docs require serialization here
      // (concurrent siblings would race each other's files and the whole-task verifyCommand).
      concurrency: 1
    });

    const usageTotals = options.spendLedger !== undefined
      ? { ...options.spendLedger.snapshot(), known: true }
      : nodeResults.reduce(
      (acc, r) => ({
        inputTokens: acc.inputTokens + (r.usage?.inputTokens ?? 0),
        outputTokens: acc.outputTokens + (r.usage?.outputTokens ?? 0),
        totalTokens: acc.totalTokens + (r.usage?.totalTokens ?? 0),
        known: acc.known || r.usage !== undefined
      }),
      { inputTokens: 0, outputTokens: 0, totalTokens: 0, known: false }
    );
    const rootOutputText =
      typeof treeResult.root.output === "string" ? treeResult.root.output : JSON.stringify(treeResult.root.output ?? "");

    return {
      taskId: task.taskId,
      status: treeResult.verified ? "completed" : task.signal?.aborted === true ? "canceled" : "failed",
      output: treeResult.verified ? rootOutputText : "",
      turns: nodeResults.reduce((s, r) => s + r.turns, 0),
      toolCalls: nodeResults.reduce((s, r) => s + r.toolCalls, 0),
      toolsUsed: [...new Set(nodeResults.flatMap((r) => r.toolsUsed))],
      toolFailures: nodeResults.reduce((s, r) => s + r.toolFailures, 0),
      ...(usageTotals.known
        ? {
            usage: {
              inputTokens: usageTotals.inputTokens,
              outputTokens: usageTotals.outputTokens,
              totalTokens: usageTotals.totalTokens,
              ...("usd" in usageTotals ? { costUsd: usageTotals.usd } : {})
            } as AgentUsage
          }
        : {}),
      // Every node lists the SAME shared workdir — dedupe by path so a 4-node tree does not report
      // each deliverable 4 times (the other arms' artifact lists are per-file, keep parity).
      artifacts: [...new Map(nodeResults.flatMap((r) => r.artifacts).map((a) => [a.path, a])).values()],
      startedAtMs,
      endedAtMs: endedAtMs(),
      ...(treeResult.verified ? {} : { error: treeResult.reason ?? "verification tree did not verify the root goal" }),
      transcriptRef: { tree: treeResult, nodes: nodeResults.map((r) => r.transcriptRef) }
    };
  } catch (error) {
    thrown = error;
    return {
      taskId: task.taskId,
      status: task.signal?.aborted === true ? "canceled" : "failed",
      output: "",
      turns: nodeResults.reduce((s, r) => s + r.turns, 0),
      toolCalls: nodeResults.reduce((s, r) => s + r.toolCalls, 0),
      toolsUsed: [...new Set(nodeResults.flatMap((r) => r.toolsUsed))],
      toolFailures: nodeResults.reduce((s, r) => s + r.toolFailures, 0),
      ...(options.spendLedger !== undefined
        ? {
            usage: {
              inputTokens: options.spendLedger.snapshot().inputTokens,
              outputTokens: options.spendLedger.snapshot().outputTokens,
              totalTokens: options.spendLedger.snapshot().totalTokens,
              costUsd: options.spendLedger.snapshot().usd
            }
          }
        : {}),
      artifacts: nodeResults.flatMap((r) => r.artifacts),
      startedAtMs,
      endedAtMs: endedAtMs(),
      error: thrown instanceof Error ? thrown.message : String(thrown)
    };
  }
}

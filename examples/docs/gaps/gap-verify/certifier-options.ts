// Verification options, the gate certifier and the model decomposer: what examplesOf,
// checkRuntimeHint, timeoutMs and certificateKindOf change for a node's check, and what
// maxSubgoals and instructions change in the split request.
import {
  createProviderFromModel,
  executedRealityCertifier,
  llmNodeDecomposer,
  type ExecutePort,
  type TaskNode
} from "@omega/core";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const provider = createProviderFromModel(model);
  const timeouts: (number | undefined)[] = [];
  const execute: ExecutePort = async (_script, opts) => {
    timeouts.push(opts?.timeoutMs);
    return { exitCode: 0, stdout: "REALITY_VERDICT: PASS\n", stderr: "" };
  };
  const certify = executedRealityCertifier({
    model: provider,
    execute,
    instructionOf: (node) => node.goal,
    deliverableContextOf: () => "slug.mjs exports slugify(text)",
    examplesOf: () => [{ description: "spaces", input: "Hi There", expected: "hi-there" }], // (1)
    checkRuntimeHint: "node 22 in a POSIX shell", // (2)
    timeoutMs: 5_000, // (3)
    certificateKindOf: (gate) => (gate.verdict === "pass" ? "execute" : "anchor") // (4)
  });
  const node: TaskNode = { id: "n1", goal: "slugify lowercases and joins words with -", depth: 0,
    status: "solving", attempts: 1, childIds: [] };
  const certificate = await certify(node);

  const split = await llmNodeDecomposer({
    model: provider,
    maxSubgoals: 2, // (5)
    instructions: "Split into steps a unit test can check." // (6)
  })(node);
  const lines = [
    `certificate: ${certificate.verdict}, kind ${certificate.certificateKind}, ` +
      `timeout ${timeouts[0]}`,
    `split: ${split.subgoals.map((s) => s.goal).join(" | ")}`
  ];
  for (const line of lines) console.log(line);
  return { lines, certificate };
}

if (process.argv[1] === import.meta.filename) await main();

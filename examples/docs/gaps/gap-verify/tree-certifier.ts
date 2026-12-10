// Components "Verification": one certifier for tree nodes. The primary check writes and runs a
// test; when it cannot decide, it is asked again; then structured checks decide. A root nothing
// can decide stays unverified, while a sub-step with no discriminating check passes through to
// the check its parent gets.
import { createTreeCertifier, type ExecutedCertifyResult } from "@omega/core";

export async function main() {
  const authored: Record<string, ExecutedCertifyResult[]> = { // (1)
    "flaky oracle": [{ verdict: "insufficient", evidence: "no python3" }, { verdict: "pass" }],
    "wrong total": [{ verdict: "fail", evidence: "total 41, want 42" }]
  };
  const stages: string[] = [];
  const certify = createTreeCertifier({
    executedCertify: async (node) => authored[node.goal]?.shift() ?? { verdict: "insufficient" },
    structuredVerify: async (node) => // (2)
      node.goal === "has a header row" ? { passed: true } : { passed: false, inconclusive: true },
    withinCertifyRetries: 1, // (3)
    onProgress: (stage) => stages.push(stage)
  });

  const nodes = [
    { depth: 1, goal: "flaky oracle" },
    { depth: 1, goal: "wrong total" },
    { depth: 1, goal: "has a header row" },
    { depth: 1, goal: "reads well" },
    { depth: 0, goal: "reads well" }
  ];
  const lines: string[] = [];
  for (const node of nodes) {
    const certificate = await certify(node);
    lines.push(`depth ${node.depth} ${node.goal.padEnd(17)} ${certificate.verdict.padEnd(12)} ` +
      `${certificate.certificateKind.padEnd(6)} ${certificate.evidence}`);
  }
  lines.push(`stages: ${stages.join(", ")}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();

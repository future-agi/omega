// Delegated work, patch checks: score a worker's patch against a policy before review, and compare
// two workers' patches for the same file by the content of their hunks, not only their line counts.
import {
  compareOmegaWorkerPatchCaptures,
  createOmegaWorkerPatchCapture,
  evaluateOmegaWorkerPatchPolicy
} from "@omega/core";

const hunk = (file: string, added: string) => [
  `diff --git a/${file} b/${file}`,
  `--- a/${file}`,
  `+++ b/${file}`,
  "@@ -1 +1 @@",
  "-export const rate = 0;",
  `+${added}`,
  ""
].join("\n");

export async function main() {
  const risky = createOmegaWorkerPatchCapture({
    captureId: "patch-risky",
    files: [
      { path: "src/price.js", changeKind: "modified", insertions: 1, deletions: 1 },
      { path: "package.json", changeKind: "modified", insertions: 1, deletions: 0 },
      { path: ".env", changeKind: "added", insertions: 1, deletions: 0 }
    ]
  });
  const policy = evaluateOmegaWorkerPatchPolicy(risky); // (1)
  console.log(`policy: ${policy.status}, risk ${policy.riskLevel}`);
  for (const finding of policy.findings) {
    const what = finding.paths?.join(", ") ?? finding.summary;
    console.log(`  ${finding.severity} ${finding.kind}: ${what}`);
  }

  const file = { path: "src/price.js", insertions: 1, deletions: 1 };
  const a = createOmegaWorkerPatchCapture({ captureId: "patch-a", files: [file],
    diff: hunk("src/price.js", "export const rate = 0.1;") });
  const b = createOmegaWorkerPatchCapture({ captureId: "patch-b", files: [file],
    diff: hunk("src/price.js", "export const rate = 0.9;") });
  const compared = compareOmegaWorkerPatchCaptures(a, b); // (2)
  const [row] = compared.files;
  console.log(`compare: ${compared.status}; ${row?.path} content ${row?.content}`);
  const digest = (value?: string) => value?.slice(0, 12);
  console.log(`  same line counts: ${compared.metrics.insertionDelta === 0}, digests ` +
    `${digest(row?.baseContentDigest)} vs ${digest(row?.candidateContentDigest)}`);
  return { policy, compared };
}

if (process.argv[1] === import.meta.filename) await main();

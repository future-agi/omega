// What createOmegaCodeWorkerAdapterManifest fills in when you give it only a command, and how the
// adapter id follows from the content: the same fields always give the same id. Also how
// subagentRuntime is inferred from the command, where memoryScope goes, and that secretRefs is a
// record only: no value is ever read for it.
import { delegatedWorkerAdapterEnvironment } from "@omega/core";
import {
  createOmegaCodeWorkerAdapterManifest,
  createOmegaCodeWorkerAdapterSubagentProfile
} from "@omega/code-worker-adapter";

export async function main() {
  const minimal = createOmegaCodeWorkerAdapterManifest({
    command: "my-coding-cli",
    createdAt: "2026-09-01T00:00:00.000Z" // (1)
  });
  const again = createOmegaCodeWorkerAdapterManifest({
    command: "my-coding-cli",
    createdAt: "2026-09-01T00:00:00.000Z"
  });
  const named = createOmegaCodeWorkerAdapterManifest({
    adapterId: "typo-fixer", // (2)
    name: "Typo fixer",
    command: "my-coding-cli",
    runtimeKind: "review_worker", // (3)
    mode: "interactive_terminal",
    subagentRuntime: "code-agent", // (4)
    roles: ["reviewer"],
    capabilityRefs: ["code_review"],
    toolRefs: ["git"],
    supportsReview: true,
    evidenceContract: { expectedEvidence: ["omega-code-review-receipt/v0"] }, // (5)
    metadata: { team: "platform" },
    memoryScope: { namespace: "typo-fixer", tags: ["reviews"] }, // (6)
    secretRefs: ["GITHUB_TOKEN"] // (7)
  });
  const inferred = ["/usr/local/bin/omega", "review-cli", "my-coding-cli"].map(
    (command) => `${command} -> ${createOmegaCodeWorkerAdapterManifest({ command }).subagentRuntime}` // (8)
  );
  const hostEnv = { GITHUB_TOKEN: "placeholder-token" };
  const env = delegatedWorkerAdapterEnvironment(named, hostEnv);
  const profile = createOmegaCodeWorkerAdapterSubagentProfile(named, env ? { env } : {});

  const lines = [
    `name: ${minimal.name}; runtimeKind: ${minimal.runtimeKind}; mode: ${minimal.mode}`,
    `taskDelivery: ${minimal.taskDelivery}; subagentRuntime: ${minimal.subagentRuntime}`,
    `roles: ${minimal.roles.join(", ")}; capabilities: ${minimal.capabilityRefs.join(", ")}`,
    `supports streaming/resume/review: ${minimal.supportsStreaming}/${minimal.supportsResume}/` +
      `${minimal.supportsReview}`,
    `same content, same id: ${minimal.adapterId === again.adapterId}`,
    `named: ${named.adapterId}, ${named.runtimeKind}, ${named.mode}, roles ${named.roles.join(", ")}`,
    `profile runtime: ${profile.runtime}; inferred: ${inferred.join(", ")}`,
    `expected evidence: ${named.evidenceContract.expectedEvidence.join(", ")}`,
    `metadata keys: ${Object.keys(named.metadata ?? {}).join(", ")}`,
    `profile memoryScope: ${JSON.stringify(profile.memoryScope)}`,
    `secretRefs: ${named.secretRefs.join(", ")}; profile env: ${JSON.stringify(profile.env ?? {})}`
  ];
  for (const line of lines) console.log(line);
  return { minimal, again, named, profile, inferred, lines };
}

if (process.argv[1] === import.meta.filename) await main();

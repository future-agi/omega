// A terminal worker profile: a long-lived, interactive coding CLI compiled into a worker-runtime
// contract, an adapter manifest and the policies its runs must leave evidence for. `standard`
// takes every default, `tuned` sets every limit and name, and `trimmed` turns policies off.
import {
  createOmegaTerminalWorkerProfile,
  type OmegaTerminalWorkerProfile
} from "@omega/code-worker-adapter";

const generatedAt = "2026-09-01T00:00:00.000Z"; // (1)

export async function main() {
  const standard = createOmegaTerminalWorkerProfile({
    command: "my-coding-cli",
    args: ["--interactive"],
    generatedAt
  });
  const tuned = createOmegaTerminalWorkerProfile({
    command: "my-coding-cli",
    args: ["--interactive"],
    generatedAt,
    profileId: "typo-fixer-terminal", // (2)
    runtimeId: "typo-fixer-runtime",
    adapterId: "typo-fixer-adapter",
    name: "Typo fixer terminal", // (3)
    metadata: { team: "platform" },
    envVarRefs: ["DEPLOY_REGION"],
    secretRefs: ["GITHUB_TOKEN"],
    supportsStreaming: false,
    supportsControlFile: false, // (4)
    supportsResume: false,
    cwd: "app",
    taskDelivery: "args",
    taskArgFlag: "--prompt",
    roles: ["reviewer"],
    capabilityRefs: ["code_review"],
    toolRefs: ["terminal_exec", "git"],
    eventPrefixes: ["WORKER_EVENT"], // (5)
    controlFileEnvVar: "TYPO_FIXER_CONTROL",
    patchMethod: "git-range", // (6)
    patchMaxDiffBytes: 50_000,
    patchMaxFiles: 20,
    transcriptKeepRecent: 4,
    transcriptMaxSummaryBytes: 1_000,
    transcriptCompactEveryTurns: 8,
    mailboxRequired: false,
    commitmentRequired: false,
    negotiationMaxRounds: 5,
    requiredEvidence: ["acme-security-scan/v1"] // (7)
  });
  const trimmed = createOmegaTerminalWorkerProfile({
    command: "my-coding-cli",
    args: ["--interactive"],
    generatedAt,
    commandApprovalPolicy: { autoApproveMaxRisk: "low", requireApprovalFor: ["git push"] }, // (8)
    patchRequired: false, // (9)
    transcriptRequired: false,
    negotiationRequired: false,
    commandApprovalRequired: false,
    controlChannel: "mailbox", // (10)
    requiresSupervisorAnswer: false,
    maxOpenQuestions: 3,
    questionTimeoutMs: 120_000,
    releaseGates: ["review_merge_rest_cycle_ready"] // (11)
  });

  const lines: string[] = [];
  for (const [label, profile] of Object.entries({ standard, tuned, trimmed })) {
    lines.push(...describe(label, profile));
  }
  for (const line of lines) console.log(line);
  return { standard, tuned, trimmed, lines };
}

/** One line per compiled part of a profile. */
function describe(label: string, profile: OmegaTerminalWorkerProfile): string[] {
  const { runtimeContract: runtime, adapterManifest: manifest, controlPolicy: control } = profile;
  const { patchPolicy: patch, transcriptPolicy: transcript, negotiationPolicy: talks } = profile;
  const approval = profile.commandApprovalPolicy;
  const task = `${runtime.taskDelivery}${runtime.taskArgFlag ? ` ${runtime.taskArgFlag}` : ""}`;
  const list = (items: readonly string[]) => items.join(", ") || "none";
  return [
    `${label}: ${profile.requiredEvidence.length} evidence protocols, ` +
      `${profile.releaseGates.length} release gates`,
    `  profile ${profile.profileId}`,
    `  runtime ${runtime.runtimeId}, adapter ${manifest.adapterId}`,
    `  name ${runtime.name}; env ${list(runtime.envVarRefs)}; secrets ${list(runtime.secretRefs)}`,
    `  supports streaming ${runtime.supportsStreaming}, ` +
      `control file ${runtime.supportsControlFile}, resume ${runtime.supportsResume}`,
    `  metadata ${JSON.stringify(profile.metadata ?? {})}, ` +
      `in the contract ${JSON.stringify(runtime.metadata?.profileMetadata ?? {})}`,
    `  runs: ${runtime.command} ${runtime.args.join(" ")} in ${runtime.cwd ?? "."}, task ${task}`,
    `  worker: ${manifest.roles.join(", ")}; ${manifest.capabilityRefs.join(", ")}; ` +
      `tools ${manifest.toolRefs.join(", ")}`,
    `  control: ${control.channel}, file in $${control.controlFileEnvVar}, ` +
      `events ${control.eventPrefixes.join(", ")}`,
    `  questions: ${control.maxOpenQuestions} open, ${control.questionTimeoutMs} ms, ` +
      `answer required ${control.requiresSupervisorAnswer}`,
    `  patch: ${patch.required}, ${patch.method}, ${patch.maxDiffBytes} bytes, ` +
      `${patch.maxFiles} files`,
    `  transcript: ${transcript.required}, keep ${transcript.keepRecent} turns, ` +
      `${transcript.maxSummaryBytes} bytes, compact every ${transcript.compactEveryTurns}`,
    `  negotiation: ${talks.required}, mailbox ${talks.mailboxRequired}, ` +
      `commitment ${talks.commitmentRequired}, ${talks.maxRounds} rounds`,
    `  approval: up to ${approval.autoApproveMaxRisk}; ` +
      `ask for ${approval.requireApprovalFor?.join(", ")}`
  ];
}

if (process.argv[1] === import.meta.filename) await main();

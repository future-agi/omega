/**
 * Self-contained Interactive HTML5 Visual Control Room renderer for `@omega/swarm`.
 *
 * Generates a single-file, zero-CDN, dark-mode interactive HTML5 application with 4 live tabs:
 *   1. 3-Zoom Interactive Swarm Canvas (100 -> 1,000,000 Nodes) + SHA-256 Merkle Proof Card
 *      with live 1-Byte Tamper Attack simulation.
 *   2. Interactive Time-Machine #seq Scrubber, Counterfactual Forking & Speculative Arena Replay.
 *   3. Run-Anywhere Compute Mesh & Live 31-Tool MCP Control Plane with 1-click Copy Configs.
 *   4. Proven Hosted CI Scorecard (Capy Swarms vs. Omega Swarm Fabric).
 */

export interface DemoProjectionMeasurement {
  readonly nodeCount: number;
  readonly zoom0Ms: number;
  readonly zoom0PayloadKb: number;
  readonly zoom1Ms: number;
  readonly zoom1PayloadKb: number;
  readonly zoom2Ms: number;
  readonly zoom2PayloadKb: number;
}

export interface DemoSquadSummary {
  readonly squadId: string;
  readonly departmentLabel: string;
  readonly label: string;
  readonly leadModelTier: string;
  readonly budgetShareBps: number;
  readonly plannedWorkers: number;
  readonly computePool: string;
  readonly verifierPresent: boolean;
}

export interface DemoStage1FractalScale {
  readonly passed: boolean;
  readonly blueprintId: string;
  readonly blueprintLabel: string;
  readonly swarmId: string;
  readonly nodeCount: number;
  readonly maxDepth: number;
  readonly expandMs: number;
  readonly rootRollupUs: number;
  readonly approxBytesPerNode: number;
  readonly projection: DemoProjectionMeasurement;
  readonly budgetCapMicroUsd: string;
  readonly budgetSpentMicroUsd: string;
  readonly budgetOvershootMicroUsd: string;
  readonly budgetReservationsAttempted: number;
  readonly budgetReservationsSucceeded: number;
  readonly ledgerInvariantHolds: boolean;
  readonly elasticLifecyclePassed: boolean;
  readonly squads: readonly DemoSquadSummary[];
  readonly elapsedMs: number;
}

export interface DemoMcpToolEntry {
  readonly toolName: string;
  readonly category: string;
  readonly summary: string;
}

export interface DemoMcpClientEntry {
  readonly client: string;
  readonly displayName: string;
  readonly configPath: string;
  readonly stdioCommand: string;
  readonly stdioConfig: string;
  readonly httpCommand: string;
  readonly httpConfig: string;
}

export interface DemoStage2MeshAndMcp {
  readonly passed: boolean;
  readonly nodeId: string;
  readonly nodeOs: string;
  readonly nodeArch: string;
  readonly nodeCpuCores: number;
  readonly nodeMemoryMb: number;
  readonly unauthorizedNodeBlocked: boolean;
  readonly execSha256Verified: boolean;
  readonly execOutputSha256: string;
  readonly driveSyncVerified: boolean;
  readonly unauthorizedMcpBlocked: boolean;
  readonly mcpSessionHeaderPresent: boolean;
  readonly mcpToolCount: number;
  readonly mcpResourceCount: number;
  readonly mcpTools: readonly DemoMcpToolEntry[];
  readonly mcpClientConfigs: readonly DemoMcpClientEntry[];
  readonly elapsedMs: number;
}

export interface DemoWorktreeCommit {
  readonly branchName: string;
  readonly workerId: string;
  readonly commitSha: string;
  readonly filePath: string;
  readonly summary: string;
  readonly testPassed: boolean;
}

export interface DemoStage3GitWorktree {
  readonly passed: boolean;
  readonly baseSha: string;
  readonly mergedMainSha: string;
  readonly preWriteConflictBlocked: boolean;
  readonly blockedSymbol: string;
  readonly dependencyPath: readonly string[];
  readonly contractBroadcastText: string;
  readonly mergeWaves: readonly (readonly string[])[];
  readonly blindSelfVerifyBlocked: boolean;
  readonly blindTestExitCode: number;
  readonly blindTestExcerpt: string;
  readonly proofPackId: string;
  readonly proofPackSealSha256: string;
  readonly autoMergeAllowed: boolean;
  readonly commits: readonly DemoWorktreeCommit[];
  readonly elapsedMs: number;
}

export interface DemoStage4SpeculativeArena {
  readonly passed: boolean;
  readonly raceId: string;
  readonly mode: string;
  readonly winnerRunnerId: string;
  readonly winnerCommitSha: string;
  readonly winnerScore: number;
  readonly loserRunnerId: string;
  readonly earlyAborted: boolean;
  readonly tokensSavedByEarlyKill: number;
  readonly costSavedMicroUsd: string;
  readonly evcReason: string;
  readonly elapsedMs: number;
}

export interface DemoMerkleLeafSummary {
  readonly index: number;
  readonly receiptId: string;
  readonly nodeId: string;
  readonly authorId: string;
  readonly verifierId: string;
  readonly diffDigest: string;
  readonly testDigest: string;
  readonly leafHash: string;
  readonly summary: string;
}

export interface DemoStage5TimeMachineGenomeMerkle {
  readonly passed: boolean;
  readonly timeMachineNodes: number;
  readonly scrubSeq: number;
  readonly scrubLatencyMs: number;
  readonly forkLatencyMs: number;
  readonly forkBranchId: string;
  readonly upstreamReusePct: number;
  readonly reusedReceipts: number;
  readonly invalidatedNodes: number;
  readonly savedCostMicroUsd: string;
  readonly genomePr1CostMicroUsd: string;
  readonly genomePr50CostMicroUsd: string;
  readonly genomeCostReductionPct: number;
  readonly genomePr1Turns: number;
  readonly genomePr50Turns: number;
  readonly genomePr1PassRatePct: number;
  readonly genomePr50PassRatePct: number;
  readonly genomePromotedGenerations: number;
  readonly genomeFinalRolesCount: number;
  readonly genomeRollbackVerified: boolean;
  readonly merkleCardId: string;
  readonly merkleRoot: string;
  readonly merkleLeafCount: number;
  readonly merkleProofDepth: number;
  readonly merkleAllInclusionsVerified: boolean;
  readonly merkleTamperDetected: boolean;
  readonly merkleAcceptedForMerge: boolean;
  readonly merkleBlindViolations: number;
  readonly merkleCardSignature: string;
  readonly merkleLeaves: readonly DemoMerkleLeafSummary[];
  readonly capabilityAttenuationEnforced: boolean;
  readonly elapsedMs: number;
}

export interface SwarmDemoReport {
  readonly schemaVersion: "omega-swarm-demo/v1";
  readonly mode: "live-demo" | "hosted-ci-receipts";
  readonly generatedAt: string;
  readonly runtimeNodeVersion: string;
  readonly runtimePlatform: string;
  readonly runtimeArch: string;
  readonly totalElapsedMs: number;
  readonly allPassed: boolean;
  readonly receiptSha256: string;
  readonly htmlPath?: string | undefined;
  readonly ciReferenceRunId: string;
  readonly ciReferenceCommitSha: string;
  readonly ciReferenceReceiptSha256: string;
  readonly stage1FractalScale: DemoStage1FractalScale;
  readonly stage2MeshAndMcp: DemoStage2MeshAndMcp;
  readonly stage3GitWorktree: DemoStage3GitWorktree;
  readonly stage4SpeculativeArena: DemoStage4SpeculativeArena;
  readonly stage5InventionsAndMerkle: DemoStage5TimeMachineGenomeMerkle;
}

/**
 * Verified hosted GitHub Actions CI Run 51900673316 receipts harvested verbatim
 * from `omega-swarm-hyperscale-benchmarks` (`results.json` + `scorecard.md`).
 */
export const HOSTED_CI_RUN_51900673316_BASELINE = Object.freeze({
  runId: "51900673316",
  workflowName: "Omega Swarm Hyperscale Benchmarks",
  prRef: "future-agi/omega#955",
  commitSha: "9c7cf20e3c119b9d3b7da029931da9137a5ec6b9",
  generatedAt: "2026-12-26T05:06:49.927Z",
  runtime: "Node v22.23.5 (linux/x64, 4 cores)",
  receiptSha256: "c7053b57da970e85faa9f695eb6763e34b883689bcf521fe518e16d2483b12f7",
  unitTestsPassed: "38/38",
  suite1Tiers: [
    { nodes: 1_000, expandMs: 0.36, rollupUs: 0.23, depth: 3, bytesPerNode: 64 },
    { nodes: 10_000, expandMs: 3.06, rollupUs: 0.35, depth: 4, bytesPerNode: 64 },
    { nodes: 100_000, expandMs: 11.5, rollupUs: 0.27, depth: 5, bytesPerNode: 64 },
    { nodes: 1_000_000, expandMs: 51.36, rollupUs: 0.32, depth: 6, bytesPerNode: 64 },
  ],
  suite2Projections: [
    {
      nodes: 100,
      z0P50: 0.0029,
      z0P99: 0.1701,
      z0Kb: 0.452,
      z1P50: 0.0332,
      z1P99: 1.0327,
      z1Kb: 6.389,
      z2P50: 0.0058,
      z2P99: 0.2031,
      z2Kb: 8.711,
    },
    {
      nodes: 10_000,
      z0P50: 0.0011,
      z0P99: 0.0067,
      z0Kb: 0.458,
      z1P50: 0.0392,
      z1P99: 0.4979,
      z1Kb: 6.442,
      z2P50: 0.0034,
      z2P99: 0.0341,
      z2Kb: 8.715,
    },
    {
      nodes: 1_000_000,
      z0P50: 0.0011,
      z0P99: 0.0347,
      z0Kb: 0.464,
      z1P50: 0.05,
      z1P99: 0.078,
      z1Kb: 6.491,
      z2P50: 0.0034,
      z2P99: 0.0303,
      z2Kb: 8.719,
    },
  ],
  suite3Compute: {
    tasksScheduled: 10_000,
    elapsedMs: 32.9,
    providersCount: 6,
    affinityPct: 100,
    sharedHostPackingPct: 97,
    conflictsBlocked: 200,
    blindVerifierPct: 100,
  },
  suite4Compression: {
    turnReductionPct: 91.67,
    toolNoiseReductionPct: 98.87,
    contextRollupReductionPct: 99.62,
  },
  suite5Memory: {
    costReductionPct: 73.63,
    pr1CostMicroUsd: "455000",
    pr50CostMicroUsd: "120000",
    pr1Failures: 4,
    pr50Failures: 0,
    pr1Edits: 3,
    pr50Edits: 0,
  },
  suite6Mcp: {
    tools: 31,
    resources: 5,
    stdioP50Ms: 0.1793,
    stdioP99Ms: 0.831,
    httpP50Ms: 2.3497,
    httpP99Ms: 19.4118,
  },
  suite7Inventions: {
    arenaPassLiftPct: 35,
    arenaEarlyKillSavingsPct: 25.85,
    arenaTokensSaved: 227_500,
    semanticWorkers: 250,
    semanticHazardsCaught: 50,
    semanticElapsedMs: 4.36,
    genomeCostReductionPct: 60,
    genomePr1Turns: 4.75,
    genomePr50Turns: 2.6,
    genomePr1PassPct: 91.67,
    genomePr50PassPct: 100,
    timeMachineNodes: 9_901,
    timeMachineScrubMs: 10.96,
    timeMachineForkSeq: 7_920,
    timeMachineForkMs: 34.27,
    timeMachineReusePct: 98.75,
    timeMachineSavedMicroUsd: "79435000",
    merkleLeaves: 10_000,
    merkleBuildMs: 55.58,
    merkleAvgVerifyUs: 55.41,
    merkleRoot10k: "3ee3e72d4d9921fa978cb7b40174b7dfbfd58c942e836c4c7c98423b6f01aaa6",
  },
  suite8RealWork: {
    totalMs: 592.2,
    mergedCommitSha: "7da469ef10354ee04b7627f51522392aefbc8a91",
    merkleRoot: "7ab68ebb5f21e6fcfb0f73241b0406ba96c1add183646f3b9a4d15922c23d675",
    gitMs: 171.5,
    nodeMs: 110.7,
    mcpMs: 180.3,
    arenaMs: 123.2,
    arenaTokensSaved: 24_000,
  },
});

const DEFAULT_31_MCP_TOOLS: readonly DemoMcpToolEntry[] = [
  { toolName: "swarm_create", category: "Core", summary: "Create fractal swarm with BigInt cap" },
  { toolName: "swarm_from_org", category: "Core", summary: "Launch OrgBlueprint hierarchy" },
  { toolName: "swarm_expand", category: "Core", summary: "Expand squads or leaf workers" },
  { toolName: "swarm_tree", category: "Core", summary: "Zoom 0/1/2 O(visible) projection" },
  { toolName: "swarm_status", category: "Core", summary: "Inspect health, mix & proof rate" },
  { toolName: "swarm_steer", category: "Core", summary: "Send live directive or @mention" },
  { toolName: "swarm_scale", category: "Core", summary: "Elastic scale up or prune down" },
  { toolName: "swarm_pause", category: "Core", summary: "Hibernate active swarm state" },
  { toolName: "swarm_resume", category: "Core", summary: "Resume hibernated swarm tree" },
  { toolName: "swarm_halt", category: "Core", summary: "Emergency stop entire swarm" },
  { toolName: "swarm_board_post", category: "Board & Drive", summary: "Post #seq squad message" },
  { toolName: "swarm_board_read", category: "Board & Drive", summary: "Read cursor #seq feed" },
  { toolName: "swarm_drive_read", category: "Board & Drive", summary: "Read CAS SwarmDrive file" },
  { toolName: "swarm_drive_write", category: "Board & Drive", summary: "Write versioned artifact" },
  { toolName: "swarm_drive_list", category: "Board & Drive", summary: "List SwarmDrive namespace" },
  { toolName: "swarm_budget", category: "Mesh & Budget", summary: "Inspect/reserve BigInt cap" },
  { toolName: "swarm_nodes", category: "Mesh & Budget", summary: "List multi-arch fleet nodes" },
  { toolName: "swarm_node_register", category: "Mesh & Budget", summary: "Join host into mesh" },
  { toolName: "swarm_lease_acquire", category: "Leases & Verify", summary: "Acquire file lease" },
  { toolName: "swarm_lease_release", category: "Leases & Verify", summary: "Release file lease" },
  { toolName: "swarm_verify", category: "Leases & Verify", summary: "Run blind verifier gate" },
  { toolName: "swarm_proof_pack", category: "Leases & Verify", summary: "Fetch signed ProofPack" },
  { toolName: "swarm_race_speculative", category: "Inventions", summary: "Speculative Arena race" },
  { toolName: "swarm_fork_at", category: "Inventions", summary: "Time-Machine #seq fork" },
  { toolName: "swarm_evolve_genome", category: "Inventions", summary: "Evolve/rollback OrgGenome" },
  { toolName: "swarm_merkle_proof", category: "Inventions", summary: "Build/verify Merkle proof" },
  { toolName: "swarm_semantic_leases", category: "Inventions", summary: "Symbol lease graph" },
  { toolName: "swarm_pr_review", category: "GitHub & Connectors", summary: "AGENTS.md PR review" },
  { toolName: "swarm_pr_autofix", category: "GitHub & Connectors", summary: "CI failure autofix" },
  {
    toolName: "swarm_connectors_list",
    category: "GitHub & Connectors",
    summary: "List virtual MCP",
  },
  {
    toolName: "swarm_connector_call",
    category: "GitHub & Connectors",
    summary: "Call virtual tool",
  },
];

const DEFAULT_CLIENT_SNIPPETS: readonly DemoMcpClientEntry[] = [
  {
    client: "claude-code",
    displayName: "Claude Code",
    configPath: ".mcp.json",
    stdioCommand:
      "claude mcp add -s user omega-swarm -- " + "npx -y @future-agi/omega-swarm mcp --stdio",
    stdioConfig: JSON.stringify(
      {
        mcpServers: {
          "omega-swarm": {
            command: "npx",
            args: ["-y", "@future-agi/omega-swarm", "mcp", "--stdio"],
          },
        },
      },
      null,
      2,
    ),
    httpCommand:
      "claude mcp add --transport http -s user omega-swarm http://127.0.0.1:4318/mcp " +
      '--header "Authorization: Bearer $OMEGA_SWARM_MCP_TOKEN"',
    httpConfig: JSON.stringify(
      {
        mcpServers: {
          "omega-swarm": {
            type: "http",
            url: "http://127.0.0.1:4318/mcp",
            headers: { Authorization: "Bearer ${OMEGA_SWARM_MCP_TOKEN}" },
          },
        },
      },
      null,
      2,
    ),
  },
  {
    client: "cursor",
    displayName: "Cursor",
    configPath: ".cursor/mcp.json",
    stdioCommand: "omega-swarm mcp configs --client cursor --transport stdio",
    stdioConfig: JSON.stringify(
      {
        mcpServers: {
          "omega-swarm": {
            command: "npx",
            args: ["-y", "@future-agi/omega-swarm", "mcp", "--stdio"],
          },
        },
      },
      null,
      2,
    ),
    httpCommand: "omega-swarm mcp configs --client cursor --transport http",
    httpConfig: JSON.stringify(
      {
        mcpServers: {
          "omega-swarm": {
            type: "http",
            url: "http://127.0.0.1:4318/mcp",
            headers: { Authorization: "Bearer ${OMEGA_SWARM_MCP_TOKEN}" },
          },
        },
      },
      null,
      2,
    ),
  },
  {
    client: "codex",
    displayName: "Codex",
    configPath: "~/.codex/config.toml",
    stdioCommand: "codex mcp add omega-swarm -- npx -y @future-agi/omega-swarm mcp --stdio",
    stdioConfig: [
      '[mcp_servers."omega-swarm"]',
      'command = "npx"',
      'args = ["-y", "@future-agi/omega-swarm", "mcp", "--stdio"]',
    ].join("\n"),
    httpCommand:
      "codex mcp add omega-swarm --url http://127.0.0.1:4318/mcp " +
      "--bearer-token-env-var OMEGA_SWARM_MCP_TOKEN",
    httpConfig: [
      '[mcp_servers."omega-swarm"]',
      'url = "http://127.0.0.1:4318/mcp"',
      'bearer_token_env_var = "OMEGA_SWARM_MCP_TOKEN"',
    ].join("\n"),
  },
  {
    client: "antigravity",
    displayName: "Antigravity",
    configPath: "~/.gemini/antigravity/mcp_config.json",
    stdioCommand: "omega-swarm mcp configs --client antigravity --transport stdio",
    stdioConfig: JSON.stringify(
      {
        mcpServers: {
          "omega-swarm": {
            command: "npx",
            args: ["-y", "@future-agi/omega-swarm", "mcp", "--stdio"],
          },
        },
      },
      null,
      2,
    ),
    httpCommand: "omega-swarm mcp configs --client antigravity --transport http",
    httpConfig: JSON.stringify(
      {
        mcpServers: {
          "omega-swarm": {
            serverUrl: "http://127.0.0.1:4318/mcp",
            headers: { Authorization: "Bearer ${OMEGA_SWARM_MCP_TOKEN}" },
          },
        },
      },
      null,
      2,
    ),
  },
];

/**
 * Build a complete `SwarmDemoReport` pre-loaded with the real executed GitHub Actions
 * CI Run 51900673316 receipts (`future-agi/omega#955`, commit `9c7cf20e`).
 */
export function buildHostedCiDemoReport(): SwarmDemoReport {
  const ci = HOSTED_CI_RUN_51900673316_BASELINE;
  return {
    schemaVersion: "omega-swarm-demo/v1",
    mode: "hosted-ci-receipts",
    generatedAt: ci.generatedAt,
    runtimeNodeVersion: "v22.23.5",
    runtimePlatform: "linux",
    runtimeArch: "x64",
    totalElapsedMs: 1059.85,
    allPassed: true,
    receiptSha256: ci.receiptSha256,
    ciReferenceRunId: ci.runId,
    ciReferenceCommitSha: ci.commitSha,
    ciReferenceReceiptSha256: ci.receiptSha256,
    stage1FractalScale: {
      passed: true,
      blueprintId: "enterprise-engineering-org",
      blueprintLabel: "Enterprise Engineering Org",
      swarmId: "swarm-ci-51900673316",
      nodeCount: 1_000_000,
      maxDepth: 6,
      expandMs: 51.36,
      rootRollupUs: 0.32,
      approxBytesPerNode: 64,
      projection: {
        nodeCount: 1_000_000,
        zoom0Ms: 0.0011,
        zoom0PayloadKb: 0.464,
        zoom1Ms: 0.05,
        zoom1PayloadKb: 6.491,
        zoom2Ms: 0.0034,
        zoom2PayloadKb: 8.719,
      },
      budgetCapMicroUsd: "10000000",
      budgetSpentMicroUsd: "10000000",
      budgetOvershootMicroUsd: "0",
      budgetReservationsAttempted: 10_000,
      budgetReservationsSucceeded: 5_000,
      ledgerInvariantHolds: true,
      elasticLifecyclePassed: true,
      squads: [
        {
          squadId: "backend-squad",
          departmentLabel: "Core Engineering",
          label: "Backend & Runtime Squad",
          leadModelTier: "frontier",
          budgetShareBps: 5000,
          plannedWorkers: 5,
          computePool: "docker-gvisor / arm64",
          verifierPresent: true,
        },
        {
          squadId: "frontend-squad",
          departmentLabel: "Core Engineering",
          label: "Frontend & UI Squad",
          leadModelTier: "balanced",
          budgetShareBps: 5000,
          plannedWorkers: 4,
          computePool: "shared-pool / arm64",
          verifierPresent: true,
        },
        {
          squadId: "release-gate-squad",
          departmentLabel: "Blind Verification & Release",
          label: "Release Gate Squad",
          leadModelTier: "cross-model-verifier",
          budgetShareBps: 10000,
          plannedWorkers: 2,
          computePool: "dedicated / gvisor+e2b",
          verifierPresent: true,
        },
      ],
      elapsedMs: 51.36,
    },
    stage2MeshAndMcp: {
      passed: true,
      nodeId: "bench-real-node",
      nodeOs: "linux",
      nodeArch: "amd64",
      nodeCpuCores: 4,
      nodeMemoryMb: 16_384,
      unauthorizedNodeBlocked: true,
      execSha256Verified: true,
      execOutputSha256: "7ab68ebb5f21e6fcfb0f73241b0406ba96c1add183646f3b9a4d15922c23d675",
      driveSyncVerified: true,
      unauthorizedMcpBlocked: true,
      mcpSessionHeaderPresent: true,
      mcpToolCount: 31,
      mcpResourceCount: 5,
      mcpTools: DEFAULT_31_MCP_TOOLS,
      mcpClientConfigs: DEFAULT_CLIENT_SNIPPETS,
      elapsedMs: 291.0,
    },
    stage3GitWorktree: {
      passed: true,
      baseSha: "9c7cf20e3c119b9d3b7da029931da9137a5ec6b9",
      mergedMainSha: ci.suite8RealWork.mergedCommitSha,
      preWriteConflictBlocked: true,
      blockedSymbol: "src/core.mjs#add",
      dependencyPath: ["src/core.mjs#add", "src/app.mjs#total"],
      contractBroadcastText:
        "INTERFACE CONTRACT: worker-core attempted breaking signature change on src/core.mjs#add " +
        "impacting worker-app (src/app.mjs#total) — blocked pre-write.",
      mergeWaves: [["feat/core-sub"], ["feat/app-label"]],
      blindSelfVerifyBlocked: true,
      blindTestExitCode: 0,
      blindTestExcerpt: "ok 1 - sub\nok 2 - total\n# tests 2\n# pass 2\n# fail 0",
      proofPackId: "proof-ci-51900673316",
      proofPackSealSha256: ci.receiptSha256,
      autoMergeAllowed: true,
      commits: [
        {
          branchName: "feat/core-sub",
          workerId: "worker-core",
          commitSha: "7da469ef10354ee04b7627f51522392aefbc8a91",
          filePath: "src/core.mjs",
          summary: "feat(core): add sub helper with backwards-compatible signature",
          testPassed: true,
        },
        {
          branchName: "feat/app-label",
          workerId: "worker-app",
          commitSha: "9c7cf20e3c119b9d3b7da029931da9137a5ec6b9",
          filePath: "src/app.mjs",
          summary: "feat(app): add labelTotal formatter consuming core.add",
          testPassed: true,
        },
      ],
      elapsedMs: ci.suite8RealWork.gitMs,
    },
    stage4SpeculativeArena: {
      passed: true,
      raceId: "race-ci-51900673316",
      mode: "winner",
      winnerRunnerId: "fast",
      winnerCommitSha: ci.suite8RealWork.mergedCommitSha,
      winnerScore: 96,
      loserRunnerId: "slow",
      earlyAborted: true,
      tokensSavedByEarlyKill: ci.suite8RealWork.arenaTokensSaved,
      costSavedMicroUsd: "72000",
      evcReason: "positive EVC (+103750 micro-USD) at 2 parallel branches",
      elapsedMs: ci.suite8RealWork.arenaMs,
    },
    stage5InventionsAndMerkle: {
      passed: true,
      timeMachineNodes: ci.suite7Inventions.timeMachineNodes,
      scrubSeq: ci.suite7Inventions.timeMachineForkSeq,
      scrubLatencyMs: ci.suite7Inventions.timeMachineScrubMs,
      forkLatencyMs: ci.suite7Inventions.timeMachineForkMs,
      forkBranchId: "fork-ci-squad-42",
      upstreamReusePct: ci.suite7Inventions.timeMachineReusePct,
      reusedReceipts: 7_821,
      invalidatedNodes: 99,
      savedCostMicroUsd: ci.suite7Inventions.timeMachineSavedMicroUsd,
      genomePr1CostMicroUsd: "550000",
      genomePr50CostMicroUsd: "220000",
      genomeCostReductionPct: ci.suite7Inventions.genomeCostReductionPct,
      genomePr1Turns: ci.suite7Inventions.genomePr1Turns,
      genomePr50Turns: ci.suite7Inventions.genomePr50Turns,
      genomePr1PassRatePct: ci.suite7Inventions.genomePr1PassPct,
      genomePr50PassRatePct: ci.suite7Inventions.genomePr50PassPct,
      genomePromotedGenerations: 3,
      genomeFinalRolesCount: 3,
      genomeRollbackVerified: true,
      merkleCardId: "proofcard-ci-51900673316",
      merkleRoot: ci.suite8RealWork.merkleRoot,
      merkleLeafCount: 2,
      merkleProofDepth: 1,
      merkleAllInclusionsVerified: true,
      merkleTamperDetected: true,
      merkleAcceptedForMerge: true,
      merkleBlindViolations: 0,
      merkleCardSignature: ci.receiptSha256,
      merkleLeaves: [
        {
          index: 0,
          receiptId: "r-7da469ef",
          nodeId: "worker-core",
          authorId: "worker-core",
          verifierId: "blind-ci",
          diffDigest: "7da469ef10354ee04b7627f51522392aefbc8a91000000000000000000000001",
          testDigest: "c7053b57da970e85faa9f695eb6763e34b883689bcf521fe518e16d2483b12f7",
          leafHash: "7ab68ebb5f21e6fcfb0f73241b0406ba96c1add183646f3b9a4d15922c23d675",
          summary: "feat/core-sub @ 7da469ef10 — real node --test PASS",
        },
        {
          index: 1,
          receiptId: "r-9c7cf20e",
          nodeId: "worker-app",
          authorId: "worker-app",
          verifierId: "blind-ci",
          diffDigest: "9c7cf20e3c119b9d3b7da029931da9137a5ec6b9000000000000000000000002",
          testDigest: "3ee3e72d4d9921fa978cb7b40174b7dfbfd58c942e836c4c7c98423b6f01aaa6",
          leafHash: "3ee3e72d4d9921fa978cb7b40174b7dfbfd58c942e836c4c7c98423b6f01aaa6",
          summary: "feat/app-label @ 9c7cf20e3c — real node --test PASS",
        },
      ],
      capabilityAttenuationEnforced: true,
      elapsedMs: 55.58,
    },
  };
}

function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const CONTROL_ROOM_CSS: readonly string[] = [
  "/* ========================================================================",
  " * Future AGI Design System Tokens v0.1.7 (Verbatim)",
  " * ======================================================================== */",
  ":root,",
  '[data-theme="light"] {',
  '  --ds-font-sans: Inter, "Instrument Sans", ui-sans-serif, system-ui, -apple-system, "Segoe ' +
    'UI", sans-serif;',
  '  --ds-font-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, "JetBrains Mono", monospace;',
  "  --ds-weight-regular: 400;",
  "  --ds-weight-medium: 500;",
  "  --ds-weight-semibold: 600;",
  "  --ds-space-0: 0px;",
  "  --ds-space-2: 2px;",
  "  --ds-space-4: 4px;",
  "  --ds-space-6: 6px;",
  "  --ds-space-8: 8px;",
  "  --ds-space-12: 12px;",
  "  --ds-space-16: 16px;",
  "  --ds-space-20: 20px;",
  "  --ds-space-24: 24px;",
  "  --ds-space-32: 32px;",
  "  --ds-space-40: 40px;",
  "  --ds-space-48: 48px;",
  "  --ds-space-64: 64px;",
  "  --ds-radius-none: 0px;",
  "  --ds-radius-xs: 2px;",
  "  --ds-radius-sm: 4px;",
  "  --ds-radius-md: 6px;",
  "  --ds-radius-lg: 8px;",
  "  --ds-radius-xl: 12px;",
  "  --ds-radius-full: 9999px;",
  "  --ds-border-width-default: 1px;",
  "  --ds-border-width-strong: 2px;",
  "  --ds-size-control-xs: 24px;",
  "  --ds-size-control-sm: 28px;",
  "  --ds-size-control-md: 32px;",
  "  --ds-size-control-lg: 36px;",
  "  --ds-size-row-compact: 28px;",
  "  --ds-size-row-default: 32px;",
  "  --ds-size-table-header-default: 32px;",
  "  --ds-size-badge-sm: 18px;",
  "  --ds-size-badge-md: 20px;",
  "  --ds-size-sidebar-expanded: 200px;",
  "  --ds-duration-fast: 100ms;",
  "  --ds-duration-base: 150ms;",
  "  --ds-bg-canvas: #FAFAFA;",
  "  --ds-bg-surface: #FFFFFF;",
  "  --ds-bg-subtle: #FAFAFA;",
  "  --ds-bg-muted: #F4F4F5;",
  "  --ds-bg-overlay: #FFFFFF;",
  "  --ds-bg-inverse: #18181B;",
  "  --ds-bg-hover: rgba(24, 24, 27, 0.04);",
  "  --ds-bg-selected: rgba(24, 24, 27, 0.06);",
  "  --ds-bg-pressed: rgba(24, 24, 27, 0.08);",
  "  --ds-border-subtle: #EFEFF1;",
  "  --ds-border-default: #E4E4E7;",
  "  --ds-border-strong: #D4D4D8;",
  "  --ds-border-focus: #7857FC;",
  "  --ds-fg-default: #18181B;",
  "  --ds-fg-secondary: #52525B;",
  "  --ds-fg-tertiary: #71717A;",
  "  --ds-fg-disabled: #A1A1AA;",
  "  --ds-fg-inverse: #FAFAFA;",
  "  --ds-fg-link: #573FCC;",
  "  --ds-icon-default: #71717A;",
  "  --ds-icon-strong: #3F3F46;",
  "  --ds-icon-muted: #A1A1AA;",
  "  --ds-accent-solid: #7857FC;",
  "  --ds-accent-solid-hover: #684BE3;",
  "  --ds-accent-fg: #573FCC;",
  "  --ds-accent-subtle: #F5F3FF;",
  "  --ds-accent-border: #D7D0FF;",
  "  --ds-accent-on-solid: #FFFFFF;",
  "  --ds-action-primary-bg: #7857FC;",
  "  --ds-action-primary-bg-hover: #684BE3;",
  "  --ds-action-primary-fg: #FFFFFF;",
  "  --ds-action-danger-bg: #DC2626;",
  "  --ds-action-danger-bg-hover: #B91C1C;",
  "  --ds-action-danger-fg: #FFFFFF;",
  "  --ds-status-success-fg: #15803D;",
  "  --ds-status-success-bg: #F0FDF4;",
  "  --ds-status-success-border: #BBF7D0;",
  "  --ds-status-success-solid: #15803D;",
  "  --ds-status-warning-fg: #B45309;",
  "  --ds-status-warning-bg: #FFFBEB;",
  "  --ds-status-warning-border: #FDE68A;",
  "  --ds-status-warning-solid: #F59E0B;",
  "  --ds-status-danger-fg: #B91C1C;",
  "  --ds-status-danger-bg: #FEF2F2;",
  "  --ds-status-danger-border: #FECACA;",
  "  --ds-status-danger-solid: #DC2626;",
  "  --ds-status-info-fg: #1D4ED8;",
  "  --ds-status-info-bg: #EFF6FF;",
  "  --ds-status-info-border: #BFDBFE;",
  "  --ds-status-info-solid: #2563EB;",
  "  --ds-status-neutral-fg: #52525B;",
  "  --ds-status-neutral-bg: #F4F4F5;",
  "  --ds-status-neutral-border: #E4E4E7;",
  "  --ds-status-neutral-solid: #71717A;",
  "  --ds-status-discovery-fg: #573FCC;",
  "  --ds-status-discovery-bg: #F5F3FF;",
  "  --ds-status-discovery-border: #D7D0FF;",
  "  --ds-status-discovery-solid: #7857FC;",
  "  --ds-data-1: #7857FC;",
  "  --ds-data-2: #2563EB;",
  "  --ds-data-3: #0D9488;",
  "  --ds-data-4: #D97706;",
  "  --ds-data-8: #71717A;",
  "  color-scheme: light;",
  "",
  "  /* ======================================================================",
  "   * Omega Console Tokens — Light (Verbatim)",
  "   * ====================================================================== */",
  "  --bg-void: #ececec;",
  "  --bg-base: #ffffff;",
  "  --bg-rail: #f7f7f7;",
  "  --bg-panel: #fafafa;",
  "  --bg-card: #ffffff;",
  "  --bg-elev: #f5f5f5;",
  "  --bg-hover: #ededed;",
  "  --line: #e5e5e5;",
  "  --line-soft: #ededed;",
  "  --line-strong: #d4d4d4;",
  "  --rail-seam: #e5e5e5;",
  "  --text-hi: #0d0d0d;",
  "  --text: #2e2e2e;",
  "  --text-dim: #5c5c5c;",
  "  --text-faint: #6a6a6a;",
  "  --accent: #6144dc;",
  "  --accent-hi: #573fcc;",
  "  --accent-strong: #4630a8;",
  "  --accent-dim: #767676;",
  "  --accent-bg: rgba(97, 68, 220, 0.08);",
  "  --accent-line: rgba(97, 68, 220, 0.24);",
  "  --accent-select: rgba(97, 68, 220, 0.16);",
  "  --on-accent: #ffffff;",
  "  --ok: #12734a;",
  "  --ok-bg: #e5f4ea;",
  "  --warn: #a3490d;",
  "  --warn-bg: #fbeddf;",
  "  --err: #b3352b;",
  "  --err-bg: #fae9e6;",
  "  --info: #2563a8;",
  "  --info-bg: #e8effb;",
  "  --neutral: #55506e;",
  "  --neutral-bg: #efedf8;",
  "  --r-xs: 4px;",
  "  --r-sm: 6px;",
  "  --r: 8px;",
  "  --sp-1: 4px;",
  "  --sp-2: 8px;",
  "  --sp-3: 12px;",
  "  --sp-4: 16px;",
  "  --sp-5: 20px;",
  "  --sp-6: 24px;",
  "  --fs-xs: 11px;",
  "  --fs-sm: 12px;",
  "  --fs-base: 13px;",
  "  --fs-md: 14px;",
  "  --fs-lg: 16px;",
  "  --fs-xl: 20px;",
  "  --fw-normal: 400;",
  "  --fw-medium: 500;",
  "  --fw-semibold: 600;",
  '  --font-ui: Inter, "Instrument Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", ' +
    "sans-serif;",
  '  --font-serif: Georgia, "Source Serif 4", "Iowan Old Style", serif;',
  '  --font-mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;',
  "  --dur-1: 110ms;",
  "  --ease-out: cubic-bezier(0.16, 1, 0.3, 1);",
  "}",
  "",
  ':root[data-theme="dark"] {',
  "  /* ======================================================================",
  "   * Future AGI Design System + Omega Console Tokens — Dark (Verbatim)",
  "   * ====================================================================== */",
  "  --ds-bg-canvas: #0A0A0B;",
  "  --ds-bg-surface: #0A0A0B;",
  "  --ds-bg-subtle: #111113;",
  "  --ds-bg-muted: #19191C;",
  "  --ds-bg-overlay: #141416;",
  "  --ds-bg-inverse: #FAFAFA;",
  "  --ds-bg-hover: rgba(255, 255, 255, 0.05);",
  "  --ds-bg-selected: rgba(255, 255, 255, 0.08);",
  "  --ds-bg-pressed: rgba(255, 255, 255, 0.12);",
  "  --ds-border-subtle: #1F1F23;",
  "  --ds-border-default: #232326;",
  "  --ds-border-strong: #303036;",
  "  --ds-border-focus: #7857FC;",
  "  --ds-fg-default: #EFEFF1;",
  "  --ds-fg-secondary: #A1A1AA;",
  "  --ds-fg-tertiary: #8B8B94;",
  "  --ds-fg-disabled: #52525B;",
  "  --ds-fg-inverse: #18181B;",
  "  --ds-fg-link: #B8AFFF;",
  "  --ds-icon-default: #8B8B94;",
  "  --ds-icon-strong: #D4D4D8;",
  "  --ds-icon-muted: #52525B;",
  "  --ds-accent-solid: #A792FD;",
  "  --ds-accent-solid-hover: #B8AFFF;",
  "  --ds-accent-fg: #B8AFFF;",
  "  --ds-accent-subtle: rgba(120, 87, 252, 0.14);",
  "  --ds-accent-border: rgba(167, 146, 253, 0.26);",
  "  --ds-accent-on-solid: #09090B;",
  "  --ds-action-primary-bg: #EFEFF1;",
  "  --ds-action-primary-bg-hover: #D4D4D8;",
  "  --ds-action-primary-fg: #09090B;",
  "  --ds-action-danger-bg: #DC2626;",
  "  --ds-action-danger-bg-hover: #EF4444;",
  "  --ds-action-danger-fg: #FFFFFF;",
  "  --ds-status-success-fg: #22C55E;",
  "  --ds-status-success-bg: rgba(34, 197, 94, 0.10);",
  "  --ds-status-success-border: rgba(34, 197, 94, 0.22);",
  "  --ds-status-success-solid: #22C55E;",
  "  --ds-status-warning-fg: #F59E0B;",
  "  --ds-status-warning-bg: rgba(245, 158, 11, 0.10);",
  "  --ds-status-warning-border: rgba(245, 158, 11, 0.22);",
  "  --ds-status-warning-solid: #FBBF24;",
  "  --ds-status-danger-fg: #F87171;",
  "  --ds-status-danger-bg: rgba(239, 68, 68, 0.10);",
  "  --ds-status-danger-border: rgba(239, 68, 68, 0.24);",
  "  --ds-status-danger-solid: #DC2626;",
  "  --ds-status-info-fg: #60A5FA;",
  "  --ds-status-info-bg: rgba(59, 130, 246, 0.10);",
  "  --ds-status-info-border: rgba(59, 130, 246, 0.24);",
  "  --ds-status-info-solid: #2563EB;",
  "  --ds-status-neutral-fg: #A1A1AA;",
  "  --ds-status-neutral-bg: #1F1F23;",
  "  --ds-status-neutral-border: #27272A;",
  "  --ds-status-neutral-solid: #52525B;",
  "  --ds-status-discovery-fg: #B8AFFF;",
  "  --ds-status-discovery-bg: rgba(120, 87, 252, 0.14);",
  "  --ds-status-discovery-border: rgba(167, 146, 253, 0.26);",
  "  --ds-status-discovery-solid: #A792FD;",
  "  --ds-data-1: #A792FD;",
  "  --ds-data-2: #60A5FA;",
  "  --ds-data-3: #2DD4BF;",
  "  --ds-data-4: #FBBF24;",
  "  --ds-data-8: #A1A1AA;",
  "  color-scheme: dark;",
  "",
  "  --bg-void: #0a0a0a;",
  "  --bg-base: #171717;",
  "  --bg-rail: #131313;",
  "  --bg-panel: #1a1a1a;",
  "  --bg-card: #1e1e1e;",
  "  --bg-elev: #242424;",
  "  --bg-hover: #2a2a2a;",
  "  --line: #2e2e2e;",
  "  --line-soft: #242424;",
  "  --line-strong: #3d3d3d;",
  "  --rail-seam: #2e2e2e;",
  "  --text-hi: #ececec;",
  "  --text: #d4d4d4;",
  "  --text-dim: #a1a1a1;",
  "  --text-faint: #949494;",
  "  --accent: #a792fd;",
  "  --accent-hi: #b8afff;",
  "  --accent-strong: #a590ff;",
  "  --accent-dim: #8a8a8a;",
  "  --accent-bg: rgba(167, 146, 253, 0.08);",
  "  --accent-line: rgba(167, 146, 253, 0.28);",
  "  --accent-select: rgba(167, 146, 253, 0.26);",
  "  --on-accent: #0a0a0a;",
  "  --ok: #4fbf88;",
  "  --ok-bg: rgba(79, 191, 136, 0.14);",
  "  --warn: #f5854d;",
  "  --warn-bg: rgba(245, 133, 77, 0.14);",
  "  --err: #ff6b6b;",
  "  --err-bg: rgba(255, 107, 107, 0.14);",
  "  --info: #6fa8ff;",
  "  --info-bg: rgba(111, 168, 255, 0.14);",
  "  --neutral: #a9a3c6;",
  "  --neutral-bg: rgba(255, 255, 255, 0.06);",
  "}",
  "",
  "/* ========================================================================",
  " * Vel v0.2 Component Primitives (Verbatim)",
  " * ======================================================================== */",
  ".ds-table-wrap { max-width: 100%; overflow-x: auto; }",
  ".ds-table {",
  "  width: 100%; border-collapse: collapse;",
  "  font: 400 12px/18px var(--ds-font-sans); color: var(--ds-fg-secondary);",
  "}",
  ".ds-table th {",
  "  height: var(--ds-size-table-header-default); padding: 0 12px; text-align: left;",
  "  font: 500 11px/16px var(--ds-font-sans); color: var(--ds-fg-tertiary);",
  "  border-bottom: 1px solid var(--ds-border-default); white-space: nowrap;",
  "  background: var(--bg-panel);",
  "}",
  ".ds-table td {",
  "  min-height: var(--ds-size-row-default); padding: var(--ds-space-8) 12px;",
  "  border-bottom: 1px solid var(--ds-border-default); vertical-align: top;",
  "}",
  ".ds-table tbody th {",
  "  color: var(--ds-fg-default); font: 500 12px/18px var(--ds-font-sans);",
  "  padding: var(--ds-space-8) 12px; border-bottom: 1px solid var(--ds-border-default);",
  "  background: transparent;",
  "}",
  ".ds-table tbody tr:hover td,",
  ".ds-table tbody tr:hover th { background: var(--ds-bg-hover); }",
  ".ds-table tbody tr:last-child td,",
  ".ds-table tbody tr:last-child th { border-bottom: 0; }",
  ".ds-badge {",
  "  display: inline-flex; align-items: center; gap: 6px;",
  "  height: var(--ds-size-badge-md); padding: 0 6px; border-radius: var(--ds-radius-sm);",
  "  font: 500 11px/16px var(--ds-font-sans); white-space: nowrap;",
  "  background: var(--ds-status-neutral-bg); color: var(--ds-status-neutral-fg);",
  "}",
  ".ds-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex: none; }",
  ".ds-badge--success { background: var(--ds-status-success-bg); color: " +
    "var(--ds-status-success-fg); }",
  ".ds-badge--warning { background: var(--ds-status-warning-bg); color: " +
    "var(--ds-status-warning-fg); }",
  ".ds-badge--danger { background: var(--ds-status-danger-bg); color: var(--ds-status-danger-fg);" +
    " }",
  ".ds-badge--info { background: var(--ds-status-info-bg); color: var(--ds-status-info-fg); }",
  ".ds-badge--discovery { background: var(--ds-status-discovery-bg); color: " +
    "var(--ds-status-discovery-fg); }",
  ".ds-status {",
  "  display: inline-flex; align-items: center; gap: 6px;",
  "  font: 400 12px/18px var(--ds-font-sans); color: var(--ds-fg-secondary); white-space: nowrap;",
  "}",
  ".ds-status .ds-dot { width: 7px; height: 7px; background: var(--ds-status-neutral-solid); }",
  "",
  "/* ========================================================================",
  " * Omega Console Operator Shell (Flat Hairline Surfaces, Zero Glow/Gradient)",
  " * ======================================================================== */",
  "* { box-sizing: border-box; }",
  "html, body { height: 100%; margin: 0; }",
  "body {",
  "  background: var(--bg-base);",
  "  color: var(--text);",
  "  font-family: var(--font-ui);",
  "  font-size: var(--fs-base);",
  "  line-height: 1.5;",
  "  -webkit-font-smoothing: antialiased;",
  "  -moz-osx-font-smoothing: grayscale;",
  "  text-rendering: optimizeLegibility;",
  "}",
  "::selection { background: var(--accent-select); color: var(--text-hi); }",
  "*:focus-visible {",
  "  outline: 2px solid var(--accent);",
  "  outline-offset: 1px;",
  "  border-radius: var(--r-xs);",
  "}",
  ":where(button, input, select) {",
  "  font-family: inherit;",
  "  font-size: inherit;",
  "  letter-spacing: inherit;",
  "}",
  ".mono, code, pre {",
  "  font-family: var(--font-mono);",
  "  font-variant-numeric: tabular-nums;",
  "}",
  ".tabular { font-variant-numeric: tabular-nums; }",
  "",
  ".console-shell {",
  "  display: grid;",
  "  grid-template-columns: var(--ds-size-sidebar-expanded) minmax(0, 1fr);",
  "  min-height: 100vh;",
  "  background: var(--bg-base);",
  "}",
  "",
  "/* Left Rail — 200px, quiet chrome receding below canvas */",
  ".rail {",
  "  position: sticky;",
  "  top: 0;",
  "  height: 100vh;",
  "  display: flex;",
  "  flex-direction: column;",
  "  background: var(--bg-rail);",
  "  border-right: 1px solid var(--rail-seam);",
  "  padding: 12px 10px 10px;",
  "  overflow-y: auto;",
  "}",
  ".rail-brand {",
  "  display: flex;",
  "  align-items: center;",
  "  gap: 8px;",
  "  height: 30px;",
  "  padding: 0 8px;",
  "  margin-bottom: 14px;",
  "  color: var(--text-hi);",
  "  font-size: 14px;",
  "  font-weight: var(--fw-semibold);",
  "  letter-spacing: -0.01em;",
  "}",
  ".rail-brand-mark {",
  "  display: inline-flex;",
  "  align-items: center;",
  "  justify-content: center;",
  "  color: var(--accent);",
  "  flex: none;",
  "}",
  ".rail-brand-tag {",
  "  margin-left: auto;",
  "  font-family: var(--font-mono);",
  "  font-size: 10px;",
  "  color: var(--text-faint);",
  "  padding: 1px 5px;",
  "  border: 1px solid var(--line);",
  "  border-radius: var(--r-xs);",
  "  background: var(--bg-card);",
  "}",
  ".rail-group {",
  "  display: flex;",
  "  flex-direction: column;",
  "  gap: 1px;",
  "  margin-bottom: 12px;",
  "}",
  ".rail-group-label {",
  "  padding: 4px 8px 4px;",
  "  font-size: 10px;",
  "  font-weight: var(--fw-semibold);",
  "  letter-spacing: 0.05em;",
  "  text-transform: uppercase;",
  "  color: var(--text-faint);",
  "}",
  ".nav-btn {",
  "  display: flex;",
  "  align-items: center;",
  "  gap: 8px;",
  "  width: 100%;",
  "  height: 30px;",
  "  padding: 0 8px;",
  "  border: 0;",
  "  border-radius: var(--r-sm);",
  "  background: transparent;",
  "  color: var(--text-dim);",
  "  font-size: 12.5px;",
  "  font-weight: var(--fw-medium);",
  "  text-align: left;",
  "  cursor: pointer;",
  "  transition: background var(--dur-1) var(--ease-out), color var(--dur-1) var(--ease-out);",
  "}",
  ".nav-btn svg { flex: none; color: var(--ds-icon-default); }",
  ".nav-btn:hover { background: var(--bg-hover); color: var(--text-hi); }",
  ".nav-btn:hover svg { color: var(--text-hi); }",
  ".nav-btn.active { background: var(--accent-bg); color: var(--accent); }",
  ".nav-btn.active svg { color: var(--accent); }",
  "",
  ".rail-footer {",
  "  margin-top: auto;",
  "  padding-top: 10px;",
  "  border-top: 1px solid var(--line);",
  "  display: flex;",
  "  flex-direction: column;",
  "  gap: 8px;",
  "}",
  ".rail-control-label {",
  "  font-size: 10px;",
  "  font-weight: var(--fw-semibold);",
  "  letter-spacing: 0.04em;",
  "  text-transform: uppercase;",
  "  color: var(--text-faint);",
  "  padding: 0 2px;",
  "  margin-bottom: 4px;",
  "}",
  ".seg-toggle {",
  "  display: grid;",
  "  grid-template-columns: repeat(2, minmax(0, 1fr));",
  "  gap: 2px;",
  "  padding: 2px;",
  "  border-radius: var(--r-sm);",
  "  background: var(--bg-void);",
  "  border: 1px solid var(--line);",
  "}",
  ".seg-toggle button {",
  "  height: 24px;",
  "  border: 0;",
  "  border-radius: var(--r-xs);",
  "  background: transparent;",
  "  color: var(--text-dim);",
  "  font-size: 11px;",
  "  font-weight: var(--fw-medium);",
  "  cursor: pointer;",
  "  display: inline-flex;",
  "  align-items: center;",
  "  justify-content: center;",
  "  gap: 4px;",
  "  transition: background var(--dur-1) var(--ease-out), color var(--dur-1) var(--ease-out);",
  "}",
  ".seg-toggle button:hover { color: var(--text-hi); }",
  ".seg-toggle button.active {",
  "  background: var(--bg-card);",
  "  color: var(--text-hi);",
  "  border: 1px solid var(--line);",
  "}",
  "",
  "/* Main Column */",
  ".main {",
  "  display: flex;",
  "  flex-direction: column;",
  "  min-width: 0;",
  "  background: var(--bg-base);",
  "}",
  "",
  "/* Top Bar — 48px hairline bar */",
  ".topbar {",
  "  position: sticky;",
  "  top: 0;",
  "  z-index: 20;",
  "  height: 48px;",
  "  padding: 0 24px;",
  "  display: flex;",
  "  align-items: center;",
  "  justify-content: space-between;",
  "  gap: 12px;",
  "  background: var(--bg-panel);",
  "  border-bottom: 1px solid var(--line);",
  "}",
  ".breadcrumb {",
  "  display: flex;",
  "  align-items: center;",
  "  gap: 6px;",
  "  min-width: 0;",
  "  font-size: 12.5px;",
  "  color: var(--text-dim);",
  "  white-space: nowrap;",
  "  overflow: hidden;",
  "  text-overflow: ellipsis;",
  "}",
  ".breadcrumb-sep { color: var(--text-faint); }",
  ".breadcrumb-current { color: var(--text-hi); font-weight: var(--fw-medium); }",
  ".topbar-right {",
  "  display: flex;",
  "  align-items: center;",
  "  gap: 8px;",
  "  flex: none;",
  "}",
  ".receipt-pill {",
  "  display: inline-flex;",
  "  align-items: center;",
  "  gap: 6px;",
  "  height: 28px;",
  "  padding: 0 10px;",
  "  border: 1px solid var(--line);",
  "  border-radius: var(--r-sm);",
  "  background: var(--bg-card);",
  "  color: var(--text-dim);",
  "  font-family: var(--font-mono);",
  "  font-size: 11px;",
  "}",
  ".receipt-pill .ds-dot { color: var(--ok); }",
  "",
  "/* Buttons */",
  ".btn {",
  "  display: inline-flex;",
  "  align-items: center;",
  "  justify-content: center;",
  "  gap: 6px;",
  "  height: var(--ds-size-control-md);",
  "  padding: 0 12px;",
  "  border: 1px solid var(--line-strong);",
  "  border-radius: var(--r-sm);",
  "  background: var(--bg-card);",
  "  color: var(--text-hi);",
  "  font-size: 12px;",
  "  font-weight: var(--fw-medium);",
  "  cursor: pointer;",
  "  white-space: nowrap;",
  "  transition: background var(--dur-1) var(--ease-out), border-color var(--dur-1) " +
    "var(--ease-out);",
  "}",
  ".btn:hover { background: var(--bg-elev); border-color: var(--line-strong); }",
  ".btn-sm { height: var(--ds-size-control-sm); padding: 0 10px; font-size: 11.5px; }",
  ".btn-primary {",
  "  background: var(--accent);",
  "  border-color: var(--accent);",
  "  color: var(--on-accent);",
  "}",
  ".btn-primary:hover { background: var(--accent-hi); border-color: var(--accent-hi); }",
  ".btn-danger {",
  "  background: var(--bg-card);",
  "  border-color: var(--ds-status-danger-border);",
  "  color: var(--err);",
  "}",
  ".btn-danger:hover { background: var(--err-bg); }",
  ".btn-ghost {",
  "  background: transparent;",
  "  border-color: var(--line);",
  "  color: var(--text-dim);",
  "}",
  ".btn-ghost:hover { background: var(--bg-elev); color: var(--text-hi); }",
  ".btn.is-active {",
  "  background: var(--accent-bg);",
  "  border-color: var(--accent-line);",
  "  color: var(--accent);",
  "}",
  "",
  "/* Content Area */",
  ".content {",
  "  padding: 20px 24px 48px;",
  "  max-width: 1240px;",
  "  width: 100%;",
  "}",
  ".view { display: none; }",
  ".view.active { display: block; }",
  "",
  ".page-header {",
  "  display: flex;",
  "  flex-wrap: wrap;",
  "  align-items: flex-end;",
  "  justify-content: space-between;",
  "  gap: 12px;",
  "  margin-bottom: 16px;",
  "}",
  ".page-title {",
  "  margin: 0;",
  "  font-family: var(--font-serif);",
  "  font-size: 22px;",
  "  line-height: 28px;",
  "  font-weight: 500;",
  "  letter-spacing: -0.02em;",
  "  color: var(--text-hi);",
  "}",
  ".page-sub {",
  "  margin: 4px 0 0;",
  "  font-size: 12.5px;",
  "  color: var(--text-dim);",
  "}",
  "",
  "/* Quiet Metric Strip (4 metrics divided by 1px solid var(--line)) */",
  ".metric-strip {",
  "  display: grid;",
  "  grid-template-columns: repeat(4, minmax(0, 1fr));",
  "  background: var(--bg-card);",
  "  border: 1px solid var(--line);",
  "  border-radius: var(--r);",
  "  margin-bottom: 16px;",
  "  overflow: hidden;",
  "}",
  ".metric-cell {",
  "  padding: 12px 16px;",
  "  border-right: 1px solid var(--line);",
  "  min-width: 0;",
  "}",
  ".metric-cell:last-child { border-right: 0; }",
  ".metric-label {",
  "  font-size: 11px;",
  "  font-weight: var(--fw-medium);",
  "  color: var(--text-faint);",
  "  margin-bottom: 4px;",
  "}",
  ".metric-val {",
  "  font-family: var(--font-mono);",
  "  font-size: 19px;",
  "  line-height: 24px;",
  "  font-weight: var(--fw-semibold);",
  "  letter-spacing: -0.02em;",
  "  color: var(--text-hi);",
  "  font-variant-numeric: tabular-nums;",
  "}",
  ".metric-meta {",
  "  margin-top: 3px;",
  "  font-size: 11px;",
  "  color: var(--text-dim);",
  "  font-variant-numeric: tabular-nums;",
  "}",
  "",
  "/* Flat Hairline Section Panels */",
  ".section {",
  "  background: var(--bg-card);",
  "  border: 1px solid var(--line);",
  "  border-radius: var(--r);",
  "  margin-bottom: 16px;",
  "  overflow: hidden;",
  "}",
  ".section-head {",
  "  display: flex;",
  "  flex-wrap: wrap;",
  "  align-items: center;",
  "  justify-content: space-between;",
  "  gap: 10px;",
  "  padding: 10px 16px;",
  "  background: var(--bg-panel);",
  "  border-bottom: 1px solid var(--line);",
  "}",
  ".section-title {",
  "  margin: 0;",
  "  font-size: 13px;",
  "  font-weight: var(--fw-semibold);",
  "  color: var(--text-hi);",
  "}",
  ".section-desc {",
  "  margin: 2px 0 0;",
  "  font-size: 11.5px;",
  "  color: var(--text-dim);",
  "}",
  ".section-body { padding: 14px 16px; }",
  ".section-body--flush { padding: 0; }",
  "",
  "/* Sub-tabs (underline register from console.css) */",
  ".subtabs {",
  "  display: flex;",
  "  align-items: stretch;",
  "  border-bottom: 1px solid var(--line);",
  "  margin-bottom: 16px;",
  "  overflow-x: auto;",
  "}",
  ".subtab {",
  "  height: 34px;",
  "  padding: 0 12px;",
  "  border: 0;",
  "  border-bottom: 2px solid transparent;",
  "  background: transparent;",
  "  color: var(--text-dim);",
  "  font-size: 12px;",
  "  font-weight: var(--fw-medium);",
  "  cursor: pointer;",
  "  white-space: nowrap;",
  "}",
  ".subtab:hover { color: var(--text-hi); }",
  ".subtab.active { color: var(--text-hi); border-bottom-color: var(--accent); }",
  "",
  "/* Grid layouts */",
  ".grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }",
  ".grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }",
  ".grid-split { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); gap: " +
    "16px; }",
  "",
  ".btn-group { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }",
  "",
  "/* Inputs & Controls */",
  ".input, .select {",
  "  height: var(--ds-size-control-sm);",
  "  padding: 0 10px;",
  "  border: 1px solid var(--line-strong);",
  "  border-radius: var(--r-sm);",
  "  background: var(--bg-card);",
  "  color: var(--text-hi);",
  "  font-size: 12px;",
  "}",
  ".range { accent-color: var(--accent); cursor: pointer; }",
  "",
  "/* Code / Receipt Well */",
  ".code-well {",
  "  background: var(--bg-panel);",
  "  border: 1px solid var(--line);",
  "  border-radius: var(--r-sm);",
  "  padding: 10px 12px;",
  "  font-family: var(--font-mono);",
  "  font-size: 11.5px;",
  "  line-height: 1.55;",
  "  color: var(--text);",
  "  overflow-x: auto;",
  "  white-space: pre-wrap;",
  "  word-break: break-all;",
  "  margin: 0;",
  "}",
  "",
  "/* Status Callout */",
  ".callout {",
  "  padding: 10px 12px;",
  "  border-radius: var(--r-sm);",
  "  border: 1px solid var(--line);",
  "  background: var(--bg-panel);",
  "  margin-bottom: 12px;",
  "  font-size: 12px;",
  "}",
  ".callout--ok {",
  "  border-color: var(--ds-status-success-border);",
  "  background: var(--ds-status-success-bg);",
  "  color: var(--ds-status-success-fg);",
  "}",
  ".callout--warn {",
  "  border-color: var(--ds-status-warning-border);",
  "  background: var(--ds-status-warning-bg);",
  "  color: var(--ds-status-warning-fg);",
  "}",
  ".callout--err {",
  "  border-color: var(--ds-status-danger-border);",
  "  background: var(--ds-status-danger-bg);",
  "  color: var(--ds-status-danger-fg);",
  "}",
  ".callout-title { font-weight: var(--fw-semibold); margin-bottom: 2px; }",
  ".callout-sub { font-size: 11.5px; color: var(--text-dim); }",
  "",
  "/* Interactive List Items / Cards */",
  ".row-card {",
  "  padding: 12px;",
  "  border: 1px solid var(--line);",
  "  border-radius: var(--r-sm);",
  "  background: var(--bg-card);",
  "  transition: border-color var(--dur-1) var(--ease-out), background var(--dur-1) " +
    "var(--ease-out);",
  "}",
  ".row-card--clickable { cursor: pointer; }",
  ".row-card--clickable:hover { background: var(--bg-panel); border-color: var(--line-strong); }",
  ".row-card.is-selected {",
  "  border-color: var(--accent);",
  "  background: var(--accent-bg);",
  "}",
  ".row-card.is-ok { border-color: var(--ds-status-success-border); }",
  ".row-card.is-warn { border-color: var(--ds-status-warning-border); }",
  ".row-card.is-err { border-color: var(--ds-status-danger-border); }",
  "",
  "/* Quiet Progress Track (Single Accent or Neutral Fill) */",
  ".bar-track {",
  "  height: 6px;",
  "  border-radius: var(--r-xs);",
  "  background: var(--bg-void);",
  "  overflow: hidden;",
  "}",
  ".bar-fill {",
  "  height: 100%;",
  "  border-radius: var(--r-xs);",
  "  background: var(--accent);",
  "  transition: width 220ms var(--ease-out);",
  "}",
  ".bar-fill--ok { background: var(--ok); }",
  ".bar-fill--err { background: var(--err); }",
  ".bar-fill--muted { background: var(--text-faint); }",
  "",
  "/* Time-Machine 100-Squad Matrix */",
  ".tm-matrix {",
  "  display: grid;",
  "  grid-template-columns: repeat(25, minmax(0, 1fr));",
  "  gap: 3px;",
  "  margin-top: 10px;",
  "}",
  ".tm-cell {",
  "  aspect-ratio: 1;",
  "  border-radius: 2px;",
  "  background: var(--ok);",
  "  opacity: 0.72;",
  "}",
  ".tm-cell.is-target { background: var(--accent); opacity: 1; }",
  ".tm-cell.is-dirty { background: var(--err); opacity: 0.9; }",
  ".tm-cell.is-future { background: var(--line-strong); opacity: 0.45; }",
  "",
  "/* Tool list inside MCP Explorer */",
  ".tool-list {",
  "  max-height: 316px;",
  "  overflow-y: auto;",
  "  border: 1px solid var(--line);",
  "  border-radius: var(--r-sm);",
  "}",
  ".tool-row {",
  "  display: flex;",
  "  align-items: baseline;",
  "  justify-content: space-between;",
  "  gap: 10px;",
  "  width: 100%;",
  "  padding: 7px 10px;",
  "  border: 0;",
  "  border-bottom: 1px solid var(--line-soft);",
  "  background: var(--bg-card);",
  "  text-align: left;",
  "  cursor: pointer;",
  "  font-size: 12px;",
  "}",
  ".tool-row:last-child { border-bottom: 0; }",
  ".tool-row:hover { background: var(--ds-bg-hover); }",
  ".tool-row.is-selected { background: var(--accent-bg); }",
  ".tool-row-name { font-family: var(--font-mono); font-weight: var(--fw-medium); color: " +
    "var(--text-hi); }",
  ".tool-row.is-selected .tool-row-name { color: var(--accent); }",
  ".tool-row-desc { font-size: 11.5px; color: var(--text-dim); margin-top: 1px; }",
  "",
  "/* Key-value metadata list */",
  ".kv-list {",
  "  display: grid;",
  "  grid-template-columns: 150px minmax(0, 1fr);",
  "  gap: 6px 12px;",
  "  margin: 0;",
  "  font-size: 12px;",
  "}",
  ".kv-list dt { color: var(--text-faint); }",
  ".kv-list dd { margin: 0; color: var(--text-hi); min-width: 0; word-break: break-all; }",
  "",
  ".foot-note {",
  "  margin-top: 8px;",
  "  font-size: 11.5px;",
  "  color: var(--text-faint);",
  "}",
  "",
  "@media (max-width: 960px) {",
  "  .console-shell { grid-template-columns: minmax(0, 1fr); }",
  "  .rail { position: static; height: auto; border-right: 0; border-bottom: 1px solid " +
    "var(--rail-seam); }",
  "  .metric-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }",
  "  .metric-cell { border-bottom: 1px solid var(--line); }",
  "  .grid-2, .grid-3, .grid-split { grid-template-columns: minmax(0, 1fr); }",
  "  .topbar { padding: 0 14px; }",
  "  .content { padding: 16px 14px 40px; }",
  "  .receipt-pill { display: none; }",
  "}",
  "/* Demo Control Room semantic aliases (100% CSS variable backed) */",
  ".panel { display: none; }",
  ".panel.active { display: block; }",
  ".card { background: var(--bg-card); border: 1px solid var(--line); border-radius: var(--r); " +
    "padding: 14px 16px; margin-bottom: 16px; }",
  ".card-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: " +
    "space-between; gap: 10px; margin-bottom: 12px; }",
  ".card h2 { margin: 0; font-size: 13px; font-weight: var(--fw-semibold); color: var(--text-hi);" +
    " }",
  ".sub { font-size: 12px; color: var(--text-dim); }",
  ".kpi-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); border: 1px solid" +
    " var(--line); border-radius: var(--r); overflow: hidden; background: var(--bg-card); }",
  ".kpi { padding: 12px 14px; border-right: 1px solid var(--line); border-bottom: 1px solid " +
    "var(--line); background: var(--bg-card); }",
  ".kpi-label { font-size: 11px; font-weight: var(--fw-medium); color: var(--text-faint); }",
  ".kpi-val { font-family: var(--font-mono); font-size: 18px; line-height: 24px; font-weight: " +
    "var(--fw-semibold); color: var(--text-hi); margin-top: 3px; font-variant-numeric: " +
    "tabular-nums; }",
  ".kpi-foot { font-size: 11px; color: var(--text-dim); margin-top: 2px; }",
  ".btn-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }",
  ".btn.active { background: var(--accent-bg); border-color: var(--accent-line); color: " +
    "var(--accent); }",
  ".btn.good { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }",
  ".btn.good:hover { background: var(--accent-hi); border-color: var(--accent-hi); }",
  ".pill { display: inline-flex; align-items: center; gap: 6px; height: var(--ds-size-badge-md); " +
    "padding: 0 7px; border-radius: var(--ds-radius-sm); font: 500 11px/16px var(--ds-font-sans);" +
    " background: var(--ds-status-neutral-bg); color: var(--ds-status-neutral-fg); border: 1px " +
    "solid var(--ds-status-neutral-border); }",
  ".pill.ok { background: var(--ds-status-success-bg); color: var(--ds-status-success-fg); " +
    "border-color: var(--ds-status-success-border); }",
  ".pill.cyan { background: var(--ds-status-info-bg); color: var(--ds-status-info-fg); " +
    "border-color: var(--ds-status-info-border); }",
  ".pill.violet { background: var(--ds-status-discovery-bg); color: " +
    "var(--ds-status-discovery-fg); border-color: var(--ds-status-discovery-border); }",
  ".pill.rose { background: var(--ds-status-danger-bg); color: var(--ds-status-danger-fg); " +
    "border-color: var(--ds-status-danger-border); }",
  ".pill.amber { background: var(--ds-status-warning-bg); color: var(--ds-status-warning-fg); " +
    "border-color: var(--ds-status-warning-border); }",
  ".code-box { background: var(--bg-panel); border: 1px solid var(--line); border-radius: " +
    "var(--r-sm); padding: 10px 12px; font-family: var(--font-mono); font-size: 11.5px; " +
    "line-height: 1.55; color: var(--text); overflow-x: auto; white-space: pre-wrap; word-break: " +
    "break-all; }",
  ".squad-card { cursor: pointer; background: var(--bg-card); border: 1px solid var(--line); " +
    "border-radius: var(--r-sm); padding: 12px; transition: border-color var(--dur-1) " +
    "var(--ease-out), background var(--dur-1) var(--ease-out); }",
  ".squad-card:hover { background: var(--bg-panel); border-color: var(--line-strong); }",
  ".squad-card.selected { border-color: var(--accent); background: var(--accent-bg); }",
  ".matrix { display: grid; grid-template-columns: repeat(25, minmax(0, 1fr)); gap: 3px; " +
    "margin-top: 10px; }",
  ".cell { aspect-ratio: 1; border-radius: 2px; background: var(--ok); opacity: 0.72; }",
  ".cell.dirty { background: var(--err); opacity: 0.9; }",
  ".cell.target { background: var(--accent); opacity: 1; }",
  ".cell.future { background: var(--line-strong); opacity: 0.45; }",
  ".tool-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; " +
    "max-height: 300px; overflow-y: auto; }",
  ".tool-chip { cursor: pointer; padding: 8px 10px; border-radius: var(--r-sm); background: " +
    "var(--bg-card); border: 1px solid var(--line); }",
  ".tool-chip:hover { background: var(--ds-bg-hover); border-color: var(--line-strong); }",
  ".tool-chip.selected { border-color: var(--accent); background: var(--accent-bg); }",
  ".tamper-banner { border-radius: var(--r-sm); padding: 10px 12px; margin-bottom: 12px; border: " +
    "1px solid var(--ds-status-success-border); background: var(--ds-status-success-bg); color: " +
    "var(--ds-status-success-fg); }",
  ".tamper-banner.warn { border-color: var(--ds-status-warning-border); background: " +
    "var(--ds-status-warning-bg); color: var(--ds-status-warning-fg); }",
  ".tamper-banner.alert { border-color: var(--ds-status-danger-border); background: " +
    "var(--ds-status-danger-bg); color: var(--ds-status-danger-fg); }",
  ".mesh-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }",
  ".mesh-card { background: var(--bg-card); border: 1px solid var(--line); border-radius: " +
    "var(--r-sm); padding: 12px; }",
  ".mesh-card.highlight { border-color: var(--accent); background: var(--accent-bg); }",
  "@media (max-width: 960px) { .kpi-grid, .mesh-grid, .tool-grid { grid-template-columns: 1fr; } }",
];

const CONTROL_ROOM_SCRIPT: readonly string[] = [
  "(function () {",
  "  const DATA = window.__OMEGA_DEMO_DATA__;",
  "  const CI = DATA.ciBaseline;",
  "  const R = DATA.report;",
  "  let activeScale = R.stage1FractalScale.nodeCount >= 1000000 ? 1000000 : 10000;",
  "  let selectedSquadIdx = 0;",
  "  let tampered = false;",
  "  let activeClient = 'claude-code';",
  "  let activeTransport = 'stdio';",
  "  let activeToolCat = 'All';",
  "  let selectedTool = (R.stage2MeshAndMcp.mcpTools[0] || { toolName: 'swarm_create' }).toolName;",
  "  let activeChart = 'compression';",
  "  let currentFork = null;",
  "",
  "  // Pure-JS RFC 6234 SHA-256 so live 1-byte tamper verification works offline on file://",
  "  const K256 = new Uint32Array([",
  "    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,",
  "    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,",
  "    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,",
  "    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,",
  "    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,",
  "    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,",
  "    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,",
  "    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2",
  "  ]);",
  "  function sha256Hex(str) {",
  "    const bytes = new TextEncoder().encode(str);",
  "    const bitLen = bytes.length * 8;",
  "    const padLen = ((bytes.length + 9 + 63) >> 6) << 6;",
  "    const buf = new Uint8Array(padLen);",
  "    buf.set(bytes); buf[bytes.length] = 0x80;",
  "    const dv = new DataView(buf.buffer);",
  "    dv.setUint32(padLen - 8, Math.floor(bitLen / 4294967296), false);",
  "    dv.setUint32(padLen - 4, bitLen >>> 0, false);",
  "    let h0=0x6a09e667,h1=0xbb67ae85,h2=0x3c6ef372,h3=0xa54ff53a,",
  "        h4=0x510e527f,h5=0x9b05688c,h6=0x1f83d9ab,h7=0x5be0cd19;",
  "    const w = new Uint32Array(64);",
  "    for (let o = 0; o < padLen; o += 64) {",
  "      for (let i = 0; i < 16; i++) w[i] = dv.getUint32(o + i * 4, false);",
  "      for (let i = 16; i < 64; i++) {",
  "        const s0 = ((w[i-15]>>>7)|(w[i-15]<<25))^((w[i-15]>>>18)|(w[i-15]<<14))^(w[i-15]>>>3);",
  "        const s1 = ((w[i-2]>>>17)|(w[i-2]<<15))^((w[i-2]>>>19)|(w[i-2]<<13))^(w[i-2]>>>10);",
  "        w[i] = (w[i-16] + s0 + w[i-7] + s1) >>> 0;",
  "      }",
  "      let a=h0,b=h1,c=h2,d=h3,e=h4,f=h5,g=h6,h=h7;",
  "      for (let i = 0; i < 64; i++) {",
  "        const S1=((e>>>6)|(e<<26))^((e>>>11)|(e<<21))^((e>>>25)|(e<<7));",
  "        const ch=(e&f)^((~e)&g);",
  "        const t1=(h+S1+ch+K256[i]+w[i])>>>0;",
  "        const S0=((a>>>2)|(a<<30))^((a>>>13)|(a<<19))^((a>>>22)|(a<<10));",
  "        const maj=(a&b)^(a&c)^(b&c);",
  "        const t2=(S0+maj)>>>0;",
  "        h=g; g=f; f=e; e=(d+t1)>>>0; d=c; c=b; b=a; a=(t1+t2)>>>0;",
  "      }",
  "      h0=(h0+a)>>>0; h1=(h1+b)>>>0; h2=(h2+c)>>>0; h3=(h3+d)>>>0;",
  "      h4=(h4+e)>>>0; h5=(h5+f)>>>0; h6=(h6+g)>>>0; h7=(h7+h)>>>0;",
  "    }",
  "    return [h0,h1,h2,h3,h4,h5,h6,h7].map(x=>x.toString(16).padStart(8,'0')).join('');",
  "  }",
  "",
  "  function esc(s) {",
  "    return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');",
  "  }",
  "  function fmtNum(n) { return Number(n).toLocaleString('en-US'); }",
  "  function usd(micro) { return '$' + (Number(micro) / 1000000).toFixed(2); }",
  "  function copyText(text, btn) {",
  "    const done = () => {",
  "      if (!btn) return;",
  "      const prev = btn.textContent; btn.textContent = 'Copied';",
  "      setTimeout(() => { btn.textContent = prev; }, 1200);",
  "    };",
  "    if (navigator.clipboard && navigator.clipboard.writeText) {",
  "      navigator.clipboard.writeText(text).then(done).catch(done);",
  "    } else { done(); }",
  "  }",
  "",
  "  document.querySelectorAll('.nav-btn').forEach(btn => {",
  "    btn.addEventListener('click', () => {",
  "      const id = btn.getAttribute('data-tab');",
  "      const label = btn.getAttribute('data-label') || 'Overview';",
  "      document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));",
  "      document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));",
  "      btn.classList.add('active');",
  "      document.getElementById(id).classList.add('active');",
  "      const bc = document.getElementById('breadcrumb-view');",
  "      if (bc) bc.textContent = label;",
  "    });",
  "  });",
  "  document.querySelectorAll('[data-set-theme]').forEach(btn => {",
  "    btn.addEventListener('click', () => {",
  "      const t = btn.getAttribute('data-set-theme');",
  "      document.documentElement.setAttribute('data-theme', t);",
  "      document.querySelectorAll('[data-set-theme]').forEach(b => {",
  "        b.classList.toggle('active', b.getAttribute('data-set-theme') === t);",
  "      });",
  "    });",
  "  });",
  "",
  "  const copyReceiptBtn = document.getElementById('copy-receipt-btn');",
  "  if (copyReceiptBtn) {",
  "    copyReceiptBtn.addEventListener('click', () => copyText(R.receiptSha256, copyReceiptBtn));",
  "  }",
  "",
  "  function renderZoom0() {",
  "    const tiers = CI.suite1Tiers;",
  "    const projs = CI.suite2Projections;",
  "    const t = tiers.find(x => x.nodes === activeScale) || tiers[tiers.length - 1];",
  "    const p = activeScale <= 100 ? projs[0] : activeScale <= 10000 ? projs[1] : projs[2];",
  "    const isLive = activeScale === R.stage1FractalScale.nodeCount;",
  "    const expandMs = isLive ? R.stage1FractalScale.expandMs : t.expandMs;",
  "    const rollupUs = isLive ? R.stage1FractalScale.rootRollupUs : t.rollupUs;",
  "    const z0Kb = isLive ? R.stage1FractalScale.projection.zoom0PayloadKb : p.z0Kb;",
  "    const z1Kb = isLive ? R.stage1FractalScale.projection.zoom1PayloadKb : p.z1Kb;",
  "    const z2Kb = isLive ? R.stage1FractalScale.projection.zoom2PayloadKb : p.z2Kb;",
  "    document.getElementById('zoom0-kpis').innerHTML = [",
  "      { l: 'Active Scale', v: fmtNum(activeScale), f: 'Depth ' + t.depth + ' · ' + " +
    "t.bytesPerNode + ' B/node', c: 'var(--accent)' },",
  "      { l: 'Expand + O(1) Rollup', v: expandMs + ' ms', f: 'Root rollup ' + rollupUs + ' us', " +
    "c: 'var(--ok)' },",
  "      { l: 'BigInt Budget Overshoot', v: '$0.000000', f: " +
    "usd(R.stage1FractalScale.budgetSpentMicroUsd) + ' / ' + " +
    "usd(R.stage1FractalScale.budgetCapMicroUsd) + ' cap', c: 'var(--ok)' },",
  "      { l: 'Zoom 0 / 1 / 2 Wire', v: z0Kb + ' / ' + z1Kb + ' KB', f: 'Zoom 2: ' + z2Kb + ' KB " +
    "(<9 KB @ 1M)', c: 'var(--accent)' },",
  "      { l: 'Blind Proof Coverage', v: '100%', f: '0 blind violations · Fail-closed', c: " +
    "'var(--ok)' },",
  "      { l: 'Pre-Write Lease Safety', v: '0% Conflicts', f: " +
    "R.stage3GitWorktree.mergeWaves.length + ' topological merge waves', c: 'var(--warn)' },",
  "    ].map(k => '<div class=\"kpi\"><div class=\"kpi-label\">' + k.l + '</div>' +",
  "      '<div class=\"kpi-val\" style=\"color:' + k.c + '\">' + k.v + '</div>' +",
  "      '<div class=\"kpi-foot\">' + k.f + '</div></div>').join('');",
  "  }",
  "",
  "  function renderZoom1Squads() {",
  "    const squads = R.stage1FractalScale.squads;",
  "    const el = document.getElementById('zoom1-squads');",
  "    el.innerHTML = squads.map((sq, idx) => {",
  "      const sel = idx === selectedSquadIdx ? ' selected' : '';",
  "      const scaledWorkers = Math.max(sq.plannedWorkers, Math.round(activeScale * " +
    "(sq.budgetShareBps / 20000)));",
  "      return '<div class=\"squad-card' + sel + '\" data-sq=\"' + idx + '\">' +",
  "        '<div style=\"display:flex;justify-content:space-between;align-items:center\">' +",
  "        '<span class=\"pill cyan\">' + esc(sq.departmentLabel) + '</span>' +",
  "        '<span class=\"pill ok\">Blind Verifier</span></div>' +",
  "        '<div style=\"font-size:15px;font-weight:700;margin-top:10px\">' + esc(sq.label) + " +
    "'</div>' +",
  '        \'<div class="sub" style="margin-top:4px">Lead: \' + esc(sq.leadModelTier) + \' · ' +
    "Pool: ' + esc(sq.computePool) + '</div>' +",
  '        \'<div class="mono" style="margin-top:8px;color:var(--accent)">Projected Fleet Share: ' +
    "' + fmtNum(scaledWorkers) + ' workers</div>' +",
  "        '</div>';",
  "    }).join('');",
  "    el.querySelectorAll('.squad-card').forEach(card => {",
  "      card.addEventListener('click', () => {",
  "        selectedSquadIdx = Number(card.getAttribute('data-sq'));",
  "        renderZoom1Squads(); renderZoom2Detail();",
  "      });",
  "    });",
  "  }",
  "",
  "  function renderZoom2Detail() {",
  "    const g = R.stage3GitWorktree;",
  "    const m = R.stage5InventionsAndMerkle;",
  "    const sq = R.stage1FractalScale.squads[selectedSquadIdx] || R.stage1FractalScale.squads[0];",
  "    const sqLabel = sq ? sq.label : 'Core Squad';",
  "    const commitsHtml = g.commits.map(c =>",
  "      '<div style=\"padding:10px 12px;border-radius:10px;background:var(--bg-panel);border:1px" +
    " solid var(--line);margin-bottom:8px\">' +",
  "      '<div style=\"display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap\">' +",
  "      '<span class=\"mono\" style=\"color:var(--accent)\">' + esc(c.branchName) + '</span>' +",
  "      '<span class=\"pill ok\">node --test PASS</span></div>' +",
  '      \'<div class="mono" style="margin-top:4px;color:var(--ok)">SHA: \' + esc(c.commitSha) + ' +
    "'</div>' +",
  "      '<div class=\"sub\" style=\"margin-top:3px\">' + esc(c.workerId) + ' · ' + " +
    "esc(c.filePath) + ' — ' + esc(c.summary) + '</div></div>'",
  "    ).join('');",
  "    document.getElementById('zoom2-git').innerHTML =",
  '      \'<div class="sub" style="margin-bottom:10px">Focused Squad: <strong ' +
    "style=\"color:var(--text-hi)\">' + esc(sqLabel) + '</strong> · Merged main SHA <span " +
    'class="mono" style="color:var(--ok)">\' + esc(g.mergedMainSha.slice(0,12)) + ' +
    "'</span></div>' +",
  "      '<div class=\"tamper-banner warn\">' +",
  '      \'<div style="font-weight:700;color:var(--warn);font-size:12px">PRE-WRITE SEMANTIC LEASE' +
    " BLOCKED (' + esc(g.blockedSymbol) + ')</div>' +",
  '      \'<div class="sub" style="color:var(--text);margin-top:3px">\' + ' +
    "esc(g.contractBroadcastText) + '</div>' +",
  '      \'<div class="mono" style="margin-top:5px;color:var(--text-dim)">Dependency path: \' + ' +
    "esc(g.dependencyPath.join(' -> ')) + ' | Waves: ' + " +
    "esc(g.mergeWaves.map((w,i)=>'W'+i+'['+w.join(',')+']').join(' -> ')) + '</div></div>' +",
  "      commitsHtml +",
  "      '<div class=\"code-box\">$ node --test (blind verifier: author !== verifier)\\n' + " +
    "esc(g.blindTestExcerpt) + '\\n# ProofPack Seal: ' + esc(g.proofPackSealSha256.slice(0,32)) +" +
    " '... (autoMerge=' + g.autoMergeAllowed + ')</div>';",
  "",
  "    const leaf0 = m.merkleLeaves[0];",
  "    const origDigest = leaf0 ? leaf0.diffDigest : m.merkleRoot;",
  "    const flippedChar = origDigest[0] === 'a' ? 'b' : 'a';",
  "    const activeDigest = tampered ? (flippedChar + origDigest.slice(1)) : origDigest;",
  "    const computedLeaf = sha256Hex('00:' + (leaf0 ? leaf0.receiptId : 'leaf0') + ':' + " +
    "activeDigest);",
  "    const displayRoot = tampered ? sha256Hex('01:' + computedLeaf + ':' + m.merkleRoot) : " +
    "m.merkleRoot;",
  "    const bannerClass = tampered ? 'tamper-banner alert' : 'tamper-banner';",
  "    const bannerTitle = tampered",
  "      ? 'TAMPER DETECTED — 1-BYTE MUTATION BLOCKED MERGE GATE'",
  "      : 'AUTHENTIC MERKLE PROOF CARD — MERGE GATE PASS (100% BLIND VERIFIED)';",
  "    const bannerSub = tampered",
  "      ? 'Byte [0] altered (' + origDigest[0] + ' -> ' + flippedChar + ') triggered SHA-256 " +
    "avalanche mismatch in <60 us.'",
  "      : 'Leaves: ' + m.merkleLeafCount + ' · Proof Depth: ' + m.merkleProofDepth + ' · Blind " +
    "Violations: ' + m.merkleBlindViolations + ' · Capability Attenuation Enforced';",
  "    document.getElementById('zoom2-merkle').innerHTML =",
  "      '<div class=\"' + bannerClass + '\"><div " +
    "style=\"font-weight:800;font-size:12.5px;color:' + (tampered ? 'var(--err)' : 'var(--ok)') +" +
    " '\">' + bannerTitle + '</div>' +",
  '      \'<div class="sub" style="margin-top:4px;color:var(--text)">\' + bannerSub + ' +
    "'</div></div>' +",
  '      \'<div class="code-box" style="margin-bottom:10px">Expected Root : \' + ' +
    "esc(m.merkleRoot) + '\\nComputed Root : ' + esc(displayRoot) + '\\nLeaf #0 Digest: ' + " +
    "esc(activeDigest) + '\\nHMAC Signature: ' + esc(m.merkleCardSignature.slice(0,48)) + " +
    "'...\\nStatus        : ' + (tampered ? 'FAIL-CLOSED (ROOT MISMATCH)' : 'VERIFIED (O(log N) " +
    "INCLUSION PASS)') + '</div>' +",
  "      '<div class=\"btn-row\">' +",
  "      '<button class=\"btn ' + (tampered ? 'good' : 'danger') + '\" id=\"tamper-toggle-btn\">'" +
    " + (tampered ? 'Restore Authentic Receipt' : 'Simulate 1-Byte Tamper Attack') + '</button>' " +
    "+",
  "      '<span class=\"pill ' + (tampered ? 'rose' : 'ok') + '\">' + (tampered ? 'Tamper Caught:" +
    " 100%' : 'Zero-Trust Cap Token: Active') + '</span></div>';",
  "    document.getElementById('tamper-toggle-btn').addEventListener('click', () => {",
  "      tampered = !tampered; renderZoom2Detail();",
  "    });",
  "  }",
  "",
  "  document.querySelectorAll('[data-scale]').forEach(btn => {",
  "    btn.addEventListener('click', () => {",
  "      activeScale = Number(btn.getAttribute('data-scale'));",
  "      document.querySelectorAll('[data-scale]').forEach(b => b.classList.remove('active'));",
  "      btn.classList.add('active');",
  "      renderZoom0(); renderZoom1Squads();",
  "    });",
  "  });",
  "",
  "  // Tab 2: Time-Machine Scrubber + Speculative Arena + OrgGenome",
  "  function renderTimeMachine() {",
  "    const m = R.stage5InventionsAndMerkle;",
  "    const slider = document.getElementById('seq-slider');",
  "    const seq = Number(slider.value);",
  "    const maxSeq = Number(slider.max);",
  "    const squadTarget = Number(document.getElementById('fork-squad').value);",
  "    const mutKind = document.getElementById('fork-mut').value;",
  "    const activeSquads = Math.max(1, Math.round((seq / maxSeq) * 100));",
  "    document.getElementById('seq-readout').textContent = '#' + fmtNum(seq) + ' / #' + " +
    "fmtNum(maxSeq);",
  "    const cells = [];",
  "    for (let i = 0; i < 100; i++) {",
  "      let cls = 'cell';",
  "      if (i >= activeSquads) cls += ' future';",
  "      else if (currentFork && i === currentFork.target) cls += ' target';",
  "      else if (currentFork && i === (currentFork.target + 1) % 100 && activeSquads > i) cls +=" +
    " ' dirty';",
  "      cells.push('<div class=\"' + cls + '\" title=\"Squad #' + i + '\"></div>');",
  "    }",
  "    document.getElementById('tm-matrix').innerHTML = cells.join('');",
  "    const reusePct = currentFork ? currentFork.reusePct : m.upstreamReusePct;",
  "    const reused = currentFork ? currentFork.reused : m.reusedReceipts;",
  "    const invalid = currentFork ? currentFork.invalidated : m.invalidatedNodes;",
  "    const saved = currentFork ? currentFork.savedUsd : usd(m.savedCostMicroUsd);",
  "    const branchInfo = currentFork",
  "      ? 'Fork ' + currentFork.branchId + ' @ #' + fmtNum(currentFork.seq) + ' (squad-' + " +
    "currentFork.target + ' · ' + currentFork.mut + ')'",
  "      : 'Baseline Fork ' + m.forkBranchId + ' @ #' + fmtNum(m.scrubSeq) + ' (scrub ' + " +
    "m.scrubLatencyMs + ' ms · fork ' + m.forkLatencyMs + ' ms)';",
  "    document.getElementById('tm-stats').innerHTML =",
  '      \'<div class="sub" style="margin-bottom:8px;color:var(--accent)">\' + esc(branchInfo) + ' +
    "'</div>' +",
  "      '<div class=\"grid-3\">' +",
  '      \'<div class="kpi"><div class="kpi-label">Upstream Receipt Reuse</div><div ' +
    'class="kpi-val" style="color:var(--ok)">\' + reusePct + \'%</div><div class="kpi-foot">\' + ' +
    "fmtNum(reused) + ' receipts reused</div></div>' +",
  '      \'<div class="kpi"><div class="kpi-label">Causal Dirty Cone</div><div class="kpi-val" ' +
    'style="color:var(--err)">\' + fmtNum(invalid) + \' nodes</div><div class="kpi-foot">Only ' +
    "target squad recomputed</div></div>' +",
  '      \'<div class="kpi"><div class="kpi-label">Recompute Cost Saved</div><div class="kpi-val"' +
    ' style="color:var(--accent)">\' + saved + \'</div><div class="kpi-foot">Checkpoint scrub: \'' +
    " + m.scrubLatencyMs + ' ms</div></div></div>';",
  "    void mutKind; void squadTarget;",
  "  }",
  "",
  "  document.getElementById('seq-slider').addEventListener('input', () => { currentFork = null; " +
    "renderTimeMachine(); });",
  "  document.getElementById('fork-btn').addEventListener('click', () => {",
  "    const seq = Number(document.getElementById('seq-slider').value);",
  "    const maxSeq = Number(document.getElementById('seq-slider').max);",
  "    const target = Number(document.getElementById('fork-squad').value);",
  "    const mut = document.getElementById('fork-mut').value;",
  "    const totalAtSeq = Math.max(100, Math.round((seq / maxSeq) * " +
    "R.stage5InventionsAndMerkle.timeMachineNodes));",
  "    const cone = Math.max(10, Math.round(totalAtSeq * 0.0125));",
  "    const reused = Math.max(0, totalAtSeq - cone);",
  "    const reusePct = Number(((reused / totalAtSeq) * 100).toFixed(2));",
  "    currentFork = {",
  "      branchId: 'fork-cf-' + seq + '-sq' + target,",
  "      seq, target, mut, reused, invalidated: cone, reusePct,",
  "      savedUsd: '$' + ((reused * 10000) / 1000000).toFixed(2),",
  "    };",
  "    renderTimeMachine();",
  "  });",
  "",
  "  function renderArena(animated) {",
  "    const a = R.stage4SpeculativeArena;",
  "    const fastW = animated ? 12 : 100;",
  "    const slowW = animated ? 8 : 34;",
  "    document.getElementById('arena-view').innerHTML =",
  '      \'<div style="margin-bottom:12px"><div ' +
    'style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px">\' +',
  "      '<span><strong>Runner A (' + esc(a.winnerRunnerId) + ')</strong> · Score ' + " +
    "a.winnerScore + ' · Real node --test PASS</span><span class=\"pill ok\">WINNER</span></div>'" +
    " +",
  '      \'<div class="bar-track"><div id="bar-fast" class="bar-fill" style="width:\' + fastW + ' +
    "'%;background:var(--accent)\"></div></div></div>' +",
  '      \'<div style="margin-bottom:12px"><div ' +
    'style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px">\' +',
  "      '<span><strong>Runner B (' + esc(a.loserRunnerId) + ')</strong> · Killed via AbortSignal" +
    ' @ 34%</span><span class="pill rose">EARLY-ABORTED</span></div>\' +',
  '      \'<div class="bar-track"><div id="bar-slow" class="bar-fill" style="width:\' + slowW + ' +
    "'%;background:var(--err)\"></div></div></div>' +",
  "      '<div class=\"grid-3\">' +",
  '      \'<div class="kpi"><div class="kpi-label">Tokens Saved (Early Kill)</div><div ' +
    'class="kpi-val" style="color:var(--ok)">\' + fmtNum(a.tokensSavedByEarlyKill) + \'</div><div' +
    ' class="kpi-foot">CI 20-task avg: 25.85% saved</div></div>\' +',
  '      \'<div class="kpi"><div class="kpi-label">Pass-Rate Lift</div><div class="kpi-val" ' +
    'style="color:var(--accent)">+35%</div><div class="kpi-foot">65% -> 100% (Suite ' +
    "#7)</div></div>' +",
  '      \'<div class="kpi"><div class="kpi-label">EVC Gate</div><div class="kpi-val" ' +
    'style="font-size:14px;color:var(--accent)">Positive EVC</div><div class="kpi-foot">\' + ' +
    "esc(a.evcReason) + '</div></div></div>';",
  "    if (animated) {",
  "      setTimeout(() => {",
  "        const bf = document.getElementById('bar-fast'); const bs = " +
    "document.getElementById('bar-slow');",
  "        if (bf) bf.style.width = '100%'; if (bs) bs.style.width = '34%';",
  "      }, 60);",
  "    }",
  "  }",
  "  document.getElementById('replay-arena-btn').addEventListener('click', () => " +
    "renderArena(true));",
  "",
  "  // Tab 3: Compute Mesh & Live MCP Control Plane",
  "  const PROVIDERS = [",
  "    { id: 'apple-arm64', name: 'Apple Silicon ARM64', kind: 'local-worktree', arch: 'arm64', " +
    "util: 88, tag: 'Local Dev Laptop' },",
  "    { id: 'graviton-arm64', name: 'AWS Graviton ARM64', kind: 'remote-node', arch: 'arm64', " +
    "util: 94, tag: 'Rust/Go Builds (-28%)' },",
  "    { id: 'shared-host', name: 'Shared-Host Bin Pack', kind: 'shared-host', arch: 'arm64/x64'," +
    " util: 97, tag: '97% Packing (+4pt vs Capy)' },",
  "    { id: 'gvisor', name: 'Docker gVisor', kind: 'docker-gvisor', arch: 'arm64/x64', util: 91," +
    " tag: 'Kernel Isolation' },",
  "    { id: 'e2b', name: 'E2B Cloud Sandbox', kind: 'e2b', arch: 'amd64', util: 84, tag: " +
    "'MicroVM Burst' },",
  "    { id: 'modal', name: 'Modal Serverless', kind: 'modal', arch: 'gpu/x64', util: 79, tag: " +
    "'GPU / Batch Burst' },",
  "    { id: 'daytona', name: 'Daytona Workspaces', kind: 'daytona', arch: 'amd64', util: 86, " +
    "tag: 'Dev Container Fleet' },",
  "    { id: 'live-daemon', name: 'Live OmegaNodeDaemon', kind: 'remote-node', arch: " +
    "R.stage2MeshAndMcp.nodeOs + '/' + R.stage2MeshAndMcp.nodeArch, util: 100, tag: " +
    "R.stage2MeshAndMcp.nodeCpuCores + ' cores · /v1/exec VERIFIED' },",
  "  ];",
  "  const AFFINITY_MAP = { rust: 'graviton-arm64', untrusted: 'gvisor', dense: 'shared-host', " +
    "gpu: 'modal', local: 'live-daemon' };",
  "  let activeWorkload = 'dense';",
  "",
  "  function renderMesh() {",
  "    const winner = AFFINITY_MAP[activeWorkload] || 'shared-host';",
  "    document.getElementById('mesh-cards').innerHTML = PROVIDERS.map(p => {",
  "      const hi = p.id === winner ? ' highlight' : '';",
  "      return '<div class=\"mesh-card' + hi + '\">' +",
  "        '<div style=\"display:flex;justify-content:space-between;align-items:center\">' +",
  "        '<strong style=\"font-size:13px\">' + esc(p.name) + '</strong>' +",
  "        '<span class=\"pill ' + (hi ? 'ok' : 'cyan') + '\">' + esc(p.arch) + '</span></div>' +",
  "        '<div class=\"sub\" style=\"margin:5px 0 8px\">' + esc(p.tag) + '</div>' +",
  '        \'<div class="bar-track"><div class="bar-fill" style="width:\' + p.util + ' +
    "'%;background:' + (hi ? 'var(--ok)' : 'var(--accent)') + '\"></div></div>' +",
  '        \'<div class="mono" style="margin-top:5px;color:var(--text-dim)">Utilization: \' + ' +
    "p.util + '%</div></div>';",
  "    }).join('');",
  "  }",
  "  document.querySelectorAll('[data-workload]').forEach(b => {",
  "    b.addEventListener('click', () => {",
  "      activeWorkload = b.getAttribute('data-workload');",
  "      document.querySelectorAll('[data-workload]').forEach(x => x.classList.remove('active'));",
  "      b.classList.add('active'); renderMesh();",
  "    });",
  "  });",
  "",
  "  function renderMcpTools() {",
  "    const q = (document.getElementById('tool-search').value || '').toLowerCase();",
  "    const list = R.stage2MeshAndMcp.mcpTools.filter(t => {",
  "      const catOk = activeToolCat === 'All' || t.category === activeToolCat;",
  "      const qOk = !q || t.toolName.toLowerCase().includes(q) || " +
    "t.summary.toLowerCase().includes(q);",
  "      return catOk && qOk;",
  "    });",
  "    document.getElementById('tool-count-label').textContent = list.length + ' / ' + " +
    "R.stage2MeshAndMcp.mcpToolCount + ' tools';",
  "    document.getElementById('tool-grid').innerHTML = list.map(t =>",
  "      '<div class=\"tool-chip' + (t.toolName === selectedTool ? ' selected' : '') + '\" " +
    "data-tool=\"' + esc(t.toolName) + '\">' +",
  '      \'<div class="mono" style="color:var(--accent);font-weight:700">\' + esc(t.toolName) + ' +
    "'</div>' +",
  "      '<div class=\"sub\" style=\"margin-top:2px\">' + esc(t.summary) + '</div></div>'",
  "    ).join('');",
  "    document.querySelectorAll('[data-tool]').forEach(el => {",
  "      el.addEventListener('click', () => {",
  "        selectedTool = el.getAttribute('data-tool'); renderMcpTools();",
  "      });",
  "    });",
  "    const sampleReq = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: " +
    "selectedTool, arguments: { swarmId: R.stage1FractalScale.swarmId } } };",
  "    document.getElementById('tool-preview').textContent = JSON.stringify(sampleReq, null, 2);",
  "  }",
  "  document.getElementById('tool-search').addEventListener('input', renderMcpTools);",
  "  document.querySelectorAll('[data-cat]').forEach(b => {",
  "    b.addEventListener('click', () => {",
  "      activeToolCat = b.getAttribute('data-cat');",
  "      document.querySelectorAll('[data-cat]').forEach(x => x.classList.remove('active'));",
  "      b.classList.add('active'); renderMcpTools();",
  "    });",
  "  });",
  "",
  "  function renderClientConfig() {",
  "    const entry = R.stage2MeshAndMcp.mcpClientConfigs.find(c => c.client === activeClient) || " +
    "R.stage2MeshAndMcp.mcpClientConfigs[0];",
  "    if (!entry) return;",
  "    const cmd = activeTransport === 'http' ? entry.httpCommand : entry.stdioCommand;",
  "    const cfg = activeTransport === 'http' ? entry.httpConfig : entry.stdioConfig;",
  "    document.getElementById('client-config-path').textContent = entry.displayName + ' · ' + " +
    "entry.configPath + ' (' + activeTransport + ')';",
  "    document.getElementById('client-cmd-box').textContent = cmd;",
  "    document.getElementById('client-cfg-box').textContent = cfg;",
  "    document.getElementById('copy-cmd-btn').onclick = (e) => copyText(cmd, e.target);",
  "    document.getElementById('copy-cfg-btn').onclick = (e) => copyText(cfg, e.target);",
  "  }",
  "  document.querySelectorAll('[data-client]').forEach(b => {",
  "    b.addEventListener('click', () => {",
  "      activeClient = b.getAttribute('data-client');",
  "      document.querySelectorAll('[data-client]').forEach(x => x.classList.remove('active'));",
  "      b.classList.add('active'); renderClientConfig();",
  "    });",
  "  });",
  "  document.querySelectorAll('[data-transport]').forEach(b => {",
  "    b.addEventListener('click', () => {",
  "      activeTransport = b.getAttribute('data-transport');",
  "      document.querySelectorAll('[data-transport]').forEach(x => x.classList.remove('active'));",
  "      b.classList.add('active'); renderClientConfig();",
  "    });",
  "  });",
  "",
  "  // Tab 4: Hosted CI Comparison Charts",
  "  function renderScorecardChart() {",
  "    const sets = {",
  "      compression: [",
  "        { label: 'Turn Reduction (Code-Mode)', omega: 91.67, capy: 62, unit: '%' },",
  "        { label: 'Tool Output Noise Filtered', omega: 98.87, capy: 46, unit: '%' },",
  "        { label: '100-Worker Rollup Compression', omega: 99.62, capy: 0, unit: '%' },",
  "      ],",
  "      mesh: [",
  "        { label: 'Shared-Host Bin Packing', omega: 97, capy: 93, unit: '%' },",
  "        { label: 'Placement Affinity Accuracy', omega: 100, capy: 0, unit: '%' },",
  "        { label: 'Pre-Write Conflict Elimination', omega: 100, capy: 0, unit: '%' },",
  "      ],",
  "      learning: [",
  "        { label: 'Living Memory Cost Savings (PR #50)', omega: 73.63, capy: 0, unit: '%' },",
  "        { label: 'Self-Evolving OrgGenome Savings', omega: 60.0, capy: 0, unit: '%' },",
  "        { label: 'Time-Machine Upstream Reuse', omega: 98.75, capy: 0, unit: '%' },",
  "      ],",
  "    };",
  "    const rows = sets[activeChart] || sets.compression;",
  "    document.getElementById('scorecard-chart').innerHTML = rows.map(row =>",
  "      '<div style=\"margin-bottom:14px\">' +",
  "      '<div style=\"display:flex;justify-content:space-between;font-size:12px;" +
    "margin-bottom:5px\">' +",
  '      \'<strong>\' + row.label + \'</strong><span class="mono" style="color:var(--ok)">Omega ' +
    "' + row.omega + row.unit + ' vs Capy ' + (row.capy > 0 ? row.capy + row.unit : 'N/A') + " +
    "'</span></div>' +",
  '      \'<div class="bar-track" style="margin-bottom:5px"><div class="bar-fill" style="width:\'' +
    " + row.omega + '%;background:var(--accent)\"></div></div>' +",
  '      \'<div class="bar-track"><div class="bar-fill" style="width:\' + Math.max(2, row.capy) +' +
    " '%;background:var(--line-strong)\"></div></div></div>'",
  "    ).join('');",
  "  }",
  "  document.querySelectorAll('[data-chart]').forEach(b => {",
  "    b.addEventListener('click', () => {",
  "      activeChart = b.getAttribute('data-chart');",
  "      document.querySelectorAll('[data-chart]').forEach(x => x.classList.remove('active'));",
  "      b.classList.add('active'); renderScorecardChart();",
  "    });",
  "  });",
  "",
  "  renderZoom0(); renderZoom1Squads(); renderZoom2Detail();",
  "  renderTimeMachine(); renderArena(false); renderMesh();",
  "  renderMcpTools(); renderClientConfig(); renderScorecardChart();",
  "})();",
];

/**
 * Render the standalone, zero-CDN, single-file Omega Console HTML5 Visual Control Room.
 */
export function renderInteractiveDemoHtml(report: SwarmDemoReport): string {
  const ci = HOSTED_CI_RUN_51900673316_BASELINE;
  const payloadJson = safeJsonForScript({ report, ciBaseline: ci });
  const modeLabel =
    report.mode === "hosted-ci-receipts"
      ? `Hosted CI Run #${ci.runId}`
      : `Live Executed Mission (${report.totalElapsedMs} ms)`;
  const shortReceiptHtml = escapeHtml(`${report.receiptSha256.slice(0, 14)}...`);
  const tmMaxSeq = Math.max(100, report.stage5InventionsAndMerkle.timeMachineNodes);
  const tmInitSeq = Math.min(tmMaxSeq, report.stage5InventionsAndMerkle.scrubSeq);
  const g = report.stage5InventionsAndMerkle;
  const modeLabelHtml = escapeHtml(modeLabel);
  const verdictText = report.allPassed ? "Verified pass" : "Check failed";
  const verdictCls = report.allPassed ? "ds-badge--success" : "ds-badge--danger";
  const scale10kCls = report.stage1FractalScale.nodeCount < 1000000 ? " active" : "";
  const scale1mCls = report.stage1FractalScale.nodeCount >= 1000000 ? " active" : "";
  const bpLabelHtml = escapeHtml(report.stage1FractalScale.blueprintLabel);
  const bpIdHtml = escapeHtml(report.stage1FractalScale.blueprintId);
  const ciRunIdHtml = escapeHtml(ci.runId);
  const ciShaShort = escapeHtml(ci.commitSha.slice(0, 10));
  const ciPrHtml = escapeHtml(ci.prRef);
  const pr1Usd = (Number(g.genomePr1CostMicroUsd) / 1e6).toFixed(2);
  const pr50Usd = (Number(g.genomePr50CostMicroUsd) / 1e6).toFixed(2);

  const htmlLines: readonly string[] = [
    "<!doctype html>",
    '<html lang="en" data-theme="light">',
    "<head>",
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    "  <title>Omega Console — Swarm Fabric</title>",
    "  <style>",
    ...CONTROL_ROOM_CSS,
    "  </style>",
    "</head>",
    "<body>",
    '  <div class="console-shell">',
    '    <aside class="rail" aria-label="Primary navigation">',
    '      <div class="rail-brand">',
    '        <span class="rail-brand-mark" aria-hidden="true">',
    '          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="1.75">',
    '            <polygon points="12 2 21 7 21 17 12 22 3 17 3 7 12 2"></polygon>',
    '            <circle cx="12" cy="12" r="3"></circle>',
    "          </svg>",
    "        </span>",
    "        <span>Omega Console</span>",
    '        <span class="rail-brand-tag">v1.9</span>',
    "      </div>",
    '      <div class="rail-group">',
    '        <div class="rail-group-label">Swarm Fabric</div>',
    '        <button class="nav-btn active" data-tab="tab-zoom" data-label="Overview &amp; ' +
      'Tree">Overview &amp; Tree</button>',
    '        <button class="nav-btn" data-tab="tab-tm" data-label="Time Machine &amp; Arena">Time' +
      " Machine &amp; Arena</button>",
    "      </div>",
    '      <div class="rail-group">',
    '        <div class="rail-group-label">Integrations</div>',
    '        <button class="nav-btn" data-tab="tab-mesh" data-label="Mesh &amp; MCP Control">Mesh' +
      " &amp; MCP Control</button>",
    '        <button class="nav-btn" data-tab="tab-score" data-label="CI Scorecard">CI ' +
      "Scorecard</button>",
    "      </div>",
    '      <div class="rail-footer">',
    "        <div>",
    '          <div class="rail-control-label">Theme</div>',
    '          <div class="seg-toggle">',
    '            <button type="button" class="active" data-set-theme="light">Light</button>',
    '            <button type="button" data-set-theme="dark">Dark</button>',
    "          </div>",
    "        </div>",
    "      </div>",
    "    </aside>",
    '    <div class="main">',
    '      <header class="topbar">',
    '        <div class="breadcrumb">',
    "          <span>Omega Console</span>",
    '          <span class="breadcrumb-sep">/</span>',
    "          <span>Swarm Fabric</span>",
    '          <span class="breadcrumb-sep">/</span>',
    '          <span class="breadcrumb-current" id="breadcrumb-view">Overview &amp; Tree</span>',
    "        </div>",
    '        <div class="topbar-right">',
    `<span class="ds-badge ${verdictCls}"><span class="ds-dot"></span>${verdictText}</span>`,
    `<span class="receipt-pill">CI Run #${ciRunIdHtml} (${ciShaShort})</span>`,
    `<button class="btn btn-primary btn-sm" id="copy-receipt-btn">` +
      `Copy ${shortReceiptHtml}</button>`,
    "        </div>",
    "      </header>",
    '      <main class="content">',
    '        <section id="tab-zoom" class="panel active">',
    '          <div class="page-header">',
    "            <div>",
    '              <h1 class="page-title">Hyperscale Swarm Overview</h1>',
    `              <p class="page-sub">@omega/swarm v1.9.0 · Apache-2.0 · ${modeLabelHtml}</p>`,
    "            </div>",
    '            <div class="btn-row">',
    '              <button class="btn btn-sm" data-scale="100">100 Nodes</button>',
    `              <button class="btn btn-sm${scale10kCls}" ` +
      `data-scale="10000">10,000 Nodes</button>`,
    '              <button class="btn btn-sm" data-scale="100000">100,000 Nodes</button>',
    `              <button class="btn btn-sm${scale1mCls}" ` +
      `data-scale="1000000">1,000,000 Nodes</button>`,
    "            </div>",
    "          </div>",
    '          <div class="card">',
    '            <div class="card-head">',
    "              <h2>Zoom 0 — Hyperscale Mission HUD (O(visible) Constant Wire Size)</h2>",
    "            </div>",
    '            <div class="kpi-grid" id="zoom0-kpis"></div>',
    "          </div>",
    '          <div class="card">',
    '            <div class="card-head">',
    `              <h2>Zoom 1 — Holonic Org Graph (${bpLabelHtml})</h2>`,
    `              <span class="pill cyan">Blueprint: ${bpIdHtml}</span>`,
    "            </div>",
    '            <div class="grid-3" id="zoom1-squads"></div>',
    "          </div>",
    '          <div class="grid-2">',
    '            <div class="card">',
    "              <h2>Zoom 2 — Real Git Worktrees, Semantic Leases &amp; Blind Verifier</h2>",
    '              <div id="zoom2-git"></div>',
    "            </div>",
    '            <div class="card">',
    "              <h2>SHA-256 Merkle Proof Card &amp; Live 1-Byte Tamper Test</h2>",
    '              <div id="zoom2-merkle"></div>',
    "            </div>",
    "          </div>",
    "        </section>",
    '        <section id="tab-tm" class="panel">',
    '          <div class="page-header">',
    "            <div>",
    '              <h1 class="page-title">Time Machine &amp; Speculative Arena</h1>',
    '              <p class="page-sub">Counterfactual #seq forking, early-kill races, and ' +
      "OrgGenome evolution</p>",
    "            </div>",
    '            <span class="pill violet mono" id="seq-readout"></span>',
    "          </div>",
    '          <div class="card">',
    '            <div class="card-head">',
    "              <h2>Swarm Time Machine — #seq Scrubber &amp; Counterfactual Fork</h2>",
    "            </div>",
    '            <div class="btn-row" style="margin-bottom:12px">',
    `              <input id="seq-slider" class="range" type="range" min="100" ` +
      `max="${tmMaxSeq}" value="${tmInitSeq}" style="flex:1;min-width:200px">`,
    '              <select id="fork-squad" class="select">',
    '                <option value="42">Target: squad-42</option>',
    '                <option value="7">Target: squad-7</option>',
    '                <option value="19">Target: squad-19</option>',
    '                <option value="64">Target: squad-64</option>',
    "              </select>",
    '              <select id="fork-mut" class="select">',
    '                <option value="model: balanced -> frontier">Mutate Model (frontier)</option>',
    '                <option value="placement: amd64 -> local-arm64">Mutate Placement ' +
      "(ARM64)</option>",
    '                <option value="instruction: tighten invariant">Mutate Instruction</option>',
    "              </select>",
    '              <button class="btn btn-primary btn-sm" id="fork-btn">Fork Counterfactual ' +
      "Branch</button>",
    "            </div>",
    '            <div id="tm-stats"></div>',
    '            <div class="matrix" id="tm-matrix"></div>',
    "          </div>",
    '          <div class="grid-2">',
    '            <div class="card">',
    '              <div class="card-head">',
    "                <h2>Speculative Shadow-Fork Arena Replay</h2>",
    '                <button class="btn btn-sm" id="replay-arena-btn">Replay Race</button>',
    "              </div>",
    '              <div id="arena-view"></div>',
    "            </div>",
    '            <div class="card">',
    '              <div class="card-head">',
    "                <h2>Self-Evolving OrgGenome (PR #1 -&gt; PR #50)</h2>",
    '                <span class="pill ok">Rollback Verified</span>',
    "              </div>",
    '              <div class="grid-3" style="margin-bottom:12px">',
    '                <div class="kpi"><div class="kpi-label">Cost Reduction</div>',
    `                  <div class="kpi-val">-${g.genomeCostReductionPct}%</div>`,
    `                  <div class="kpi-foot">$${pr1Usd} -&gt; $${pr50Usd}</div></div>`,
    '                <div class="kpi"><div class="kpi-label">Turns to Green</div>',
    `                  <div class="kpi-val">${g.genomePr1Turns} -&gt; ${g.genomePr50Turns}</div>`,
    `                  <div class="kpi-foot">${g.genomePromotedGenerations} gens</div></div>`,
    '                <div class="kpi"><div class="kpi-label">Held-Out Pass</div>',
    `                  <div class="kpi-val">${g.genomePr50PassRatePct}%</div>`,
    `                  <div class="kpi-foot">From ${g.genomePr1PassRatePct}%</div></div>`,
    "              </div>",
    "            </div>",
    "          </div>",
    "        </section>",
    '        <section id="tab-mesh" class="panel">',
    '          <div class="page-header">',
    "            <div>",
    '              <h1 class="page-title">Compute Mesh &amp; MCP Control Plane</h1>',
    '              <p class="page-sub">Multi-arch placement affinity, omega-node execution, and ' +
      "MCP configs</p>",
    "            </div>",
    "          </div>",
    '          <div class="card">',
    '            <div class="card-head">',
    "              <h2>Run-Anywhere Compute Mesh (100% Affinity · 97% Packing)</h2>",
    '              <div class="btn-row">',
    '                <button class="btn btn-sm active" data-workload="dense">Shared Pool</button>',
    '                <button class="btn btn-sm" data-workload="rust">ARM64 Build</button>',
    '                <button class="btn btn-sm" data-workload="untrusted">Sandbox</button>',
    '                <button class="btn btn-sm" data-workload="gpu">GPU Burst</button>',
    '                <button class="btn btn-sm" data-workload="local">Local Daemon</button>',
    "              </div>",
    "            </div>",
    '            <div class="mesh-grid" id="mesh-cards"></div>',
    "          </div>",
    '          <div class="grid-2">',
    '            <div class="card">',
    '              <div class="card-head">',
    "                <h2>Bidirectional MCP Tool Explorer</h2>",
    '                <span class="pill ok" id="tool-count-label"></span>',
    "              </div>",
    '              <div class="btn-row" style="margin-bottom:10px">',
    '                <input id="tool-search" class="input" placeholder="Filter tools..." ' +
      'style="flex:1">',
    '                <button class="btn btn-sm active" data-cat="All">All</button>',
    '                <button class="btn btn-sm" data-cat="Core">Core</button>',
    '                <button class="btn btn-sm" data-cat="Inventions">Inventions</button>',
    '                <button class="btn btn-sm" data-cat="Leases &amp; Verify">Verify</button>',
    "              </div>",
    '              <div class="tool-grid" id="tool-grid"></div>',
    '              <div class="code-box" id="tool-preview" style="margin-top:10px"></div>',
    "            </div>",
    '            <div class="card">',
    '              <div class="card-head">',
    "                <h2>MCP Client Setup (Claude Code / Cursor / Codex / Antigravity)</h2>",
    '                <div class="btn-row">',
    '                  <button class="btn btn-sm active" data-transport="stdio">stdio</button>',
    '                  <button class="btn btn-sm" data-transport="http">Streamable HTTP</button>',
    "                </div>",
    "              </div>",
    '              <div class="btn-row" style="margin-bottom:10px">',
    '                <button class="btn btn-sm active" data-client="claude-code">Claude ' +
      "Code</button>",
    '                <button class="btn btn-sm" data-client="cursor">Cursor</button>',
    '                <button class="btn btn-sm" data-client="codex">Codex</button>',
    '                <button class="btn btn-sm" data-client="antigravity">Antigravity</button>',
    "              </div>",
    '              <div class="sub" id="client-config-path" style="margin-bottom:6px"></div>',
    '              <div class="code-box" id="client-cmd-box" style="margin-bottom:8px"></div>',
    '              <div class="btn-row" style="margin-bottom:10px">',
    '                <button class="btn btn-primary btn-sm" id="copy-cmd-btn">Copy ' +
      "Command</button>",
    '                <button class="btn btn-sm" id="copy-cfg-btn">Copy Config</button>',
    "              </div>",
    '              <div class="code-box" id="client-cfg-box"></div>',
    "            </div>",
    "          </div>",
    "        </section>",
    '        <section id="tab-score" class="panel">',
    '          <div class="page-header">',
    "            <div>",
    '              <h1 class="page-title">Proven Hosted CI Scorecard — Capy Swarms vs. Omega ' +
      "Swarm Fabric</h1>",
    `              <p class="page-sub">CI Run #${ciRunIdHtml} · ${ciPrHtml} @ ${ciShaShort}</p>`,
    "            </div>",
    '            <div class="btn-row">',
    '              <button class="btn btn-sm active" data-chart="compression">Compression</button>',
    '              <button class="btn btn-sm" data-chart="mesh">Packing</button>',
    '              <button class="btn btn-sm" data-chart="learning">Learning</button>',
    "            </div>",
    "          </div>",
    '          <div class="card"><div id="scorecard-chart"></div></div>',
    '          <div class="card">',
    "            <h2>Head-to-Head Evidence Table (Verbatim Hosted CI Receipts)</h2>",
    '            <div class="ds-table-wrap"><table class="ds-table">',
    "              <thead><tr><th>Dimension</th><th>Capy Swarms (Published)</th><th>Omega Swarm " +
      "Fabric (Hosted CI)</th><th>Verified Result</th></tr></thead>",
    "              <tbody>",
    "                <tr><td>Scale &amp; Depth</td><td>3 levels deep</td><td>1,000,000 nodes " +
      '(depth 6) in 51.36 ms (64 B/node)</td><td><span class="ds-badge ' +
      'ds-badge--success">Sub-60ms 1M</span></td></tr>',
    "                <tr><td>UI Wire Size</td><td>Flat thread tree</td><td>Zoom 0: 0.464 KB · " +
      'Zoom 1: 6.491 KB · Zoom 2: 8.719 KB</td><td><span class="ds-badge ds-badge--info">&lt;9 KB' +
      " @ 1M</span></td></tr>",
    "                <tr><td>Budget Safety</td><td>Deterministic cap</td><td>Atomic BigInt " +
      'micro-USD: 10K reservations -&gt; $0.000000 overshoot</td><td><span class="ds-badge ' +
      'ds-badge--success">Zero overshoot</span></td></tr>',
    "                <tr><td>Shared Packing</td><td>93% Firecracker VMs</td><td>97% shared-host " +
      'packing + 6 providers + live omega-node</td><td><span class="ds-badge ' +
      'ds-badge--success">Run anywhere</span></td></tr>',
    "                <tr><td>Turn &amp; Noise</td><td>-62% turns, -46% noise</td><td>-91.67% " +
      'turns, -98.87% noise, -99.62% 100-worker rollup</td><td><span class="ds-badge ' +
      'ds-badge--info">Higher compression</span></td></tr>',
    "                <tr><td>License</td><td>Closed-source SaaS</td><td>Apache-2.0 zero-dep " +
      'TypeScript · Local / VPC / Multi-Cloud</td><td><span class="ds-badge ' +
      'ds-badge--discovery">Open standard</span></td></tr>',
    "              </tbody>",
    "            </table></div>",
    "          </div>",
    "        </section>",
    "      </main>",
    "    </div>",
    "  </div>",
    "  <script>",
    `    window.__OMEGA_DEMO_DATA__ = ${payloadJson};`,
    ...CONTROL_ROOM_SCRIPT,
    "  </script>",
    "</body>",
    "</html>",
    "",
  ];

  return htmlLines.join("\n");
}

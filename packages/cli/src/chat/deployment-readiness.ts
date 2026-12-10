export type OmegaChatDeploymentGateId = "REL1" | "REL2" | "REL3" | "REL4" | "REL5" | "REL6";
export type OmegaChatDeploymentGateStatus = "ready" | "partial" | "needs-action";

export interface OmegaChatDeploymentReadinessInput {
  readonly featureProofMatrix: {
    readonly status: "ready" | "needs-action";
    readonly totals: {
      readonly components: number;
      readonly ready: number;
      readonly available: number;
      readonly needsAction: number;
    };
  };
  readonly slashCommandCoverage: {
    readonly status: "ready" | "needs-action";
    readonly commandRegistration: {
      readonly missing: number;
      readonly missingCommands: readonly string[];
    };
    readonly focusedTests: {
      readonly needsActionComponents: number;
    };
    readonly modelBackedReceiptValidation: {
      readonly status: "ready" | "needs-action";
      readonly commands: number;
      readonly scenarios: number;
      readonly missingProtocols: readonly string[];
    };
    readonly coverage: {
      readonly releaseReady: boolean;
      readonly receiptValidationReady: boolean;
    };
  };
}

export interface OmegaChatDeploymentGate {
  readonly id: OmegaChatDeploymentGateId;
  readonly label: string;
  readonly status: OmegaChatDeploymentGateStatus;
  readonly requirement: string;
  readonly evidence: readonly string[];
  readonly missing: readonly string[];
  readonly command: string;
  readonly next: readonly string[];
}

export interface OmegaChatDeploymentReadinessReceipt {
  readonly protocol: "omega-chat-deployment-readiness/v0";
  readonly releaseGate: "phase-16-deployment-readiness";
  readonly status: "ready" | "needs-action";
  readonly summary: string;
  readonly totals: {
    readonly gates: number;
    readonly ready: number;
    readonly partial: number;
    readonly needsAction: number;
  };
  readonly gates: readonly OmegaChatDeploymentGate[];
  readonly screenshotScenes: readonly string[];
  readonly next: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly startsOAuth: false;
    readonly opensBrowser: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export const OMEGA_CHAT_DEPLOYMENT_SCREENSHOT_SCENES = [
  "onboarding setup wizard",
  "provider/model setup",
  "slash menu and command preview",
  "slash argument picker",
  "task-tree organism run",
  "society/elastic execution",
  "memory search and learning controls",
  "connector setup and failure guidance",
  "approval/diff review",
  "error recovery",
  "first successful real task"
] as const;

export function buildOmegaChatDeploymentReadiness(
  input: OmegaChatDeploymentReadinessInput
): OmegaChatDeploymentReadinessReceipt {
  const rel1Missing = [
    ...(input.featureProofMatrix.status === "ready" ? [] : [`${input.featureProofMatrix.totals.needsAction} M-1 feature proof row(s) still need action`]),
    "extend the proof matrix beyond M-1 components to every shipped TUI, classic-chat, tool, connector, setup, memory, society, task-tree, and safety feature",
    "attach live smoke evidence and screenshots to each release-ready feature"
  ];
  const rel2Missing = [
    ...(input.slashCommandCoverage.coverage.releaseReady ? [] : [
      `${input.slashCommandCoverage.commandRegistration.missing} slash command registration gap(s)`,
      `${input.slashCommandCoverage.focusedTests.needsActionComponents} focused-test component gap(s)`,
      ...input.slashCommandCoverage.modelBackedReceiptValidation.missingProtocols.map((protocol) => `missing model-backed receipt protocol ${protocol}`)
    ]),
    "expand generated coverage to every supported subcommand mode",
    "attach live/user-facing screenshot evidence for command discovery and common slash flows"
  ];
  const rel3Missing = [
    "real connector install/setup/list/connect/disconnect smoke evidence",
    "WhatsApp Business/Cloud or gateway path with safe credential flow",
    "connector screenshots for success and failure guidance"
  ];
  const rel4Missing = [
    "desktop-width terminal screenshots for the required release scenes",
    "mobile/narrow-width terminal screenshots for the required release scenes",
    "release packet manifest that maps each screenshot to a feature/gate"
  ];
  const rel5Missing = [
    "fresh-machine install command or package flow",
    "first launch and setup wizard verification outside this repo checkout",
    "omega doctor, update, uninstall, and cleanup proof"
  ];
  const rel6Missing = [
    "clean environment rehearsal from install through first real organism task",
    "at least one real connector live smoke during rehearsal",
    "recorded pass/fail handoff packet with screenshots and receipts"
  ];
  const gates: readonly OmegaChatDeploymentGate[] = [
    {
      id: "REL1",
      label: "Full feature proof matrix",
      status: input.featureProofMatrix.totals.components > 0 ? "partial" : "needs-action",
      requirement: "inventory and prove every shipped Chat OS feature before release",
      evidence: [
        `/release matrix --json exposes ${input.featureProofMatrix.totals.components} M-1 component proof row(s)`,
        `${input.featureProofMatrix.totals.ready} ready, ${input.featureProofMatrix.totals.available} available, ${input.featureProofMatrix.totals.needsAction} needs action`
      ],
      missing: rel1Missing,
      command: "/release matrix --json",
      next: ["/release matrix --json", "/components --json", "/commands --all --json"]
    },
    {
      id: "REL2",
      label: "Every slash command tested",
      status: input.slashCommandCoverage.coverage.releaseReady ? "partial" : "needs-action",
      requirement: "exhaustive command, argument, receipt, and user-facing slash coverage",
      evidence: [
        `/commands --all --json model-backed receipt validation covers ${input.slashCommandCoverage.modelBackedReceiptValidation.commands} command(s) and ${input.slashCommandCoverage.modelBackedReceiptValidation.scenarios} scenario(s)`,
        `registration gaps: ${input.slashCommandCoverage.commandRegistration.missing}`,
        `receipt validation: ${input.slashCommandCoverage.modelBackedReceiptValidation.status}`
      ],
      missing: rel2Missing,
      command: "/commands --all --json",
      next: ["/commands --all --json", "/release --json"]
    },
    {
      id: "REL3",
      label: "Connector live proofs",
      status: "needs-action",
      requirement: "prove real setup and smoke tests for messaging/work app connectors",
      evidence: ["/platforms --json and /connect --json expose safe connector posture"],
      missing: rel3Missing,
      command: "/connect --json",
      next: ["/connect --json", "/platforms --json", "/platforms --parity --json"]
    },
    {
      id: "REL4",
      label: "Screenshot evidence pack",
      status: "needs-action",
      requirement: "prove the actual user experience with release screenshots",
      evidence: [`expected screenshot scenes: ${OMEGA_CHAT_DEPLOYMENT_SCREENSHOT_SCENES.length}`],
      missing: rel4Missing,
      command: "/dogfood --json",
      next: ["/dogfood --json", "/release package --json", "/release package-proof --json"]
    },
    {
      id: "REL5",
      label: "Claude Code-style installable",
      status: "needs-action",
      requirement: "verify a fresh-machine install path a real user can follow",
      evidence: ["omega doctor and omega update exist as CLI lifecycle surfaces"],
      missing: rel5Missing,
      command: "omega doctor --json",
      next: ["omega doctor --json", "omega update --check", "/setup next --json"]
    },
    {
      id: "REL6",
      label: "Real-user release rehearsal",
      status: "needs-action",
      requirement: "run a clean-profile dogfood from install through organism execution and handoff",
      evidence: ["/dogfood --json defines the manual real-provider TTY gate"],
      missing: rel6Missing,
      command: "/dogfood --json",
      next: ["/dogfood --json", "/release package-evidence --json", "/handoff --json"]
    }
  ];
  const totals = {
    gates: gates.length,
    ready: gates.filter((gate) => gate.status === "ready").length,
    partial: gates.filter((gate) => gate.status === "partial").length,
    needsAction: gates.filter((gate) => gate.status === "needs-action").length
  };
  const status = totals.needsAction === 0 && totals.partial === 0 ? "ready" : "needs-action";
  const next = dedupe(gates.filter((gate) => gate.status !== "ready").flatMap((gate) => gate.next)).slice(0, 12);
  return {
    protocol: "omega-chat-deployment-readiness/v0",
    releaseGate: "phase-16-deployment-readiness",
    status,
    summary: status === "ready"
      ? "All deployment readiness gates are ready."
      : `${totals.partial} deployment gate(s) have partial proof and ${totals.needsAction} still need action before real-user release.`,
    totals,
    gates,
    screenshotScenes: OMEGA_CHAT_DEPLOYMENT_SCREENSHOT_SCENES,
    next,
    safety: {
      receiptOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      startsOAuth: false,
      opensBrowser: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

export function formatOmegaChatDeploymentReadinessLine(
  receipt: OmegaChatDeploymentReadinessReceipt
): string {
  return `${receipt.status} | ${receipt.totals.ready}/${receipt.totals.gates} ready | ${receipt.totals.partial} partial | ${receipt.totals.needsAction} needs action | next ${receipt.next[0] ?? "none"}`;
}

export function formatOmegaChatDeploymentReadiness(
  receipt: OmegaChatDeploymentReadinessReceipt,
  json: boolean
): string {
  if (json) {
    return `${JSON.stringify({ deploymentReadiness: receipt })}\n`;
  }
  const gateRows = receipt.gates.map((gate) => {
    const missing = gate.missing.length > 0 ? ` | missing ${gate.missing.length}` : "";
    return `      ${gate.id.padEnd(4)} ${gate.status.padEnd(12)} ${gate.command}${missing}`;
  });
  return [
    "",
    "  Phase 16 deployment readiness:",
    `    receipt        ${receipt.protocol}`,
    `    status         ${formatOmegaChatDeploymentReadinessLine(receipt)}`,
    `    summary        ${receipt.summary}`,
    `    screenshots    ${receipt.screenshotScenes.length} required scene(s)`,
    "    gates:",
    ...gateRows,
    `    next           ${receipt.next.join(" -> ")}`,
    "    safety        receipt only | no command execution | no writes | no server start | no OAuth | no browser | no secret reads | no live network | no model turn",
    ""
  ].join("\n");
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)];
}

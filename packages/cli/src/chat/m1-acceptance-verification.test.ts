import { describe, expect, it } from "vitest";
import {
  CHAT_M1_OPERATIONAL_BRIDGE_COMMAND_ONLY_INSPECTION_COMMANDS,
  CHAT_M1_TEAM_SOCIETY_FILE_BACKED_INSPECTION_EXAMPLES,
  CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS,
  CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS,
  M1_ACCEPTANCE_READINESS_VERIFICATION,
  M1_ACCEPTANCE_WORKFLOW_VERIFICATION
} from "./m1-acceptance-verification.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import { CHAT_SETUP_COMMAND_REFERENCE } from "./setup-wizard.js";

const setupDryRunCommand = "/setup plan --answers <answers.json> --json";
const setupApplyCommand = "/setup apply --answers <answers.json> --yes --json";
const handoffPackageCommandsText = CHAT_MANUAL_HANDOFF_COMMANDS.join(", ");
const handoffPackageCommandsGrammarText = `${CHAT_MANUAL_HANDOFF_COMMANDS.slice(0, -1).join(", ")}, and ${CHAT_MANUAL_HANDOFF_COMMANDS[CHAT_MANUAL_HANDOFF_COMMANDS.length - 1]}`;

describe("M1 acceptance setup verification contract", () => {
  it("keeps tool/MCP command-only inspection coverage aligned with command discovery", () => {
    expect(CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS).toEqual([
      "/platforms --json",
      "/platforms --parity --json",
      "/mcp --json",
      "/mcp list --json",
      "/resources --json",
      "/prompts --json",
      "/prompts registry --json",
      "/apps --json",
      "/plugins --json",
      "/skills --json",
      "/hooks --json",
      "/ide --json"
    ]);
    expect(CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS.every((command) => {
      return !/\s--(?:live|probe)(?:\s|$)/.test(command);
    })).toBe(true);

    const inspectVerification = M1_ACCEPTANCE_READINESS_VERIFICATION["inspect-organs"];
    expect(inspectVerification.evidenceCommands).toEqual(expect.arrayContaining([
      ...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS
    ]));
    expect(inspectVerification.expectedEvidence).toContain(
      "tool/MCP/platform inspection receipts for /platforms, /platforms --parity, /mcp, /mcp list, /resources, /prompts, /prompts registry, /apps, /plugins, /skills, /hooks, and /ide default to command-only/no-live-probe evidence"
    );
    expect(inspectVerification.passCriteria).toContain(
      "default tool/MCP/platform inspection does not live-probe; MCP resource/prompt reads require explicit --live or --probe"
    );
    expect(M1_ACCEPTANCE_WORKFLOW_VERIFICATION["inspect-organs"]).toBe(inspectVerification);
  });

  it("keeps read-only bridge inspection coverage in the M1 proof contract", () => {
    expect(CHAT_M1_OPERATIONAL_BRIDGE_COMMAND_ONLY_INSPECTION_COMMANDS).toEqual([
      "/permissions queue --json",
      "/permissions grants --json",
      "/memory search chat --json",
      "/memory conflicts --json",
      "/memory conflict policy --json",
      "/realtime list --json"
    ]);
    expect(CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS).toEqual([
      "/society plan --json",
      "/society form --goal verify chat release --json",
      "/society optimize --json",
      "/society schedule-plan --json"
    ]);
    expect(CHAT_M1_TEAM_SOCIETY_FILE_BACKED_INSPECTION_EXAMPLES).toEqual([
      "/society form --goal <text> --roster <roster.json> [--roles <roles.json>] --json",
      "/society optimize --fitness <fitness.json> [--current <allocation.json>] --json"
    ]);
    expect(M1_ACCEPTANCE_READINESS_VERIFICATION["inspect-organs"].evidenceCommands).toContain(
      "/pr-comments --json"
    );
    expect(M1_ACCEPTANCE_READINESS_VERIFICATION["inspect-organs"].expectedEvidence).toContain(
      "PR comment inspection exposes typed GitHub review/check/diff recipes without running shell or network commands"
    );
    expect(M1_ACCEPTANCE_READINESS_VERIFICATION["inspect-organs"].evidenceCommands).toEqual(expect.arrayContaining([
      ...CHAT_M1_OPERATIONAL_BRIDGE_COMMAND_ONLY_INSPECTION_COMMANDS
    ]));
    expect(M1_ACCEPTANCE_READINESS_VERIFICATION["safe-team-lane"].evidenceCommands).toEqual(expect.arrayContaining([
      ...CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS,
      ...CHAT_M1_TEAM_SOCIETY_FILE_BACKED_INSPECTION_EXAMPLES
    ]));
  });

  it("uses setup proof commands plus dry-run/apply receipts and aliases workflow bootstrap", () => {
    const setupVerification = M1_ACCEPTANCE_READINESS_VERIFICATION["setup-dry-run-apply"];

    expect(setupVerification.evidenceCommands).toEqual([
      ...CHAT_SETUP_COMMAND_REFERENCE.proofCommands,
      setupDryRunCommand,
      setupApplyCommand
    ]);
    expect(M1_ACCEPTANCE_WORKFLOW_VERIFICATION.bootstrap).toBe(setupVerification);
  });

  it("names the release handoff package as required handoff evidence", () => {
    const handoffVerification = M1_ACCEPTANCE_READINESS_VERIFICATION.handoff;

    expect(handoffVerification.evidenceCommands).toEqual(expect.arrayContaining([
      "/copy-context --json",
      "/release run --json",
      "/release evidence --json",
      "/release package --json",
      "/handoff --json",
      "/sessions --json"
    ]));
    expect(handoffVerification.expectedEvidence).toContain("omega-chat-m1-release-run/v0 persists an omega-chat-m1-release-run-artifact/v0 workspace artifact");
    expect(handoffVerification.expectedEvidence).toContain("omega-chat-m1-release-run-artifact-inspection/v0 inspects persisted release-run artifacts without raw child output");
    expect(handoffVerification.expectedEvidence).toContain("omega-chat-m1-release-package/v0 reports release package status over release gates, persisted evidence, candidate status, and handoff package commands");
    expect(handoffVerification.expectedEvidence).toContain(`omega-chat-m1-release-handoff-package/v0 at release.handoffPackage lists first-release packageCommands: ${handoffPackageCommandsText}`);
    expect(handoffVerification.passCriteria).toContain("release run persists a deterministic artifact and release evidence inspects it without rerunning commands");
    expect(handoffVerification.passCriteria).toContain("release package verdict is available after persisted run evidence and before final handoff packaging");
    expect(handoffVerification.passCriteria).toContain(`release.handoffPackage names ${handoffPackageCommandsGrammarText} as first-release acceptance proof commands`);
    expect(M1_ACCEPTANCE_WORKFLOW_VERIFICATION.handoff).toBe(handoffVerification);
  });
});

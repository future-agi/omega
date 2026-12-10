import { describe, expect, it } from "vitest";
import { buildCommandCenterSummary, CHAT_COMMAND_CENTER_PRIMARY_PATH, CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS } from "./command-center.js";
import { CHAT_FRAMEWORK_ORGAN_COMMANDS } from "./framework-organs.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";

describe("chat command center", () => {
  it("keeps the release-first path local, command-only, and backend-hidden by default", () => {
    const summary = buildCommandCenterSummary("/commands --json");

    expect(summary).toEqual(expect.objectContaining({
      protocol: "omega-chat-command-center/v0",
      sourceCommand: "/commands --json",
      status: "release-first",
      nextCommand: "/instructions --json",
      releaseV1NextCommands: CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS,
      primaryPath: CHAT_COMMAND_CENTER_PRIMARY_PATH,
      componentAuditCommands: CHAT_FRAMEWORK_ORGAN_COMMANDS,
      guideLoop: ["/home", "/now --json", "/quickstart", "/commands --json", "/help <query>", "/actions --json"],
      commandDiscoveryCommands: ["/home", "/now --json", "/quickstart", "/commands --json", "/help <query>", "/actions --json", "/commands --all"]
    }));
    expect(summary.primaryPath.map((stage) => `${stage.order}:${stage.label}:${stage.command}`)).toEqual([
      "1:first-run setup:/instructions --json",
      "2:live status:/now --json",
      "3:component audit:/components --json",
      "4:manual handoff:/copy-context --json",
      "5:release readiness:/release checklist --json",
      "6:actions:/actions --json"
    ]);
    expect(summary.backendBoundary).toEqual(expect.objectContaining({
      status: "hidden-by-default",
      allowedWhen: "explicit-receipt-or-provider-setup",
      hiddenExamples: ["/cloud", "/advisor", "/install-slack-app", "/messaging-setup", "/remote-env"],
      safeLocalAlternatives: CHAT_MANUAL_HANDOFF_COMMANDS
    }));
    expect(summary.backendBoundary.hiddenExamples).not.toContain("/desktop");
    expect(summary.safety).toEqual({
      commandOnly: true,
      localChatLayerOnly: true,
      receiptOnly: true,
      startsModelTurn: false,
      runsShell: false,
      liveNetwork: false,
      writes: false
    });
  });
});

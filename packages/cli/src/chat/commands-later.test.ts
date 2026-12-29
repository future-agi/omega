import { expect, it } from "vitest";
import { createCapabilitySlashCommands } from "./capability-surface.js";
import { createConfigSafetySlashCommands } from "./config-surface.js";
import { createContextSlashCommands } from "./context-surface.js";
import { createSessionLifecycleSlashCommands } from "./session-lifecycle-surface.js";
import { createTeamSlashCommands } from "./team-surface.js";
import { createDreamSlashCommand } from "./dream-slash-command.js";
import { createEvalSlashCommands } from "./eval-surface.js";
import { createEvolveSlashCommand } from "./evolve-slash-command.js";
import { createLocalWorkflowSlashCommands } from "./local-workflow-surface.js";
import { createPromptWorkflowSlashCommands } from "./prompt-workflow-surface.js";
import { createTourSlashCommands } from "./tour-surface.js";
import { createWorkflowModeSlashCommands } from "./workflow-mode-surface.js";
import { createWorkflowRouteSlashCommand } from "./workflow-route-surface.js";
import { createBackgroundLaneSlashCommands } from "./background-lane-surface.js";
import { createFeedbackSlashCommand } from "./feedback-surface.js";
import { createOperatorControlSlashCommands } from "./operator-controls-surface.js";
import { createPrivacySlashCommand } from "./privacy-surface.js";
import { createHomeSlashCommand } from "./home-surface.js";
import { createNowSlashCommand } from "./now-surface.js";
import { createNotificationsSlashCommand } from "./notifications-surface.js";
import { createTerminalSetupSlashCommand } from "./terminal-setup-surface.js";
import { createProfilesSlashCommand } from "./profile-surface.js";
import { createVerificationSlashCommand } from "./verification-surface.js";
import { createPrCommentsSlashCommand } from "./pr-comments-surface.js";
import { createChangelogSlashCommand } from "./changelog-surface.js";
import { createChannelsSlashCommand } from "./channels-surface.js";
import { createDogfoodSlashCommand } from "./dogfood-surface.js";
import { createBuildAgentSlashCommand } from "./build-agent-surface.js";
import { createPrSlashCommand } from "./pr-surface.js";
import { createBugSlashCommand } from "./bug-surface.js";
import { createRemoteManagedSlashCommands } from "./remote-managed-surface.js";
import { createRetryStartSlashCommand } from "./retry-start-surface.js";
import { createSetupSlashCommand } from "./setup-surface.js";
import {
  capabilityCommandsLater,
  configSafetyCommandsLater,
  contextCommandsLater,
  sessionLifecycleCommandsLater,
  dreamCommandLater,
  evalCommandsLater,
  evolveCommandLater,
  localWorkflowCommandsLater,
  promptWorkflowCommandsLater,
  teamCommandsLater,
  tourCommandsLater,
  workflowModeCommandsLater,
  backgroundLaneCommandsLater,
  feedbackCommandLater,
  operatorControlCommandsLater,
  privacyCommandLater,
  workflowRouteCommandLater,
  externalPlatformCommandsLater,
  readinessCommandsLater,
  realtimeCommandLater,
  workflowGuideCommandLater,
  workflowsCommandLater,
  homeCommandLater,
  nowCommandLater,
  notificationsCommandLater,
  terminalSetupCommandLater,
  profilesCommandLater,
  verificationCommandLater,
  prCommentsCommandLater,
  changelogCommandLater,
  channelsCommandLater,
  dogfoodCommandLater,
  buildAgentCommandLater,
  prCommandLater,
  bugCommandLater,
  remoteManagedCommandsLater,
  setupCommandLater,
  retryStartCommandLater,
} from "./commands-later.js";
import { createExternalPlatformSlashCommands } from "./external-platform-surface.js";
import * as readiness from "./readiness-surface.js";
import { createRealtimeSlashCommand } from "./realtime-surface.js";
import {
  createWorkflowGuideSlashCommand,
  createWorkflowsSlashCommand,
} from "./workflow-guide-surface.js";

const words: string[] = [];
const input = {
  json: false,
  io: { stdout: { write: (text: string) => words.push(text) } },
  sessionStore: {},
  sessionId: "test-session",
  sessionRecordId: "test-record",
  memory: { filePath: "/tmp/commands-later-test-memory.json" },
} as never;
/** A list as the chat shows it. A function counts by being there. */
const shown = (commands: unknown): unknown =>
  JSON.parse(
    JSON.stringify(commands, (_key, value: unknown) =>
      typeof value === "function" ? "runs" : value,
    ),
  );

it("lists each command as its module does", () => {
  expect(shown(externalPlatformCommandsLater(input))).toEqual(
    shown(createExternalPlatformSlashCommands(input)),
  );
  expect(shown(capabilityCommandsLater(input))).toEqual(
    shown(createCapabilitySlashCommands({ ...(input as object), ownsPluginAliases: true } as never)),
  );
  expect(shown(readinessCommandsLater(input))).toEqual(
    shown([
      readiness.createM1ReleaseSlashCommand(input),
      readiness.createM1ReleaseNotesSlashCommand(input),
      readiness.createComponentRoutesSlashCommand(input),
      readiness.createM1ProgressSlashCommand(input),
      readiness.createTodosSlashCommand(input),
      readiness.createM1BlockersSlashCommand(input),
      readiness.createReadinessSlashCommand(input),
    ]),
  );
  expect(shown(realtimeCommandLater(input))).toEqual(shown(createRealtimeSlashCommand(input)));
  expect(shown(workflowsCommandLater(input))).toEqual(shown(createWorkflowsSlashCommand(input)));
  expect(shown(workflowGuideCommandLater(input))).toEqual(
    shown(createWorkflowGuideSlashCommand(input)),
  );
  expect(shown(sessionLifecycleCommandsLater(input))).toEqual(
    shown(createSessionLifecycleSlashCommands(input)),
  );
  expect(shown(teamCommandsLater(input))).toEqual(shown(createTeamSlashCommands(input)));
  expect(shown(contextCommandsLater(input))).toEqual(shown(createContextSlashCommands(input)));
  expect(shown(configSafetyCommandsLater(input))).toEqual(
    shown(createConfigSafetySlashCommands(input)),
  );
  expect(shown(dreamCommandLater(input))).toEqual(shown(createDreamSlashCommand(input)));
  expect(shown(evolveCommandLater(input))).toEqual(shown(createEvolveSlashCommand(input)));
  expect(shown(evalCommandsLater(input))).toEqual(shown(createEvalSlashCommands(input)));
  expect(shown(tourCommandsLater(input))).toEqual(shown(createTourSlashCommands(input)));
  expect(shown(localWorkflowCommandsLater(input))).toEqual(
    shown(createLocalWorkflowSlashCommands(input)),
  );
  expect(shown(promptWorkflowCommandsLater(input))).toEqual(
    shown(createPromptWorkflowSlashCommands(input)),
  );
  expect(shown(workflowModeCommandsLater(input))).toEqual(
    shown(createWorkflowModeSlashCommands(input)),
  );
  expect(shown(workflowRouteCommandLater(input))).toEqual(
    shown(createWorkflowRouteSlashCommand(input)),
  );
  expect(shown(backgroundLaneCommandsLater(input))).toEqual(
    shown(createBackgroundLaneSlashCommands(input)),
  );
  expect(shown(operatorControlCommandsLater(input))).toEqual(
    shown(createOperatorControlSlashCommands(input)),
  );
  expect(shown(feedbackCommandLater(input))).toEqual(shown(createFeedbackSlashCommand(input)));
  expect(shown(privacyCommandLater(input))).toEqual(shown(createPrivacySlashCommand(input)));
  expect(shown(setupCommandLater(input))).toEqual(shown(createSetupSlashCommand(input)));
  expect(shown(homeCommandLater(input))).toEqual(shown(createHomeSlashCommand(input)));
  expect(shown(nowCommandLater(input))).toEqual(shown(createNowSlashCommand(input)));
  expect(shown(notificationsCommandLater(input))).toEqual(shown(createNotificationsSlashCommand(input)));
  expect(shown(terminalSetupCommandLater(input))).toEqual(shown(createTerminalSetupSlashCommand(input)));
  expect(shown(profilesCommandLater(input))).toEqual(shown(createProfilesSlashCommand(input)));
  expect(shown(verificationCommandLater(input))).toEqual(shown(createVerificationSlashCommand(input)));
  expect(shown(prCommentsCommandLater(input))).toEqual(shown(createPrCommentsSlashCommand(input)));
  expect(shown(changelogCommandLater(input))).toEqual(shown(createChangelogSlashCommand(input)));
  expect(shown(channelsCommandLater(input))).toEqual(shown(createChannelsSlashCommand(input)));
  expect(shown(dogfoodCommandLater(input))).toEqual(shown(createDogfoodSlashCommand(input)));
  expect(shown(buildAgentCommandLater(input))).toEqual(shown(createBuildAgentSlashCommand(input)));
  expect(shown(prCommandLater(input))).toEqual(shown(createPrSlashCommand(input)));
  expect(shown(bugCommandLater(input))).toEqual(shown(createBugSlashCommand(input)));
  expect(shown(remoteManagedCommandsLater(input))).toEqual(shown(createRemoteManagedSlashCommands(input)));
  expect(shown(retryStartCommandLater(input))).toEqual(shown(createRetryStartSlashCommand(input)));
});

it("runs the command of the module", async () => {
  await externalPlatformCommandsLater(input)
    .find(({ name }) => name === "/platforms")!
    .run("/platforms", undefined as never);
  const first = words.splice(0).join("");
  await createExternalPlatformSlashCommands(input)
    .find(({ name }) => name === "/platforms")!
    .run("/platforms", undefined as never);
  expect(first).not.toBe("");
  expect(first).toBe(words.splice(0).join(""));
});

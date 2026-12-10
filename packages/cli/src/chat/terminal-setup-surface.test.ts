import { describe, expect, it } from "vitest";
import { createDefaultChatOperatorState, operatorSnapshot } from "./operator-state.js";
import { createTerminalSetupSlashCommand } from "./terminal-setup-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

function terminalCommand(json: boolean, workflowReceipt?: ChatWorkflowTurnReceipt) {
  const out = capture();
  const state = createDefaultChatOperatorState();
  const command = createTerminalSetupSlashCommand({
    io: { stdout: out.stdout },
    json,
    isTty: false,
    usingReadline: false,
    env: {
      SHELL: "/bin/zsh",
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      TERM_PROGRAM: "Apple_Terminal"
    } as NodeJS.ProcessEnv,
    getRichRendering: () => false,
    getOperator: () => operatorSnapshot(state),
    restoredInputHistoryEntries: 2,
    ...(workflowReceipt !== undefined ? { getLastWorkflowReceipt: () => workflowReceipt } : {})
  });
  return { command, out };
}

describe("terminal setup chat surface", () => {
  it("accepts bare and explicit JSON terminal setup requests", async () => {
    const bare = terminalCommand(true);
    await bare.command.run("/terminal-setup", undefined as never);
    const bareLine = bare.out.text().split("\n").find((line) => line.startsWith("{\"terminalSetup\":"));
    expect(bareLine).toBeDefined();
    const parsedBare = JSON.parse(bareLine!) as { terminalSetup: { generatedAt?: string } };
    expect(parsedBare.terminalSetup.generatedAt).toBeUndefined();
    expect(parsedBare as unknown).toEqual({
      terminalSetup: expect.objectContaining({
        protocol: "omega-chat-terminal-setup/v0",
        status: "non-interactive",
        input: expect.objectContaining({ restoredHistoryEntries: 2 }),
        activity: expect.objectContaining({
          protocol: "omega-chat-terminal-activity/v0",
          command: "/activity --json",
          aliases: ["/loading", "/working"],
          indicator: {
            enabled: false,
            rendering: "transient-single-line",
            frameSequence: ["-", "\\", "|", "/"],
            clearsBeforeStreamingText: true
          },
          phases: ["waiting", "thinking", "tool", "composing", "retrying", "blocked"],
          states: ["queued", "running", "streaming", "blocked"],
          activeTurnInput: {
            stopCommands: ["/stop", "/cancel"],
            commandOnlySlashDrainsAfterTurn: true,
            promptTextQueuesAfterTurn: true,
            modelTurnSlashQueuesAfterTurn: true,
            unknownSlashQueuesAfterTurn: true
          },
          safety: {
            receiptOnly: true,
            runsCommands: false,
            runsShell: false,
            writes: false,
            liveNetwork: false,
            readsSecrets: false,
            modelTurn: false
          }
        }),
        actions: {
          protocol: "omega-chat-terminal-actions/v0",
          command: "/actions --json",
          aliases: ["/shortcuts", "/after-turn"],
          footer: "Next: /copy | /last | /now | /diff | /test [command] | /release checklist | /handoff | /actions",
          commands: ["/copy", "/last", "/now --json", "/diff --json", "/test [command]", "/release checklist --json", "/handoff --json"],
          safety: {
            receiptOnly: true,
            runsCommands: false,
            runsShell: false,
            writes: false,
            liveNetwork: false,
            readsSecrets: false,
            modelTurn: false
          }
        },
        setupHealth: expect.objectContaining({
          protocol: "omega-chat-terminal-setup-health/v0",
          status: "limited-terminal",
          terminalStatus: "non-interactive",
          setupComplete: false,
          nextAction: "project instructions -> /instructions --json",
          nextCommand: "/instructions --json",
          copyableNextCommand: "/instructions --json",
          orderedPath: [
            "/instructions --json",
            "/onboarding --json",
            "/setup questions --json",
            "/setup bootstrap --write --yes --json",
            "/setup check --json",
            "/capabilities --json",
            "/activity --json",
            "/copy-context --json"
          ],
          safety: expect.objectContaining({
            deterministic: true,
            receiptOnly: true,
            commandsNotExecuted: true,
            writes: false,
            liveNetwork: false,
            modelTurn: false
          })
        }),
        priority: expect.objectContaining({
          protocol: "omega-chat-release-priority/v0",
          policy: "pm-ordered-release-slices",
          stages: expect.arrayContaining([
            expect.objectContaining({ order: 1, id: "onboarding", ownerCommand: "/instructions --json" }),
            expect.objectContaining({ order: 5, id: "release-proof", ownerCommand: "/release checklist --json" })
          ])
        }),
        releaseV1PriorityOrder: expect.objectContaining({
          protocol: "omega-chat-release-priority/v0",
          policy: "pm-ordered-release-slices",
          stages: [
            expect.objectContaining({ order: 1, id: "onboarding", ownerCommand: "/instructions --json" }),
            expect.objectContaining({ order: 2, id: "required-components", ownerCommand: "/components --json" }),
            expect.objectContaining({ order: 3, id: "chat-ux", ownerCommand: "/activity --json" }),
            expect.objectContaining({ order: 4, id: "slash-commands", ownerCommand: "/commands --json" }),
            expect.objectContaining({ order: 5, id: "release-proof", ownerCommand: "/release checklist --json" })
          ]
        }),
        backendBoundaryPolicy: expect.objectContaining({
          protocol: "omega-chat-terminal-backend-boundary/v0",
          disposition: "manual-external-only",
          defaultMessagingDelivery: "manual-paste",
          liveMessagingDelivery: "external-setup-required",
          backendRequiredDelivery: "receipt-only-hidden",
          hiddenBackendCommands: ["omega setup", "/login --json", "/setup smoke --live --json"],
          explicitSetupCommands: ["omega setup", "/login --json"],
          safety: expect.objectContaining({
            noCloudImplementation: true,
            noBackendProvisioning: true,
            receiptOnly: true,
            commandsNotExecuted: true
          })
        }),
        firstRunPath: expect.objectContaining({
          protocol: "omega-chat-terminal-first-run-path/v0",
          mode: "terminal-first-run",
          deliveryBoundary: expect.objectContaining({
            protocol: "omega-chat-setup-delivery-boundary/v0",
            defaultMessagingDelivery: "manual-paste",
            manualHandoffCommand: "/copy-context --json",
            liveMessagingDelivery: "external-setup-required",
            backendRequiredDelivery: "receipt-only-hidden",
            hiddenBackendCommands: ["omega setup", "/login --json", "/setup smoke --live --json"]
          }),
          visibleSafeLocalCommands: expect.arrayContaining([
            "/instructions --json",
            "/onboarding --json",
            "/setup questions --json",
            "/setup check --json",
            "/copy-context --json"
          ]),
          confirmedWriteCommands: ["/setup bootstrap --write --yes --json", "/setup apply --answers .omega/setup.answers.json --yes --json", "/setup wizard"],
          hiddenBackendCommands: ["omega setup", "/login --json", "/setup smoke --live --json"],
          steps: expect.arrayContaining([
            expect.objectContaining({
              order: 1,
              id: "project-instructions",
              boundary: "local-receipt",
              localCommands: expect.arrayContaining(["/instructions --json", "/project-instructions --json", "/rules --json"])
            }),
            expect.objectContaining({
              order: 2,
              id: "model-auth",
              boundary: "local-receipt",
              localCommands: expect.arrayContaining(["/onboarding --json", "/setup questions --json"])
            }),
            expect.objectContaining({
              order: 5,
              id: "local-checks",
              boundary: "local-receipt",
              localCommands: ["/setup check --json", "/setup verify --json", "/setup smoke --json"]
            }),
            expect.objectContaining({
              order: 8,
              id: "messaging-handoff",
              boundary: "manual-receipt"
            })
          ])
        }),
        firstRunPathSummary: expect.objectContaining({
          protocol: "omega-chat-terminal-first-run-summary/v0",
          mode: "terminal-first-run",
          status: "ready",
          nextCommand: "/instructions --json",
          copyableNextCommand: "/instructions --json",
          steps: expect.arrayContaining([
            expect.objectContaining({
              order: 1,
              id: "project-instructions",
              state: "next",
              command: "/instructions --json",
              copyableCommand: "/instructions --json",
              boundary: "local-receipt"
            }),
            expect.objectContaining({
              order: 4,
              id: "confirmed-config",
              state: "pending",
              command: "/setup bootstrap --write --yes --json",
              boundary: "confirmed-local-write"
            }),
            expect.objectContaining({
              order: 8,
              id: "messaging-handoff",
              state: "pending",
              command: "/copy-context --json",
              boundary: "manual-receipt"
            })
          ]),
          releaseBoundary: expect.objectContaining({
            backendRequiredDelivery: "receipt-only-hidden",
            liveMessagingDelivery: "external-setup-required"
          }),
          backendBoundary: expect.objectContaining({
            protocol: "omega-chat-terminal-backend-boundary/v0",
            disposition: "manual-external-only",
            backendRequiredDelivery: "receipt-only-hidden",
            hiddenBackendCommands: ["omega setup", "/login --json", "/setup smoke --live --json"],
            explicitSetupCommands: ["omega setup", "/login --json"],
            safety: expect.objectContaining({
              noCloudImplementation: true,
              noBackendProvisioning: true,
              receiptOnly: true,
              commandsNotExecuted: true,
              liveSmokeRequiresExplicitFlag: "--live"
            })
          }),
          safety: expect.objectContaining({
            deterministic: true,
            receiptOnly: true,
            commandsNotExecuted: true,
            liveNetwork: false,
            modelTurn: false
          })
        }),
        safety: expect.objectContaining({
          receiptOnly: true,
          commandExecution: false,
          writes: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        }),
        commands: expect.objectContaining({
          bootstrap: expect.arrayContaining(["/setup bootstrap --write --yes --json", "/setup wizard", "/setup bootstrap --json", "/setup questions --json", "/setup plan --answers .omega/setup.answers.json --json", "/setup apply --answers .omega/setup.answers.json --yes --json"]),
          verify: expect.arrayContaining(["/setup progress --json", "/setup check --json", "/setup verify --json", "/setup smoke --json", "/release package-proof --json", "/release package-evidence --json"]),
          help: expect.arrayContaining(["/quickstart", "/activity --json", "/actions --json", "/instructions --json", "/setup next --json", "/onboarding --json", "/onboard --json"])
        }),
        firstRunStages: expect.arrayContaining([
          expect.objectContaining({ number: 1, id: "inspect", command: "/setup next --json" }),
          expect.objectContaining({ number: 5, id: "apply", command: "/setup apply --answers .omega/setup.answers.json --yes --json", requiresConfirmation: true }),
          expect.objectContaining({ number: 7, id: "smoke", command: "/setup smoke --json" })
        ]),
        next: ["/instructions --json", "/onboarding --json", "/setup progress --json", "/setup check --json", "/setup verify --json", "/setup smoke --json", "/copy-context --json", "/readiness --json"],
        commandReference: expect.objectContaining({
          protocol: "omega-chat-terminal-command-reference/v0",
          safeNextCommands: ["/terminal-setup --json", "/commands --category operator --json", "/help operator"]
        })
      })
    });

    const explicit = terminalCommand(false);
    await explicit.command.run("/terminal-setup --json", undefined as never);
    const explicitLine = explicit.out.text().split("\n").find((line) => line.startsWith("{\"terminalSetup\":"));
    expect(explicitLine).toBeDefined();
    expect(JSON.parse(explicitLine!) as unknown).toEqual({
      terminalSetup: expect.objectContaining({
        protocol: "omega-chat-terminal-setup/v0",
        terminal: expect.objectContaining({ shellName: "zsh" })
      })
    });

    const human = terminalCommand(false);
    await human.command.run("/terminal-setup", undefined as never);
    const humanText = human.out.text();
    // Human view: is this terminal OK + how to tune it; the full posture report stays in --json.
    expect(humanText).toContain("Terminal setup");
    expect(humanText).toContain("Terminal: limited — no live keyboard input here; output still works");
    expect(humanText).toContain("Shell: zsh · theme auto · keymap default");
    expect(humanText).toContain("Tune it: /theme auto|plain|color · /statusline on|off · vim keys: /vim on in the full-screen terminal");
    expect(humanText).toContain("Next: /instructions --json");
    expect(humanText).toContain("Nothing was changed by this command. Details: /terminal-setup --json");
    expect(humanText).not.toContain("receipt-only");
    expect(humanText).not.toContain("backendBoundaryPolicy");
    expect(humanText).not.toContain("TERM=");
    // short: at most 8 content lines
    expect(humanText.split("\n").filter((line) => line.trim().length > 0).length).toBeLessThanOrEqual(8);
  });

  it("reports activity indicator on for TTY sessions even when rich rendering is off", async () => {
    const out = capture();
    const state = createDefaultChatOperatorState();
    const command = createTerminalSetupSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      isTty: true,
      usingReadline: true,
      env: { SHELL: "/bin/zsh", TERM: "xterm-256color" } as NodeJS.ProcessEnv,
      getRichRendering: () => false,
      activityIndicatorEnabled: true,
      getOperator: () => operatorSnapshot(state),
      restoredInputHistoryEntries: 0
    });

    await command.run("/terminal-setup --json", undefined as never);

    const parsed = JSON.parse(out.text()) as {
      terminalSetup: {
        status: string;
        rendering: { rich: boolean };
        activity: { indicator: { enabled: boolean } };
      };
    };
    expect(parsed.terminalSetup.status).toBe("interactive");
    expect(parsed.terminalSetup.rendering.rich).toBe(false);
    expect(parsed.terminalSetup.activity.indicator.enabled).toBe(true);
  });

  it("threads latest workflow cockpit evidence through terminal setup receipts and errors", async () => {
    const receipt = terminalSetupWorkflowReceipt();
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /terminal-setup --json before claiming terminal setup readiness.",
      blocker: "needs setup: next action Inspect /terminal-setup --json before claiming terminal setup readiness.",
      last: expect.objectContaining({ available: true })
    };
    const json = terminalCommand(false, receipt);

    await json.command.run("/terminal-setup --json", undefined as never);

    expect(JSON.parse(json.out.text()) as unknown).toEqual({
      terminalSetup: expect.objectContaining({
        protocol: "omega-chat-terminal-setup/v0",
        workflow: expect.objectContaining(expectedWorkflow),
        safety: expect.objectContaining({ modelTurn: false })
      })
    });

    const human = terminalCommand(false, receipt);

    await human.command.run("/terminal-setup", undefined as never);

    // Human view stays plain-words: workflow evidence lives in --json only, never on the human card.
    expect(human.out.text()).not.toContain("preflight blocker");
    expect(human.out.text()).toContain("Nothing was changed by this command. Details: /terminal-setup --json");

    const invalid = terminalCommand(false, receipt);

    await invalid.command.run("/terminal-setup bad --json", undefined as never);

    expect(JSON.parse(invalid.out.text()) as unknown).toEqual({
      commandError: expect.objectContaining({
        token: "/terminal-setup",
        reason: "invalid-arguments",
        workflow: expect.objectContaining(expectedWorkflow)
      })
    });
  });

  it("rejects invalid terminal setup args without emitting a setup receipt", async () => {
    const { command, out } = terminalCommand(false);
    await command.run("/terminal-setup foo --json", undefined as never);

    const text = out.text();
    expect(text).not.toContain("omega-chat-terminal-setup/v0");
    const errorLine = text.split("\n").find((line) => line.startsWith("{\"commandError\":"));
    expect(errorLine).toBeDefined();
    expect(JSON.parse(errorLine!) as unknown).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/terminal-setup foo --json",
        token: "/terminal-setup",
        reason: "invalid-arguments",
        args: "foo --json",
        commandReference: expect.objectContaining({
          protocol: "omega-chat-terminal-command-reference/v0"
        }),
        safeNextCommands: ["/terminal-setup --json", "/commands --category operator --json", "/help operator"],
        next: expect.objectContaining({
          safeCommands: ["/terminal-setup --json", "/commands --category operator --json", "/help operator"]
        })
      })
    });
  });
});

function terminalSetupWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "terminal setup integration work",
      signalCount: 3,
      signals: ["terminal setup", "onboarding", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-terminal-setup",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /terminal-setup --json before claiming terminal setup readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        organCoverage: {
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 1,
          capabilityMapNodeCount: 1,
          coveredNodeCount: 3,
          coveredOrgans: ["external research", "runtime organs", "capability map"],
          fullStackOrganCoverage: true
        }
      }
    }
  };
}

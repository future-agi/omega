import { describe, expect, it } from "vitest";
import {
  OMEGA_CHAT_DEPLOYMENT_SCREENSHOT_SCENES,
  buildOmegaChatDeploymentReadiness,
  formatOmegaChatDeploymentReadiness,
  formatOmegaChatDeploymentReadinessLine
} from "./deployment-readiness.js";

describe("deployment readiness", () => {
  it("summarizes final release gates without pretending partial evidence is complete", () => {
    const receipt = buildOmegaChatDeploymentReadiness({
      featureProofMatrix: {
        status: "needs-action",
        totals: { components: 9, ready: 5, available: 1, needsAction: 3 }
      },
      slashCommandCoverage: {
        status: "ready",
        commandRegistration: { missing: 0, missingCommands: [] },
        focusedTests: { needsActionComponents: 0 },
        modelBackedReceiptValidation: {
          status: "ready",
          commands: 5,
          scenarios: 6,
          missingProtocols: []
        },
        coverage: { releaseReady: true, receiptValidationReady: true }
      }
    });

    expect(receipt).toMatchObject({
      protocol: "omega-chat-deployment-readiness/v0",
      releaseGate: "phase-16-deployment-readiness",
      status: "needs-action",
      totals: { gates: 6, ready: 0, partial: 2, needsAction: 4 },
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
    });
    expect(receipt.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "REL1",
        status: "partial",
        command: "/release matrix --json",
        missing: expect.arrayContaining([
          "extend the proof matrix beyond M-1 components to every shipped TUI, classic-chat, tool, connector, setup, memory, society, task-tree, and safety feature"
        ])
      }),
      expect.objectContaining({
        id: "REL2",
        status: "partial",
        command: "/commands --all --json",
        evidence: expect.arrayContaining([
          "/commands --all --json model-backed receipt validation covers 5 command(s) and 6 scenario(s)"
        ])
      }),
      expect.objectContaining({
        id: "REL3",
        status: "needs-action",
        missing: expect.arrayContaining(["WhatsApp Business/Cloud or gateway path with safe credential flow"])
      }),
      expect.objectContaining({
        id: "REL4",
        status: "needs-action",
        evidence: [`expected screenshot scenes: ${OMEGA_CHAT_DEPLOYMENT_SCREENSHOT_SCENES.length}`]
      }),
      expect.objectContaining({
        id: "REL5",
        status: "needs-action",
        command: "omega doctor --json"
      }),
      expect.objectContaining({
        id: "REL6",
        status: "needs-action",
        command: "/dogfood --json"
      })
    ]));
    expect(receipt.screenshotScenes).toContain("society/elastic execution");
    expect(receipt.next).toEqual(expect.arrayContaining([
      "/release matrix --json",
      "/commands --all --json",
      "/connect --json",
      "/dogfood --json",
      "omega doctor --json"
    ]));
    expect(formatOmegaChatDeploymentReadinessLine(receipt)).toBe(
      "needs-action | 0/6 ready | 2 partial | 4 needs action | next /release matrix --json"
    );
    expect(JSON.parse(formatOmegaChatDeploymentReadiness(receipt, true)) as unknown).toEqual({
      deploymentReadiness: expect.objectContaining({
        protocol: "omega-chat-deployment-readiness/v0",
        status: "needs-action",
        totals: { gates: 6, ready: 0, partial: 2, needsAction: 4 }
      })
    });
    expect(formatOmegaChatDeploymentReadiness(receipt, false)).toContain("Phase 16 deployment readiness:");
    expect(formatOmegaChatDeploymentReadiness(receipt, false)).toContain("REL3 needs-action /connect --json");
  });

  it("keeps REL2 as needs-action when slash receipt protocols are missing", () => {
    const receipt = buildOmegaChatDeploymentReadiness({
      featureProofMatrix: {
        status: "ready",
        totals: { components: 9, ready: 9, available: 0, needsAction: 0 }
      },
      slashCommandCoverage: {
        status: "needs-action",
        commandRegistration: { missing: 1, missingCommands: ["/missing"] },
        focusedTests: { needsActionComponents: 2 },
        modelBackedReceiptValidation: {
          status: "needs-action",
          commands: 3,
          scenarios: 3,
          missingProtocols: ["omega-chat-task-tree-operator-run/v0"]
        },
        coverage: { releaseReady: false, receiptValidationReady: false }
      }
    });

    expect(receipt.gates.find((gate) => gate.id === "REL2")).toEqual(expect.objectContaining({
      status: "needs-action",
      missing: expect.arrayContaining([
        "1 slash command registration gap(s)",
        "2 focused-test component gap(s)",
        "missing model-backed receipt protocol omega-chat-task-tree-operator-run/v0"
      ])
    }));
  });
});

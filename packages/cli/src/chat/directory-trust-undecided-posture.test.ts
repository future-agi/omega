import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineTool, type ToolCall } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { chatApprovalPosture } from "./approval-gate.js";
import { directoryTrustAutoApprovalGate, recordDirectoryTrustDecision } from "./directory-trust.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trustFixture() {
  return {
    workspaceRoot: tempDir("omega-posture-workspace-"),
    env: { OMEGA_HOME: tempDir("omega-posture-home-") }
  };
}

const networkTool = defineTool({
  name: "fixture_network_tool",
  description: "Synthetic network tool for approval routing.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { openWorld: true, approval: { mode: "never" } },
  execute: () => "synthetic result"
});
const networkCall: ToolCall = { id: "fixture-call", name: networkTool.name, arguments: {} };

describe("chat approval posture for network-reaching tools", () => {
  it("routes a network-reaching tool to the approval gate in an undecided directory", () => {
    const trust = trustFixture();
    const { approvalRequired } = chatApprovalPosture(() => "default", directoryTrustAutoApprovalGate(trust));

    expect(approvalRequired(networkTool, networkCall)).toBe(
      "This directory is running REDUCED (directory trust), and fixture_network_tool reaches the network."
    );
  });

  it("control: a trusted directory keeps the network tool's own approval policy", () => {
    const trust = trustFixture();
    recordDirectoryTrustDecision({ ...trust, decision: "trusted", sessionId: "fixture-session" });
    const { approvalRequired } = chatApprovalPosture(() => "default", directoryTrustAutoApprovalGate(trust));

    expect(approvalRequired(networkTool, networkCall)).toBeUndefined();
  });
});

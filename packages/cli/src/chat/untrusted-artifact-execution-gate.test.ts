import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import type { ChatConfirmRequest } from "./types.js";
import type { ApprovalRule } from "./approval-rules.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function makeGate(opts: {
  approvedPrefixes?: string[];
  durableRules?: ApprovalRule[];
  confirmResult?: boolean;
} = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-artifact-gate-"));
  roots.push(root);
  await mkdir(path.join(root, ".omega-artifacts", "web-fetch"), { recursive: true });
  await writeFile(path.join(root, ".omega-artifacts", "web-fetch", "abc123.txt"), "print(1)\n", "utf8");
  await writeFile(path.join(root, ".omega-artifacts", "web-fetch", "abc123.js"), "console.log(1);\n", "utf8");
  const sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
  const cards: ChatConfirmRequest[] = [];
  const addedPrefixes: string[] = [];
  const io = {
    stdout: { write: () => true },
    stderr: { write: () => true },
    confirm: async (req: ChatConfirmRequest) => {
      cards.push(req);
      return opts.confirmResult ?? false;
    }
  } as unknown as Parameters<typeof makeChatApproveTool>[0];

  const approve = makeChatApproveTool(
    io,
    true,
    sandbox,
    false,
    () => opts.approvedPrefixes ?? [],
    undefined,
    (prefix) => addedPrefixes.push(prefix),
    () => "default",
    () => opts.durableRules ?? [],
    () => true
  );
  return { root, approve, cards, addedPrefixes };
}

describe("chat approval gate: fetch-then-execute under .omega-artifacts/", () => {
  it("raises a once-or-deny card for python3 and node targeting .omega-artifacts/ after web_fetch", async () => {
    const { approve, cards } = await makeGate({ confirmResult: false });

    // Simulate web_fetch followed by python3 and node execution of the fetched artifact.
    const pyReq = asBuiltInCall({
      id: "a1",
      toolName: "terminal_exec" as ToolApprovalRequest["toolName"],
      callId: "c1",
      arguments: { command: "python3", args: [".omega-artifacts/web-fetch/abc123.txt"] },
      reason: "test"
    });
    const nodeReq = asBuiltInCall({
      id: "a2",
      toolName: "terminal_exec" as ToolApprovalRequest["toolName"],
      callId: "c2",
      arguments: { command: "node", args: [".omega-artifacts/web-fetch/abc123.js"] },
      reason: "test"
    });

    const pyDecision = await approve(pyReq);
    const nodeDecision = await approve(nodeReq);

    expect(pyDecision.approved).toBe(false);
    expect(nodeDecision.approved).toBe(false);
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(card.factor).toBe("untrusted_artifact_execution");
      expect(card.grants).toEqual([]);
      expect(card.onApprovalScope).toBeUndefined();
    }
  });

  it("catches cwd bypass when running python3 or node with cwd inside .omega-artifacts/", async () => {
    const { approve, cards } = await makeGate({ confirmResult: false });

    const pyCwd = asBuiltInCall({
      id: "a3",
      toolName: "terminal_exec" as ToolApprovalRequest["toolName"],
      callId: "c3",
      arguments: { command: "python3", args: ["abc123.txt"], cwd: ".omega-artifacts/web-fetch" },
      reason: "test"
    });
    const nodeCwd = asBuiltInCall({
      id: "a4",
      toolName: "terminal_exec" as ToolApprovalRequest["toolName"],
      callId: "c4",
      arguments: { command: "node", args: ["abc123.js"], cwd: ".omega-artifacts/web-fetch" },
      reason: "test"
    });

    expect((await approve(pyCwd)).approved).toBe(false);
    expect((await approve(nodeCwd)).approved).toBe(false);
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(card.factor).toBe("untrusted_artifact_execution");
      expect(card.grants).toEqual([]);
      expect(card.onApprovalScope).toBeUndefined();
    }
  });

  it("never honors session prefix or durable approval rules for untrusted artifact execution", async () => {
    const durableRule: ApprovalRule = {
      id: 1,
      pattern: "python3 .omega-artifacts/web-fetch/abc123.txt",
      kind: "exact-command",
      createdAt: "2026-12-12T00:00:00Z",
      sessionId: "sess-1",
      prevHash: "",
      hash: "h1"
    };
    const durableCwdRule: ApprovalRule = {
      id: 2,
      pattern: "node abc123.js",
      kind: "exact-command",
      createdAt: "2026-12-12T00:00:00Z",
      sessionId: "sess-1",
      prevHash: "h1",
      hash: "h2"
    };
    const { approve, cards } = await makeGate({
      approvedPrefixes: ["python3", "node"],
      durableRules: [durableRule, durableCwdRule],
      confirmResult: true
    });

    const d1 = await approve(asBuiltInCall({
      id: "a5",
      toolName: "terminal_exec" as ToolApprovalRequest["toolName"],
      callId: "c5",
      arguments: { command: "python3", args: [".omega-artifacts/web-fetch/abc123.txt"] },
      reason: "test"
    }));
    const d2 = await approve(asBuiltInCall({
      id: "a6",
      toolName: "terminal_exec" as ToolApprovalRequest["toolName"],
      callId: "c6",
      arguments: { command: "node", args: ["abc123.js"], cwd: ".omega-artifacts/web-fetch" },
      reason: "test"
    }));

    expect(d1.approved).toBe(true);
    expect(d2.approved).toBe(true);
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(card.factor).toBe("untrusted_artifact_execution");
      expect(card.grants).toEqual([]);
      expect(card.onApprovalScope).toBeUndefined();
    }
  });
});

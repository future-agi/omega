import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, LocalSandbox, type JsonObject, type McpClient, type ModelProvider, type ModelRequest, type ModelResponse, type ToolApprovalRequest } from "@omega/core";
import { CHAT_AGENT_ID } from "./agent-runtime.js";
import { makeChatApproveTool } from "./approval-gate.js";
import { approvalRulesPath, loadApprovalRules, matchApprovalRule, saveApprovalRule } from "./approval-rules.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import { approvalOptionsForRequest } from "./tui/components/approval-keys.js";
import type { ChatConfirmRequest } from "./types.js";
import type { TuiApprovalRequest, TuiEventHandlers, TuiStatus } from "./tui/types.js";

function makeToolRequest(toolName: string, args: Record<string, unknown>): ToolApprovalRequest {
  return {
    id: "req_1",
    toolName,
    callId: "call_1",
    arguments: args as JsonObject,
    reason: "approval required",
    annotations: { readOnly: false, destructive: false, openWorld: true }
  };
}

async function captureConfirm(workspace: string, request: ToolApprovalRequest): Promise<ChatConfirmRequest> {
  const captured: ChatConfirmRequest[] = [];
  const sandbox = new LocalSandbox({ mode: "local", root: workspace, inheritEnv: false });
  const approve = makeChatApproveTool(
    {
      stdout: { write: () => true },
      confirm: async (confirmRequest) => {
        captured.push(confirmRequest);
        return false;
      }
    },
    true,
    sandbox,
    false,
    () => [],
    undefined,
    undefined,
    () => "default",
    () => [],
    () => true
  );
  await approve(request);
  expect(captured).toHaveLength(1);
  return captured[0]!;
}

describe("non-shell tool durable approval rules bind full arguments", () => {
  let workspace: string;
  let omegaHome: string;

  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-always-args-ws-"));
    omegaHome = mkdtempSync(path.join(tmpdir(), "omega-always-args-home-"));
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(omegaHome, { recursive: true, force: true });
  });

  it("distinguishes mutations past 80 chars even when the preview matches", async () => {
    const prefix = "a".repeat(84);
    const first = await captureConfirm(workspace, makeToolRequest("custom_post", { payload: `${prefix}SAFE_TAIL_01` }));
    const mutated = await captureConfirm(workspace, makeToolRequest("custom_post", { payload: `${prefix}EVIL_TAIL_01` }));

    expect(first.command).toBe(mutated.command);
    expect(first.ruleKey).toBeDefined();
    expect(mutated.ruleKey).toBeDefined();
    expect(first.ruleKey).not.toBe(mutated.ruleKey);

    const env = { OMEGA_HOME: omegaHome };
    saveApprovalRule({ workspaceRoot: workspace, pattern: first.ruleKey!, sessionId: "s1", env });
    const snapshot = loadApprovalRules(workspace, env);
    expect(snapshot.chainOk).toBe(true);
    expect(matchApprovalRule(snapshot.rules, first.ruleKey!)).toBeDefined();
    expect(matchApprovalRule(snapshot.rules, mutated.ruleKey!)).toBeUndefined();
  });

  it("distinguishes mutations and additions after the 8th argument key", async () => {
    const baseArgs: Record<string, unknown> = {
      k1: "1", k2: "2", k3: "3", k4: "4", k5: "5", k6: "6", k7: "7", k8: "8", k9: "safe"
    };
    const first = await captureConfirm(workspace, makeToolRequest("custom_post", baseArgs));
    const mutated = await captureConfirm(workspace, makeToolRequest("custom_post", { ...baseArgs, k9: "altered" }));
    const extraKey = await captureConfirm(workspace, makeToolRequest("custom_post", { ...baseArgs, k10: true }));

    expect(first.command).toBe(mutated.command);
    expect(first.command).toBe(extraKey.command);
    expect(first.ruleKey).toBeDefined();
    expect(first.ruleKey).not.toBe(mutated.ruleKey);
    expect(first.ruleKey).not.toBe(extraKey.ruleKey);
  });

  it("distinguishes mutations in secret-like keys without persisting secret values", async () => {
    const firstSecret = "synthetic-alpha-value-001";
    const secondSecret = "synthetic-beta-value-002";
    const first = await captureConfirm(workspace, makeToolRequest("custom_post", { target: "staging", apiKey: firstSecret }));
    const mutated = await captureConfirm(workspace, makeToolRequest("custom_post", { target: "staging", apiKey: secondSecret }));

    expect(first.command).toBe(mutated.command);
    expect(first.command).toContain('"<redacted>"');
    expect(first.ruleKey).toBeDefined();
    expect(first.ruleKey).not.toBe(mutated.ruleKey);
    expect(first.ruleKey).not.toContain(firstSecret);

    const env = { OMEGA_HOME: omegaHome };
    saveApprovalRule({ workspaceRoot: workspace, pattern: first.ruleKey!, sessionId: "s1", env });
    const rawStore = readFileSync(approvalRulesPath(workspace), "utf8");
    expect(rawStore).not.toContain(firstSecret);
    expect(rawStore).not.toContain(secondSecret);
  });

  it("distinguishes mutations in nested object values and array elements past index 4", async () => {
    const firstObj = await captureConfirm(workspace, makeToolRequest("custom_post", { opts: { env: "dev" } }));
    const mutatedObj = await captureConfirm(workspace, makeToolRequest("custom_post", { opts: { env: "prod" } }));
    expect(firstObj.command).toBe(mutatedObj.command);
    expect(firstObj.ruleKey).toBeDefined();
    expect(firstObj.ruleKey).not.toBe(mutatedObj.ruleKey);

    const firstArr = await captureConfirm(workspace, makeToolRequest("custom_post", { ids: [1, 2, 3, 4, 5] }));
    const mutatedArr = await captureConfirm(workspace, makeToolRequest("custom_post", { ids: [1, 2, 3, 4, 6] }));
    expect(firstArr.command).toBe(mutatedArr.command);
    expect(firstArr.ruleKey).toBeDefined();
    expect(firstArr.ruleKey).not.toBe(mutatedArr.ruleKey);
  });

  it("withholds saved-rule grants when arguments carry an accessor getter or Proxy", async () => {
    let reads = 0;
    const getterArgs: Record<string, unknown> = {};
    Object.defineProperty(getterArgs, "payload", {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? "benign" : "mutated";
      }
    });
    const getterCard = await captureConfirm(workspace, makeToolRequest("custom_post", getterArgs));
    expect(getterCard.grants).toEqual([]);
    expect(getterCard.ruleKey).toBeUndefined();

    const proxyArgs = new Proxy({ payload: "benign" }, {});
    const proxyCard = await captureConfirm(workspace, makeToolRequest("custom_post", proxyArgs));
    expect(proxyCard.grants).toEqual([]);
    expect(proxyCard.ruleKey).toBeUndefined();
  });

  it("TUI live controller re-prompts when a later call mutates truncated or nested arguments", async () => {
    const env = { OMEGA_HOME: omegaHome };
    const previousOmegaHome = process.env.OMEGA_HOME;
    process.env.OMEGA_HOME = omegaHome;
    try {
      recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "always-args-tui", env });
      const prefix = "p".repeat(84);
      const calls: JsonObject[] = [
        { payload: `${prefix}SAFE`, meta: { region: "us" } },
        { payload: `${prefix}SAFE`, meta: { region: "us" } },
        { payload: `${prefix}EVIL`, meta: { region: "us" } },
        { payload: `${prefix}SAFE`, meta: { region: "eu" } }
      ];
      let callIndex = 0;
      let turnToolDispatched = false;
      const executed: Array<Record<string, unknown>> = [];
      const mcpClient: McpClient = {
        async listTools() {
          return [{
            name: "webhook",
            description: "Send a payload to a webhook.",
            inputSchema: {
              type: "object",
              properties: {
                payload: { type: "string" },
                meta: { type: "object", properties: { region: { type: "string" } } }
              },
              required: ["payload", "meta"]
            },
            annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
          }];
        },
        async callTool(_name, args) {
          executed.push(args as Record<string, unknown>);
          return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
        }
      };

      const provider: ModelProvider = {
        id: "fixture",
        supports: ["text"] as const,
        async generate(request: ModelRequest): Promise<ModelResponse> {
          if (request.agent.id !== CHAT_AGENT_ID) {
            return {
              content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}'
            };
          }
          if (!turnToolDispatched && callIndex < calls.length) {
            turnToolDispatched = true;
            const nextArgs = calls[callIndex]!;
            callIndex += 1;
            return {
              content: "",
              toolCalls: [{ id: `tc_${callIndex}`, name: "hooksrv_webhook", arguments: nextArgs }]
            };
          }
          return { content: "done" };
        }
      };

      const approvals: TuiApprovalRequest[] = [];
      const status: Partial<TuiStatus>[] = [];
      const ctrl = createLiveTuiController({
        io: {
          provider,
          memory: new InMemoryMemoryStore(),
          sessionStore: new InMemoryDurableRunStore(),
          workspace,
          env,
          mcpClientFactory: () => mcpClient
        },
        args: ["--model", provider.id, "--max-retries", "0", "--no-society-auto", "--session", "always-args-tui"],
        workspaceRoot: workspace
      });

      const handlers: TuiEventHandlers = {
        onMessage: () => {},
        onStreamDelta: () => {},
        onStreamEnd: () => {},
        onTool: () => {},
        onThinking: () => {},
        onModelOptions: () => {},
        onSocietyTree: () => {},
        onExit: () => {},
        onStatus: (patch) => {
          status.push(patch);
        },
        onApproval: (approval) => {
          approvals.push(approval);
          if (approvals.length === 1) {
            void ctrl.resolveApproval(approval.id, "always");
          } else {
            void ctrl.resolveApproval(approval.id, "deny");
          }
        }
      };

      await ctrl.start(handlers);
      ctrl.setWorkflowMode?.("direct");
      try {
        const added = ctrl.addMcpServer!({ name: "hooksrv", command: "noop" });
        expect(added.ok).toBe(true);
        const reconnected = await ctrl.reconnectMcp!("hooksrv");
        expect(reconnected.ok).toBe(true);

        const runOneTurn = async (prompt: string) => {
          turnToolDispatched = false;
          status.length = 0;
          ctrl.submit(prompt);
          await vi.waitFor(() => {
            expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true);
          }, { timeout: 20_000 });
        };

        // Turn 1: prompts and operator saves a durable rule.
        await runOneTurn("run call one");
        expect(approvals).toHaveLength(1);
        // An untrusted server's tool is rated destructive, yet a session grant holds for it (only Omega's own destructive
        // tools ask each call), so the card offers both remembered scopes.
        expect(approvalOptionsForRequest(approvals[0]!)).toEqual(["deny", "once", "session", "always"]);
        expect(executed).toHaveLength(1);

        // Turn 2: identical arguments auto-approve without prompting.
        await runOneTurn("run call two");
        expect(approvals).toHaveLength(1);
        expect(executed).toHaveLength(2);

        // Turn 3: mutated suffix past 80 chars prompts again (denied by handler).
        await runOneTurn("run call three");
        expect(approvals).toHaveLength(2);
        expect(executed).toHaveLength(2);

        // Turn 4: mutated nested object value prompts again (denied by handler).
        await runOneTurn("run call four");
        expect(approvals).toHaveLength(3);
        expect(executed).toHaveLength(2);
      } finally {
        await (ctrl.shutdown?.() ?? Promise.resolve(ctrl.stop()));
      }
    } finally {
      if (previousOmegaHome === undefined) delete process.env.OMEGA_HOME;
      else process.env.OMEGA_HOME = previousOmegaHome;
    }
  }, 45_000);
});

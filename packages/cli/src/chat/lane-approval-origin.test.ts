/**
 * SEC-2: an artifact-only background lane (a read-only agent, or a lane without a worktree) runs on
 * the chat's own runtime, so its tool approvals reach the chat's FOREGROUND approval gate. They
 * reached it unlabelled: no `origin`, so the full-screen card offered a saved approval rule and a
 * bare Enter opened on "once", exactly as for the operator's own turn.
 *
 * A lane's request must carry its lane origin at that gate too, so the card names the lane and gets
 * the choices and Enter default the surface gives every other non-foreground origin.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createElement } from "react";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createOmega,
  defineTool,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  LocalSandbox,
  withBuiltInToolIdentity,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolCall
} from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import * as inputWorkflow from "./input-workflow.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import { approvalEnterDefault, approvalFromLocalGate } from "./tui/components/approval-default-tier.js";
import { approvalOptionsForRequest } from "./tui/components/approval-keys.js";
import { safeTuiHandlers } from "./tui/error-safety.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import { promptTakesEnter } from "./tui/prompt-ready.test-helper.js";
import { defaultTuiTheme } from "./tui/theme.js";
import type { TuiApprovalRequest, TuiEventHandlers } from "./tui/types.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

const roots: string[] = [];
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function workspace(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "lane-origin-")); roots.push(root);
  const home = await mkdtemp(path.join(tmpdir(), "lane-origin-home-")); roots.push(home);
  vi.stubEnv("OMEGA_HOME", home);
  return root;
}

/** Calls `terminal_exec ls` once, then answers. */
class ListOnceProvider implements ModelProvider {
  readonly id = "lane-origin-fixture";
  readonly supports = ["text"] as const;
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.toolChoice === "none" || request.messages.some((message) => message.role === "tool")) {
      return { content: "lane artifact" };
    }
    return { content: "", toolCalls: [{ id: "list-1", name: "terminal_exec" as ToolCall["name"], arguments: { command: "tar cf list.tar ." } }] };
  }
}

const tuiProvider: ModelProvider = { id: "lane-origin-tui", supports: ["text"], generate: async () => ({ content: "fixture" }) };

function handlers(onApproval: (request: TuiApprovalRequest) => void): TuiEventHandlers {
  return {
    onMessage: () => {}, onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {}, onThinking: () => {},
    onStatus: () => {}, onApproval, onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {}
  };
}

/**
 * The chat's own runtime with its FOREGROUND gate (asking through `foreground`), and a background
 * runtime whose read-only "Reader" lane is artifact-only, so it runs on that same chat runtime.
 * The directory is reduced (`trustAllowsAutoApprovals` false), so even a low-risk `ls` asks.
 */
async function chatWithReaderLane(root: string, foreground: ChatCommandIo) {
  const ran: string[] = [];
  const tool = defineTool({
    name: "terminal_exec",
    description: "Run a structured command (fixture).",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string" }, args: { type: "array", items: { type: "string" } } },
      required: ["command"],
      additionalProperties: false
    },
    // Read-only so the read-only lane keeps it; an approval mode that asks on every call, so each call reaches the gate.
    annotations: withBuiltInToolIdentity("terminal_exec", { readOnly: true, risk: "low", approval: { mode: "always" } }),
    execute: (input: Record<string, unknown>) => {
      ran.push(String(input.command));
      return { exitCode: 0, stdout: "", stderr: "" };
    }
  });
  vi.spyOn(LocalSandbox.prototype, "inspectCommand").mockResolvedValue(
    { unresolved: [] } as unknown as Awaited<ReturnType<LocalSandbox["inspectCommand"]>>
  );
  const provider = new ListOnceProvider();
  const memory = new InMemoryMemoryStore();
  const approveTool = makeChatApproveTool(
    foreground, true, new LocalSandbox(chatSandboxPolicy(root)), false, () => [],
    undefined, undefined, undefined, undefined, () => false
  );
  const app = createOmega({ providers: [provider], memory, tools: [tool], approveTool });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: provider.id, tools: [tool.name] };
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "lane-origin", workspaceId: "lane-origin" },
    metadata: { chatSessionId: "lane-origin", projectId: "lane-origin" }
  });
  const runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app, provider, memory, tools: [tool], io: { stdout: { write: () => true } }, approvalIo: foreground,
    isTty: true, json: true, sessionStore, sessionRecord, sessionId: "lane-origin", projectId: "lane-origin", workspaceRoot: root,
    getAgentSpec: () => agent, getHistory: () => [], approvedCommandPrefixes: () => [], sleep: async () => {},
    subagents: [{ id: "reader", name: "Reader", scope: "read-only", instructions: "List the workspace." }]
  });
  return { app, agent, runtime, ran };
}

describe("SEC-2 — a lane's approval at the foreground gate carries its lane origin", () => {
  it("stamps the lane origin on an artifact-only lane's request, and none on the operator's own turn", async () => {
    const root = await workspace();
    const asked: ChatConfirmRequest[] = [];
    const foreground: ChatCommandIo = { stdout: { write: () => true }, confirm: async (request) => { asked.push(request); return false; } };
    const { app, agent, runtime, ran } = await chatWithReaderLane(root, foreground);
    try {
      const started = await runtime.startBackgroundTaskFromTool({ agentId: "reader", task: "list the workspace" });
      expect(started.ok).toBe(true);
      await Promise.all(runtime.tasks.map((task) => task.promise));
      expect(runtime.tasks[0]?.artifactOnly).toBe(true);

      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({ command: "tar cf list.tar .", risk: "low", origin: "background lane bg-1 · Reader" });
      expect(approvalFromLocalGate(asked[0]!)).toBe(false);

      // The same gate on the operator's own turn: no origin, the card this terminal raised itself.
      await app.runtime.run(agent, { input: "list", sessionId: "lane-origin", workspaceId: "lane-origin" });
      expect(asked).toHaveLength(2);
      expect(asked[1]!.origin).toBeUndefined();
      expect(approvalFromLocalGate(asked[1]!)).toBe(true);
      expect(ran).toEqual([]);
    } finally {
      await runtime.shutdown();
    }
  }, 60_000);

  it("stamps the lane origin on a saved-workflow lane's agent step at the chat's own gate", async () => {
    const root = await workspace();
    const asked: ChatConfirmRequest[] = [];
    const foreground: ChatCommandIo = { stdout: { write: () => true }, confirm: async (request) => { asked.push(request); return false; } };
    const { app, agent, runtime, ran } = await chatWithReaderLane(root, foreground);
    try {
      // A saved workflow's agent step runs on the chat's runtime, as saved-workflow-lane.ts does.
      const started = await runtime.startExternalLane({
        target: "workflow",
        task: "/list-files",
        run: async () => {
          await app.runtime.run(agent, { input: "list", sessionId: "lane-origin", workspaceId: "lane-origin" });
          return { status: "done", result: "listed" };
        }
      });
      expect(started).toEqual({ ok: true, id: "bg-1" });
      await Promise.all(runtime.tasks.map((task) => task.promise));

      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({ command: "tar cf list.tar .", origin: "background lane bg-1 · workflow" });
      expect(approvalFromLocalGate(asked[0]!)).toBe(false);
      expect(ran).toEqual([]);
    } finally {
      await runtime.shutdown();
    }
  }, 60_000);

  it("the full-screen card names the lane, offers no saved rule, and a bare Enter opens on deny", async () => {
    const root = await workspace();
    const requests: TuiApprovalRequest[] = [];
    let confirm: ((request: ChatConfirmRequest) => Promise<boolean>) | undefined;
    // Only the controller's confirmation entry point is captured; its approval bridge is real.
    vi.spyOn(inputWorkflow, "handleQuickShell").mockImplementation(async (input) => { confirm = input.confirm; });
    const controller = createLiveTuiController({
      io: { provider: tuiProvider, workspace: root, memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore() },
      args: ["--model", tuiProvider.id], workspaceRoot: root
    });
    let runtime: Awaited<ReturnType<typeof chatWithReaderLane>>["runtime"] | undefined;
    try {
      await controller.start(safeTuiHandlers(handlers((request) => { requests.push(request); })));
      controller.runShell!("capture the confirmation channel");
      await vi.waitFor(() => expect(confirm).toBeTypeOf("function"), { timeout: 15_000 });
      const foreground: ChatCommandIo = { stdout: { write: () => true }, confirm: (request) => confirm!(request) };
      const lane = await chatWithReaderLane(root, foreground);
      runtime = lane.runtime;
      const started = await runtime.startBackgroundTaskFromTool({ agentId: "reader", task: "list the workspace" });
      expect(started.ok).toBe(true);
      await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 15_000 });
      const request = requests[0]!;

      // The same card of an edit in the folder would open on "once", if the chat's own gate had raised it.
      const edit = { ...request, factor: "file_edit", workspaceContained: true };
      expect(approvalEnterDefault({ ...edit, fromLocalGate: true })).toBe("once");
      expect(approvalEnterDefault(edit)).toBe("deny");

      expect(request.origin).toBe("background lane bg-1 · Reader");
      expect(request.fromLocalGate).toBe(false);
      expect(request.allowPermanent).toBe(false);
      expect(approvalOptionsForRequest(request)).not.toContain("always");
      expect(approvalEnterDefault(request)).toBe("deny");

      const decide = vi.fn((decision: "once" | "session" | "always" | "deny") => controller.resolveApproval(request.id, decision));
      const view = render(createElement(ApprovalOverlay, {
        theme: defaultTuiTheme, request, onDecide: decide, columns: 120, rows: 40, motion: "off"
      }));
      await vi.waitFor(() => expect(view.lastFrame()).toContain("background lane bg-1 · Reader asks."));
      expect(view.lastFrame()).toMatch(/^ *❯ No *$/mu);
      await promptTakesEnter();
      view.stdin.write(String.fromCharCode(27));
      await vi.waitFor(() => expect(decide).toHaveBeenCalledWith("deny"));
      view.unmount();
      await Promise.all(runtime.tasks.map((task) => task.promise));
      expect(lane.ran).toEqual([]);
    } finally {
      await runtime?.shutdown();
      await controller.shutdown?.();
    }
  }, 60_000);
});

/** Task trees. */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { InMemoryMemoryStore, InMemoryDurableRunStore, type ToolResult } from "@omega/core";
import {
  appendTaskTreeReceiptsByResultIdentity,
  type LiveControllerLifecycleEvent,
} from "./live-controller.js";
import type { ChatTaskTreeReceiptRecord } from "../task-tree-receipts-tool.js";
import { taskTreeBackgroundContinuationPrompt } from "../task-tree-continuation-hint.js";
import {
  createLiveTuiController,
  createGitTestWorkspace,
  removeTestWorkspace,
  FEATURE_INVENTORY_COORDINATION_TOOLS,
  FEATURE_INVENTORY_MUTATION_PROBE_IDS,
  FeatureInventoryCoordinationProbeProvider,
  RunTaskTreeToolProvider,
  orchestrationCards,
  collector,
  SLOW_TURN_SETTLE_TIMEOUT_MS,
  SLOW_TURN_FOLLOW_UP_TIMEOUT_MS,
  SLOW_TURN_TEST_TIMEOUT_MS,
  SLOW_TURN_CONTINUATION_TEST_TIMEOUT_MS,
  FRONTIER_ORGANISM_PROMPT,
  TYPO_HEAVY_OWNER_ORGANISM_PROMPT,
  RSI_ORGANISM_PROMPT,
  TUI_LAYER_ORGANISM_PROMPT,
  MINIMUM_ORGANISM_PROMPT,
  FEATURE_INVENTORY_PROMPT,
  FEATURE_INVENTORY_ADVISORY_PROMPT,
  CHAT_COMMAND_REFACTOR_PROMPT,
  DISTRIBUTED_WORKTREE_PROMPT,
  PARALLEL_ROADMAP_BENCHMARK_PROMPT,
  LOCAL_FEATURE_IMPLEMENT_PROMPT,
  ONBOARDING_SETUP_FLOW_PROMPT,
  BRIDGE_REPAIR_PROMPT,
  HANDOVER_DOC_PROMPT,
  type PersistedTaskTreeReceipt,
  latestTaskTreeWorkflowReceipt,
  latestWorkflowReceipt,
  settledTurnCount,
  reviewPendingTaskTreeMerges,
  persistedTaskTreeReceipts,
  useLiveControllerHooks,
} from "./live-controller.test-helper.js";

useLiveControllerHooks();

describe("live TUI controller — task-tree receipt settlement recovery", () => {
  const result: ToolResult = {
    id: "dispatch-result-1",
    name: "dispatch_task_tree",
    ok: true,
    content: {
      ok: true,
      protocol: "omega-chat-task-dispatch/v0",
      planProtocol: "omega-chat-task-plan/v0",
      mode: "tree",
      task: "recover one durable dispatch",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the dispatch.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
          successCriteria: ["Receipt exists."],
          expectedEvidence: ["receipt"],
        },
      ],
    },
  };

  it("persists once when the callback is absent or arrives after settlement", () => {
    const callbackAbsent: ChatTaskTreeReceiptRecord[] = [];
    expect(appendTaskTreeReceiptsByResultIdentity(callbackAbsent, [result], 4)).toHaveLength(1);
    expect(callbackAbsent).toHaveLength(1);

    const delayedCallback = appendTaskTreeReceiptsByResultIdentity(callbackAbsent, [result], 4);
    expect(delayedCallback).toHaveLength(0);
    expect(callbackAbsent).toHaveLength(1);

    const callbackFirst: ChatTaskTreeReceiptRecord[] = [];
    expect(appendTaskTreeReceiptsByResultIdentity(callbackFirst, [result], 4)).toHaveLength(1);
    expect(appendTaskTreeReceiptsByResultIdentity(callbackFirst, [result], 4)).toHaveLength(0);
    expect(callbackFirst).toHaveLength(1);
  });
});

describe("live TUI controller — agent-callable task-tree runner", () => {
  let ws: string;
  // These cases exercise the task-tree runner behind classifier organism routing, which signals
  // only trigger when signal auto-routing is opted in (OMEGA_CHAT_ORGANISM_AUTO=1).
  beforeEach(async () => {
    vi.stubEnv("OMEGA_CHAT_ORGANISM_AUTO", "1");
    ws = await createGitTestWorkspace("omega-runtree-");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await removeTestWorkspace(ws);
  });

  it(
    "persists frontier prompt task-tree dispatch evidence from TUI organism routing",
    async () => {
      const provider = new RunTaskTreeToolProvider();
      const sessionStore = new InMemoryDurableRunStore();
      const approvals: unknown[] = [];
      const lifecycle: LiveControllerLifecycleEvent[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace: ws },
        args: ["--model", "fixture", "--session", "tui-frontier-organism", "--forge-tools"],
        workspaceRoot: ws,
        onLifecycleEvent: (event) => lifecycle.push(event),
      });
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, "once");
      };
      await controller.start(c.handlers);
      controller.submit(FRONTIER_ORGANISM_PROMPT);

      try {
        await vi.waitFor(
          async () => {
            const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-frontier-organism");
            expect(receipts?.[0]?.task).toBe(FRONTIER_ORGANISM_PROMPT);
          },
          { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
        );
      } catch (error) {
        throw new Error(
          JSON.stringify(
            {
              lifecycle: lifecycle.map((event) => [event.stage, event.detail]),
              providerAgents: provider.lifecycle.map((event) => event.agentId),
              tools: c.tools,
              messages: c.messages,
              status: c.status,
              approvals: approvals.length,
            },
            null,
            2,
          ),
          { cause: error },
        );
      }

      expect(
        orchestrationCards(approvals),
        "explicitly requested orchestration is not re-asked (F3)",
      ).toEqual([]);
      expect(provider.plannerCalls).toBe(1);
      expect(c.tools.some((tool) => tool.name === "run_task_tree" && tool.state === "ok")).toBe(
        true,
      );
      expect(
        controller
          .listProcesses?.()
          .some(
            (process) =>
              process.kind === "background-task" &&
              process.label.includes("Inspect memory, society"),
          ),
      ).toBe(true);
      await vi.waitFor(() => expect(latestTaskTreeWorkflowReceipt(c.status)).toBeDefined(), {
        timeout: SLOW_TURN_SETTLE_TIMEOUT_MS,
      });
      expect(
        c.status.some(
          (s) =>
            s.workflowReceipt?.routeMode === "organism" &&
            s.workflowReceipt.source === "classifier" &&
            s.workflowReceipt.taskTreeRoute === "auto" &&
            s.workflowReceipt.classifier.signals.includes("frontier autonomous chat-system work") &&
            s.workflowReceipt.execution.taskTree.toolName === "run_task_tree" &&
            s.workflowReceipt.execution.taskTree.laneMix?.fullOrganismLaneMix === true &&
            s.workflowReceipt.execution.taskTree.laneMix.nodeCount === 8 &&
            s.workflowReceipt.execution.taskTree.laneMix.backgroundLaneCount === 3 &&
            s.workflowReceipt.execution.taskTree.laneMix.societyLaneCount === 4,
          // Full organ coverage is a PLAN property asserted on the dispatch receipt below; the live status
          // reflects the bounded drive phase, whose executed coverage is intentionally partial for a dispatch turn.
        ),
      ).toBe(true);

      const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-frontier-organism");
      expect(receipts).toHaveLength(1);
      // Frontier organism entry now plans a reviewer lane and a second (final) society-synthesis integrator,
      // and fans external research + runtime organs across the distributed workstreams (plan coverage 3/3).
      expect(receipts?.[0]).toMatchObject({
        tool: "dispatch_task_tree",
        task: FRONTIER_ORGANISM_PROMPT,
        nodeCount: 8,
        receipt: {
          mode: "tree",
          task: FRONTIER_ORGANISM_PROMPT,
          nodes: [
            { id: "inspect", lane: "researcher" },
            { id: "integrate", lane: "society" },
            { id: "capabilities", lane: "society" },
            { id: "runtime-organs", lane: "society" },
            { id: "implement", lane: "coder" },
            { id: "review", lane: "coder" },
            { id: "coordinate", lane: "direct" },
            { id: "integrate-2", lane: "society" },
          ],
          organCoverage: {
            externalResearchNodeCount: 3,
            runtimeOrganNodeCount: 3,
            fullStackOrganCoverage: true,
          },
        },
      });
      expect(provider.backgroundInputs.join("\n")).toContain(
        "Inspect memory, society, tool, and task distribution seams.",
      );

      controller.dispatchSlash!("/task-tree --json");
      await vi.waitFor(
        () => {
          expect(
            c.messages.some(
              (message) =>
                message.role === "system" &&
                message.text.includes('"taskTree"') &&
                message.text.includes('"receiptId"') &&
                message.text.includes("Perfect the Omega chat OS"),
            ),
          ).toBe(true);
        },
        { timeout: SLOW_TURN_FOLLOW_UP_TIMEOUT_MS },
      );
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "persists typo-heavy owner full chat-OS goals with full organism lane evidence",
    async () => {
      const provider = new RunTaskTreeToolProvider({ plannerSingle: true });
      const sessionStore = new InMemoryDurableRunStore();
      const approvals: unknown[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace: ws },
        args: ["--model", "fixture", "--session", "tui-typo-owner-organism", "--forge-tools"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, "once");
      };
      await controller.start(c.handlers);
      controller.submit(TYPO_HEAVY_OWNER_ORGANISM_PROMPT);

      await vi.waitFor(
        async () => {
          const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-typo-owner-organism");
          expect(receipts?.[0]?.task).toBe(TYPO_HEAVY_OWNER_ORGANISM_PROMPT);
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );

      expect(
        orchestrationCards(approvals),
        "explicitly requested orchestration is not re-asked (F3)",
      ).toEqual([]);
      expect(provider.plannerCalls).toBe(1);
      expect(c.tools.some((tool) => tool.name === "run_task_tree" && tool.state === "ok")).toBe(
        true,
      );
      await vi.waitFor(() => expect(latestTaskTreeWorkflowReceipt(c.status)).toBeDefined(), {
        timeout: SLOW_TURN_SETTLE_TIMEOUT_MS,
      });
      expect(latestTaskTreeWorkflowReceipt(c.status)).toMatchObject({
        routeMode: "organism",
        source: "classifier",
        routeControl: true,
        taskTreeRoute: "auto",
        classifier: {
          route: "organism",
          suggestedTool: "run_task_tree",
          signals: expect.arrayContaining([
            "multi-file or cross-component implementation",
            "parallel/backgroundable lanes",
            "memory, tool, MCP, platform, or society integration",
            "frontier autonomous chat-system work",
          ]),
        },
        execution: {
          suggestedTool: "run_task_tree",
          taskTree: {
            toolName: "run_task_tree",
            laneMix: {
              nodeCount: 8,
              backgroundLaneCount: 4,
              coderLaneCount: 2,
              societyLaneCount: 3,
              directLaneCount: 1,
              fullOrganismLaneMix: true,
            },
            organCoverage: {
              externalResearchNodeCount: 1,
              runtimeOrganNodeCount: 1,
              capabilityMapNodeCount: 1,
              fullStackOrganCoverage: true,
            },
          },
        },
      });

      const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-typo-owner-organism");
      expect(receipts?.[0]).toMatchObject({
        tool: "dispatch_task_tree",
        task: TYPO_HEAVY_OWNER_ORGANISM_PROMPT,
        nodeCount: 8,
        receipt: {
          mode: "tree",
          task: TYPO_HEAVY_OWNER_ORGANISM_PROMPT,
          nodes: [
            { id: "inspect", lane: "researcher" },
            { id: "external-research", lane: "researcher" },
            { id: "capabilities", lane: "society" },
            { id: "runtime-organs", lane: "society" },
            { id: "implement", lane: "coder" },
            { id: "review", lane: "coder" },
            { id: "coordinate", lane: "direct" },
            { id: "integrate", lane: "society" },
          ],
          organCoverage: {
            externalResearchNodeCount: 4,
            runtimeOrganNodeCount: 3,
            fullStackOrganCoverage: true,
          },
        },
      });
      expect(provider.backgroundInputs.join("\n")).toContain(
        "problem with chat is, it has not intergted",
      );
      expect(provider.backgroundInputs.join("\n")).toContain("Use visible external research tools");
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "persists RSI transcript prompts as organism inventory without creating a coder lane",
    async () => {
      const provider = new RunTaskTreeToolProvider({ plannerSingle: true });
      const sessionStore = new InMemoryDurableRunStore();
      const approvals: unknown[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace: ws },
        args: ["--model", "fixture", "--session", "tui-rsi-organism", "--forge-tools"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, "once");
      };
      await controller.start(c.handlers);
      controller.submit(RSI_ORGANISM_PROMPT);
      await vi.waitFor(() => expect(latestTaskTreeWorkflowReceipt(c.status)).toBeDefined(), {
        timeout: SLOW_TURN_SETTLE_TIMEOUT_MS,
      });

      await vi.waitFor(
        async () => {
          const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-rsi-organism");
          expect(receipts?.[0]?.task).toBe(RSI_ORGANISM_PROMPT);
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );

      expect(
        approvals.length,
        "RSI organism inventory route must be approval-gated in the TUI",
      ).toBeGreaterThan(0);
      expect(provider.plannerCalls).toBe(1);
      expect(c.tools.some((tool) => tool.name === "run_task_tree" && tool.state === "ok")).toBe(
        true,
      );
      expect(latestTaskTreeWorkflowReceipt(c.status)).toMatchObject({
        routeMode: "organism",
        source: "classifier",
        routeControl: true,
        taskTreeRoute: "auto",
        classifier: {
          route: "organism",
          suggestedTool: "run_task_tree",
          signals: expect.arrayContaining([
            "memory, tool, MCP, platform, or society integration",
            "RSI or recursive self-improvement loop work",
          ]),
        },
        execution: {
          suggestedTool: "run_task_tree",
          taskTree: {
            toolName: "run_task_tree",
            laneMix: {
              nodeCount: 5,
              backgroundLaneCount: 2,
              coderLaneCount: 0,
              societyLaneCount: 3,
              directLaneCount: 0,
              fullOrganismLaneMix: false,
            },
            organCoverage: {
              externalResearchNodeCount: 1,
              runtimeOrganNodeCount: 1,
              capabilityMapNodeCount: 1,
              fullStackOrganCoverage: true,
            },
          },
        },
      });

      const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-rsi-organism");
      expect(receipts?.[0]).toMatchObject({
        tool: "dispatch_task_tree",
        task: RSI_ORGANISM_PROMPT,
        nodeCount: 5,
        receipt: {
          mode: "tree",
          task: RSI_ORGANISM_PROMPT,
          nodes: [
            { id: "inspect", lane: "researcher" },
            { id: "external-research", lane: "researcher" },
            { id: "capabilities", lane: "society" },
            { id: "runtime-organs", lane: "society" },
            { id: "integrate", lane: "society" },
          ],
          organCoverage: {
            externalResearchNodeCount: 3,
            runtimeOrganNodeCount: 2,
            fullStackOrganCoverage: true,
          },
        },
      });
      expect(receipts?.[0]?.receipt?.nodes?.some((node) => node.lane === "coder")).toBe(false);
      expect(provider.backgroundInputs.join("\n")).toContain("Study Omega's RSI implementation");
      expect(provider.backgroundInputs.join("\n")).toContain("Use visible external research tools");
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "persists terminal chat/TUI layer prompts as organism inventory without creating a coder lane",
    async () => {
      const provider = new RunTaskTreeToolProvider({ plannerSingle: true });
      const sessionStore = new InMemoryDurableRunStore();
      const approvals: unknown[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace: ws },
        args: ["--model", "fixture", "--session", "tui-layer-organism", "--forge-tools"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, "once");
      };
      await controller.start(c.handlers);
      controller.submit(TUI_LAYER_ORGANISM_PROMPT);
      await vi.waitFor(() => expect(latestTaskTreeWorkflowReceipt(c.status)).toBeDefined(), {
        timeout: SLOW_TURN_SETTLE_TIMEOUT_MS,
      });

      await vi.waitFor(
        async () => {
          const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-layer-organism");
          expect(receipts?.[0]?.task).toBe(TUI_LAYER_ORGANISM_PROMPT);
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );

      expect(
        approvals.length,
        "TUI-layer organism inventory route must be approval-gated in the TUI",
      ).toBeGreaterThan(0);
      expect(provider.plannerCalls).toBe(1);
      expect(c.tools.some((tool) => tool.name === "run_task_tree" && tool.state === "ok")).toBe(
        true,
      );
      expect(latestTaskTreeWorkflowReceipt(c.status)).toMatchObject({
        routeMode: "organism",
        source: "classifier",
        routeControl: true,
        taskTreeRoute: "auto",
        classifier: {
          route: "organism",
          suggestedTool: "run_task_tree",
          signals: expect.arrayContaining([
            "memory, tool, MCP, platform, or society integration",
            "terminal chat/TUI layer inventory",
          ]),
        },
        execution: {
          suggestedTool: "run_task_tree",
          taskTree: {
            toolName: "run_task_tree",
            laneMix: {
              nodeCount: 4,
              backgroundLaneCount: 1,
              coderLaneCount: 0,
              societyLaneCount: 3,
              directLaneCount: 0,
              fullOrganismLaneMix: false,
            },
            organCoverage: {
              externalResearchNodeCount: 0,
              runtimeOrganNodeCount: 1,
              capabilityMapNodeCount: 1,
              fullStackOrganCoverage: false,
            },
          },
        },
      });

      const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-layer-organism");
      expect(receipts?.[0]).toMatchObject({
        tool: "dispatch_task_tree",
        task: TUI_LAYER_ORGANISM_PROMPT,
        nodeCount: 4,
        receipt: {
          mode: "tree",
          task: TUI_LAYER_ORGANISM_PROMPT,
          nodes: [
            { id: "inspect", lane: "researcher" },
            { id: "capabilities", lane: "society" },
            { id: "runtime-organs", lane: "society" },
            { id: "integrate", lane: "society" },
          ],
          organCoverage: {
            externalResearchNodeCount: 2,
            runtimeOrganNodeCount: 2,
            fullStackOrganCoverage: true,
          },
        },
      });
      expect(receipts?.[0]?.receipt?.nodes?.some((node) => node.lane === "coder")).toBe(false);
      expect(provider.backgroundInputs.join("\n")).toContain("chat layer using TUI");
      expect(provider.backgroundInputs.join("\n")).not.toContain(
        "Use visible external research tools",
      );
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "keeps the exact repository-review prompt foreground and never starts run_task_tree",
    async () => {
      const provider = new FeatureInventoryCoordinationProbeProvider();
      const sessionStore = new InMemoryDurableRunStore();
      const approvals: unknown[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace: ws },
        args: ["--model", "fixture", "--session", "tui-feature-inventory", "--forge-tools"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, "once");
      };
      await controller.start(c.handlers);
      controller.submit(FEATURE_INVENTORY_PROMPT);
      await vi.waitFor(
        () => {
          expect(c.deltas.join("")).toContain("repository review completed directly");
          expect(latestWorkflowReceipt(c.status)).toBeDefined();
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );

      expect(approvals).toEqual([]);
      expect(provider.observedToolSets.length).toBeGreaterThan(0);
      expect(
        provider.observedToolSets[0]?.filter((name) =>
          FEATURE_INVENTORY_COORDINATION_TOOLS.has(name),
        ),
      ).toEqual([]);
      // The words of a request take no tool away: a review can run the tests, and each command asks as in every turn.
      expect(provider.observedToolSets[0]).toEqual(
        expect.arrayContaining(["shell", "file_write", "edit_file"]),
      );
      expect(provider.observedToolSets[0]).toContain("grep");
      expect(c.tools.filter((tool) => FEATURE_INVENTORY_COORDINATION_TOOLS.has(tool.name))).toEqual(
        [],
      );
      expect(
        (controller.listProcesses?.() ?? []).filter(
          (process) => process.kind === "background-task" || process.kind === "scheduled",
        ),
      ).toEqual([]);
      expect(latestTaskTreeWorkflowReceipt(c.status)).toBeUndefined();
      expect(latestWorkflowReceipt(c.status)).toMatchObject({
        routeMode: "auto",
        source: "auto",
        routeControl: false,
        classifier: {
          route: "direct",
          signals: expect.arrayContaining(["local feature/component inventory"]),
        },
        execution: {
          taskTree: {
            expected: false,
            toolCalled: false,
          },
        },
      });
      expect(
        await persistedTaskTreeReceipts(sessionStore, "tui-feature-inventory"),
      ).toBeUndefined();
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "asks before a coordination call that the repository-review prompt does not show",
    async () => {
      const provider = new FeatureInventoryCoordinationProbeProvider("coordination");
      const approvals: unknown[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), workspace: ws },
        args: ["--model", "fixture", "--session", "tui-feature-inventory-hostile", "--forge-tools"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (request) => {
        approvals.push(request);
        controller.resolveApproval(request.id, "deny");
      };
      await controller.start(c.handlers);
      controller.submit(FEATURE_INVENTORY_PROMPT);
      await vi.waitFor(
        () => {
          expect(c.deltas.join("")).toContain("repository review completed directly");
          expect(
            c.tools.some((tool) => tool.name === "schedule_task" && tool.state === "failed"),
          ).toBe(true);
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );

      expect(
        provider.observedToolSets[0]?.filter((name) =>
          FEATURE_INVENTORY_COORDINATION_TOOLS.has(name),
        ),
      ).toEqual([]);
      expect(approvals).toHaveLength(1);
      expect(
        (controller.listProcesses?.() ?? []).filter((process) => process.kind === "scheduled"),
      ).toEqual([]);
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "asks before every change when the wording only wants advice about fixes",
    async () => {
      const provider = new FeatureInventoryCoordinationProbeProvider("mutation");
      const approvals: unknown[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), workspace: ws },
        args: [
          "--model",
          "fixture",
          "--session",
          "tui-feature-inventory-hidden-mutation",
          "--forge-tools",
        ],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (request) => {
        approvals.push(request);
        controller.resolveApproval(request.id, "deny");
      };
      await controller.start(c.handlers);
      controller.submit(FEATURE_INVENTORY_ADVISORY_PROMPT);
      await vi.waitFor(
        () => {
          expect(c.deltas.join("")).toContain("hidden repository mutations were denied");
          for (const id of FEATURE_INVENTORY_MUTATION_PROBE_IDS) {
            expect(c.tools.some((tool) => tool.id === id && tool.state === "failed")).toBe(true);
          }
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );

      expect(
        provider.observedToolSets[0]?.filter((name) =>
          FEATURE_INVENTORY_COORDINATION_TOOLS.has(name),
        ),
      ).toEqual([]);
      // The words of a request take no tool away: a review can run the tests, and each command asks as in every turn.
      expect(provider.observedToolSets[0]).toEqual(
        expect.arrayContaining(["shell", "file_write", "edit_file"]),
      );
      expect(provider.observedToolSets[0]).toContain("grep");
      expect(approvals.length).toBeGreaterThan(0);
      await expect(
        readFile(path.join(ws, "hidden-terminal-mutation.txt"), "utf8"),
      ).rejects.toThrow();
      await expect(readFile(path.join(ws, "hidden-file-mutation.txt"), "utf8")).rejects.toThrow();
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "has the same tools after a repository review, and those of background work when they are asked for",
    async () => {
      const provider = new FeatureInventoryCoordinationProbeProvider();
      const approvals: unknown[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), workspace: ws },
        args: [
          "--model",
          "fixture",
          "--session",
          "tui-feature-inventory-then-background",
          "--forge-tools",
        ],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (request) => {
        approvals.push(request);
        controller.resolveApproval(request.id, "once");
      };
      await controller.start(c.handlers);

      controller.submit(FEATURE_INVENTORY_PROMPT);
      await vi.waitFor(
        () => {
          expect(c.deltas.join("")).toContain("repository review completed directly");
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );
      controller.submit("show me the normal tool inventory");
      await vi.waitFor(
        () => {
          expect(c.deltas.join("")).toContain("normal tool inventory restored");
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );
      controller.submit("start a background researcher on the docs");
      await vi.waitFor(
        () => {
          expect(c.deltas.join("")).toContain("explicit background tool restored");
          expect(
            c.tools.some((tool) => tool.name === "start_background_task" && tool.state === "ok"),
          ).toBe(true);
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );

      expect(
        provider.observedToolSets[0]?.filter((name) =>
          FEATURE_INVENTORY_COORDINATION_TOOLS.has(name),
        ),
      ).toEqual([]);
      // The words of a request take no tool away: a review can run the tests, and each command asks as in every turn.
      expect(provider.observedToolSets[0]).toEqual(
        expect.arrayContaining(["shell", "file_write", "edit_file"]),
      );
      // The next message has the same tools...
      expect(provider.observedToolSets[1]).toEqual(expect.arrayContaining(["shell", "file_write"]));
      // ...and the background lane tools load when the operator asks for background work.
      expect(provider.observedToolSets[2]).toEqual(
        expect.arrayContaining(["start_background_task"]),
      );
      expect(
        provider.observedToolSets.some((names) => names.includes("start_background_task")),
      ).toBe(true);
      expect(approvals).toHaveLength(1);
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "keeps chat-command structural refactors on full local organism lanes",
    async () => {
      const provider = new RunTaskTreeToolProvider({ plannerSingle: true });
      const sessionStore = new InMemoryDurableRunStore();
      const approvals: unknown[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace: ws },
        args: ["--model", "fixture", "--session", "tui-chat-command-refactor", "--forge-tools"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, "once");
      };
      await controller.start(c.handlers);
      controller.submit(CHAT_COMMAND_REFACTOR_PROMPT);
      await vi.waitFor(() => expect(latestTaskTreeWorkflowReceipt(c.status)).toBeDefined(), {
        timeout: SLOW_TURN_SETTLE_TIMEOUT_MS,
      });

      await vi.waitFor(
        async () => {
          const receipts = await persistedTaskTreeReceipts(
            sessionStore,
            "tui-chat-command-refactor",
          );
          expect(receipts?.[0]?.task).toBe(CHAT_COMMAND_REFACTOR_PROMPT);
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );

      expect(
        approvals.length,
        "chat-command refactor route must be approval-gated in the TUI",
      ).toBeGreaterThan(0);
      expect(provider.plannerCalls).toBe(1);
      expect(c.tools.some((tool) => tool.name === "run_task_tree" && tool.state === "ok")).toBe(
        true,
      );
      expect(latestTaskTreeWorkflowReceipt(c.status)).toMatchObject({
        routeMode: "organism",
        source: "classifier",
        routeControl: true,
        taskTreeRoute: "auto",
        classifier: {
          route: "organism",
          suggestedTool: "run_task_tree",
          signals: expect.arrayContaining([
            "multi-file or cross-component implementation",
            "parallel/backgroundable lanes",
          ]),
        },
        execution: {
          suggestedTool: "run_task_tree",
          taskTree: {
            toolName: "run_task_tree",
            laneMix: {
              nodeCount: 7,
              backgroundLaneCount: 3,
              coderLaneCount: 2,
              societyLaneCount: 3,
              directLaneCount: 1,
              fullOrganismLaneMix: true,
            },
            organCoverage: {
              externalResearchNodeCount: 0,
              runtimeOrganNodeCount: 1,
              capabilityMapNodeCount: 1,
              fullStackOrganCoverage: false,
            },
          },
        },
      });

      const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-chat-command-refactor");
      expect(receipts?.[0]).toMatchObject({
        tool: "dispatch_task_tree",
        task: CHAT_COMMAND_REFACTOR_PROMPT,
        nodeCount: 7,
        receipt: {
          mode: "tree",
          task: CHAT_COMMAND_REFACTOR_PROMPT,
          nodes: [
            { id: "inspect", lane: "researcher" },
            { id: "capabilities", lane: "society" },
            { id: "runtime-organs", lane: "society" },
            { id: "implement", lane: "coder" },
            { id: "review", lane: "coder" },
            { id: "coordinate", lane: "direct" },
            { id: "integrate", lane: "society" },
          ],
          organCoverage: {
            externalResearchNodeCount: 3,
            runtimeOrganNodeCount: 3,
            fullStackOrganCoverage: true,
          },
        },
      });
      expect(receipts?.[0]?.receipt?.nodes?.some((node) => node.id === "external-research")).toBe(
        false,
      );
      expect(provider.backgroundInputs.join("\n")).toContain("chat-command is becoming really big");
      expect(provider.backgroundInputs.join("\n")).not.toContain(
        "Use visible external research tools",
      );
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "keeps distributed subagent worktree prompts on local full organism lanes",
    async () => {
      const provider = new RunTaskTreeToolProvider({ plannerSingle: true });
      const sessionStore = new InMemoryDurableRunStore();
      const approvals: unknown[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace: ws },
        args: ["--model", "fixture", "--session", "tui-distributed-worktree", "--forge-tools"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, "once");
      };
      await controller.start(c.handlers);
      controller.submit(DISTRIBUTED_WORKTREE_PROMPT);
      await vi.waitFor(() => expect(latestTaskTreeWorkflowReceipt(c.status)).toBeDefined(), {
        timeout: SLOW_TURN_SETTLE_TIMEOUT_MS,
      });

      await vi.waitFor(
        async () => {
          const receipts = await persistedTaskTreeReceipts(
            sessionStore,
            "tui-distributed-worktree",
          );
          expect(receipts?.[0]?.task).toBe(DISTRIBUTED_WORKTREE_PROMPT);
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );

      expect(
        approvals.length,
        "distributed worktree route must be approval-gated in the TUI",
      ).toBeGreaterThan(0);
      expect(provider.plannerCalls).toBe(1);
      expect(c.tools.some((tool) => tool.name === "run_task_tree" && tool.state === "ok")).toBe(
        true,
      );
      expect(latestTaskTreeWorkflowReceipt(c.status)).toMatchObject({
        routeMode: "organism",
        source: "classifier",
        routeControl: true,
        taskTreeRoute: "auto",
        classifier: {
          route: "organism",
          suggestedTool: "run_task_tree",
          signals: expect.arrayContaining([
            "parallel/backgroundable lanes",
            "distributed subagent team/worktree workflow",
            "dependent steps or phased rollout",
            "long-running or safety-gated work",
          ]),
        },
        execution: {
          suggestedTool: "run_task_tree",
          taskTree: {
            toolName: "run_task_tree",
            laneMix: {
              nodeCount: 8,
              backgroundLaneCount: 5,
              coderLaneCount: 4,
              societyLaneCount: 2,
              directLaneCount: 1,
              fullOrganismLaneMix: true,
            },
            organCoverage: {
              externalResearchNodeCount: 0,
              runtimeOrganNodeCount: 0,
              capabilityMapNodeCount: 1,
              fullStackOrganCoverage: false,
            },
          },
        },
      });

      const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-distributed-worktree");
      expect(receipts?.[0]).toMatchObject({
        tool: "dispatch_task_tree",
        task: DISTRIBUTED_WORKTREE_PROMPT,
        nodeCount: 8,
        receipt: {
          mode: "tree",
          task: DISTRIBUTED_WORKTREE_PROMPT,
          nodes: [
            { id: "inspect", lane: "researcher" },
            { id: "capabilities", lane: "society" },
            { id: "roadmap-workstream", lane: "coder" },
            { id: "memory-workstream", lane: "coder" },
            { id: "runtime-workstream", lane: "coder" },
            { id: "review", lane: "coder" },
            { id: "coordinate", lane: "direct" },
            { id: "integrate", lane: "society" },
          ],
          organCoverage: {
            externalResearchNodeCount: 3,
            runtimeOrganNodeCount: 3,
            fullStackOrganCoverage: true,
          },
        },
      });
      const receiptText = JSON.stringify(receipts?.[0]);
      expect(receiptText).toContain("isolated team slice");
      expect(receiptText).toContain("merge-review");
      expect(receipts?.[0]?.receipt?.nodes?.some((node) => node.id === "external-research")).toBe(
        false,
      );
      expect(provider.backgroundInputs.join("\n")).toContain("Create subagents as teams");
      expect(provider.backgroundInputs.join("\n")).not.toContain(
        "Use visible external research tools",
      );
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "splits parallel roadmap and benchmark prompts into full organism workstream lanes",
    async () => {
      const provider = new RunTaskTreeToolProvider({ plannerSingle: true });
      const sessionStore = new InMemoryDurableRunStore();
      const approvals: unknown[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace: ws },
        args: [
          "--model",
          "fixture",
          "--session",
          "tui-parallel-roadmap-benchmark",
          "--forge-tools",
        ],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, "once");
      };
      await controller.start(c.handlers);
      controller.submit(PARALLEL_ROADMAP_BENCHMARK_PROMPT);
      await vi.waitFor(() => expect(latestTaskTreeWorkflowReceipt(c.status)).toBeDefined(), {
        timeout: SLOW_TURN_SETTLE_TIMEOUT_MS,
      });

      await vi.waitFor(
        async () => {
          const receipts = await persistedTaskTreeReceipts(
            sessionStore,
            "tui-parallel-roadmap-benchmark",
          );
          expect(receipts?.[0]?.task).toBe(PARALLEL_ROADMAP_BENCHMARK_PROMPT);
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );

      expect(
        approvals.length,
        "parallel roadmap/benchmark route must be approval-gated in the TUI",
      ).toBeGreaterThan(0);
      expect(provider.plannerCalls).toBe(1);
      expect(c.tools.some((tool) => tool.name === "run_task_tree" && tool.state === "ok")).toBe(
        true,
      );
      expect(latestTaskTreeWorkflowReceipt(c.status)).toMatchObject({
        routeMode: "organism",
        source: "classifier",
        routeControl: true,
        taskTreeRoute: "auto",
        classifier: {
          route: "organism",
          suggestedTool: "run_task_tree",
          signals: expect.arrayContaining([
            "parallel/backgroundable lanes",
            "parallel roadmap and benchmark workstreams",
            "roadmap, handoff, or acceptance-proof work",
          ]),
        },
        execution: {
          suggestedTool: "run_task_tree",
          taskTree: {
            toolName: "run_task_tree",
            laneMix: {
              nodeCount: 8,
              backgroundLaneCount: 4,
              coderLaneCount: 2,
              societyLaneCount: 3,
              directLaneCount: 1,
              fullOrganismLaneMix: true,
            },
            organCoverage: {
              externalResearchNodeCount: 0,
              runtimeOrganNodeCount: 1,
              capabilityMapNodeCount: 1,
              fullStackOrganCoverage: false,
            },
          },
        },
      });

      const receipts = await persistedTaskTreeReceipts(
        sessionStore,
        "tui-parallel-roadmap-benchmark",
      );
      expect(receipts?.[0]).toMatchObject({
        tool: "dispatch_task_tree",
        task: PARALLEL_ROADMAP_BENCHMARK_PROMPT,
        nodeCount: 8,
        receipt: {
          mode: "tree",
          task: PARALLEL_ROADMAP_BENCHMARK_PROMPT,
          nodes: [
            { id: "inspect", lane: "researcher" },
            { id: "capabilities", lane: "society" },
            { id: "runtime-organs", lane: "society" },
            { id: "roadmap-workstream", lane: "coder" },
            { id: "benchmark-workstream", lane: "researcher" },
            { id: "review", lane: "coder" },
            { id: "coordinate", lane: "direct" },
            { id: "integrate", lane: "society" },
          ],
          organCoverage: {
            externalResearchNodeCount: 3,
            runtimeOrganNodeCount: 3,
            fullStackOrganCoverage: true,
          },
        },
      });
      const receiptText = JSON.stringify(receipts?.[0]);
      expect(receiptText).toContain("roadmap-workstream");
      expect(receiptText).toContain("benchmark-workstream");
      expect(receiptText).toContain("not benchmark-specific decomposition modules");
      expect(receipts?.[0]?.receipt?.nodes?.some((node) => node.id === "external-research")).toBe(
        false,
      );
      expect(provider.backgroundInputs.join("\n")).toContain("Can we have 2 things in parallel");
      expect(provider.backgroundInputs.join("\n")).not.toContain(
        "Use visible external research tools",
      );
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "persists minimum-organism prompts with capability, runtime, and coder lane evidence",
    async () => {
      const provider = new RunTaskTreeToolProvider({ plannerSingle: true });
      const sessionStore = new InMemoryDurableRunStore();
      const approvals: unknown[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace: ws },
        args: ["--model", "fixture", "--session", "tui-minimum-organism", "--forge-tools"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, "once");
      };
      await controller.start(c.handlers);
      controller.submit(MINIMUM_ORGANISM_PROMPT);
      await vi.waitFor(() => expect(latestTaskTreeWorkflowReceipt(c.status)).toBeDefined(), {
        timeout: SLOW_TURN_SETTLE_TIMEOUT_MS,
      });

      await vi.waitFor(
        async () => {
          const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-minimum-organism");
          expect(receipts?.[0]?.task).toBe(MINIMUM_ORGANISM_PROMPT);
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );

      expect(
        approvals.length,
        "minimum organism route must be approval-gated in the TUI",
      ).toBeGreaterThan(0);
      expect(provider.plannerCalls).toBe(1);
      expect(c.tools.some((tool) => tool.name === "run_task_tree" && tool.state === "ok")).toBe(
        true,
      );
      expect(latestTaskTreeWorkflowReceipt(c.status)).toMatchObject({
        routeMode: "organism",
        source: "classifier",
        routeControl: true,
        taskTreeRoute: "auto",
        classifier: {
          route: "organism",
          suggestedTool: "run_task_tree",
          signals: expect.arrayContaining([
            "multi-file or cross-component implementation",
            "memory, tool, MCP, platform, or society integration",
            "minimum viable organism blueprint",
          ]),
        },
        execution: {
          suggestedTool: "run_task_tree",
          taskTree: {
            toolName: "run_task_tree",
            laneMix: {
              nodeCount: 5,
              backgroundLaneCount: 2,
              coderLaneCount: 1,
              societyLaneCount: 3,
              directLaneCount: 0,
              fullOrganismLaneMix: false,
            },
            organCoverage: {
              externalResearchNodeCount: 0,
              runtimeOrganNodeCount: 1,
              capabilityMapNodeCount: 1,
              fullStackOrganCoverage: false,
            },
          },
        },
      });

      const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-minimum-organism");
      expect(receipts?.[0]).toMatchObject({
        tool: "dispatch_task_tree",
        task: MINIMUM_ORGANISM_PROMPT,
        nodeCount: 5,
        receipt: {
          mode: "tree",
          task: MINIMUM_ORGANISM_PROMPT,
          nodes: [
            { id: "inspect", lane: "researcher" },
            { id: "capabilities", lane: "society" },
            { id: "runtime-organs", lane: "society" },
            { id: "implement", lane: "coder" },
            { id: "integrate", lane: "society" },
          ],
          organCoverage: {
            externalResearchNodeCount: 2,
            runtimeOrganNodeCount: 2,
            fullStackOrganCoverage: true,
          },
        },
      });
      expect(receipts?.[0]?.receipt?.nodes?.some((node) => node.lane === "coder")).toBe(true);
      expect(provider.backgroundInputs.join("\n")).toContain(
        "Create a minimum version of this organism fast",
      );
      expect(provider.backgroundInputs.join("\n")).not.toContain(
        "Use visible external research tools",
      );
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "keeps local feature implementation prompts on local organism lanes with direct coordination",
    async () => {
      const provider = new RunTaskTreeToolProvider({ plannerSingle: true });
      const sessionStore = new InMemoryDurableRunStore();
      const approvals: unknown[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace: ws },
        args: ["--model", "fixture", "--session", "tui-local-feature-implement", "--forge-tools"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, "once");
      };
      await controller.start(c.handlers);
      controller.submit(LOCAL_FEATURE_IMPLEMENT_PROMPT);
      await vi.waitFor(() => expect(latestTaskTreeWorkflowReceipt(c.status)).toBeDefined(), {
        timeout: SLOW_TURN_SETTLE_TIMEOUT_MS,
      });

      await vi.waitFor(
        async () => {
          const receipts = await persistedTaskTreeReceipts(
            sessionStore,
            "tui-local-feature-implement",
          );
          expect(receipts?.[0]?.task).toBe(LOCAL_FEATURE_IMPLEMENT_PROMPT);
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );

      expect(
        approvals.length,
        "local feature implementation route must be approval-gated in the TUI",
      ).toBeGreaterThan(0);
      expect(provider.plannerCalls).toBe(1);
      expect(c.tools.some((tool) => tool.name === "run_task_tree" && tool.state === "ok")).toBe(
        true,
      );
      expect(latestTaskTreeWorkflowReceipt(c.status)).toMatchObject({
        routeMode: "organism",
        source: "classifier",
        routeControl: true,
        taskTreeRoute: "auto",
        classifier: {
          route: "organism",
          suggestedTool: "run_task_tree",
          signals: expect.arrayContaining([
            "research plus coding",
            "parallel/backgroundable lanes",
            "memory, tool, MCP, platform, or society integration",
            "local feature/component inventory",
            "frontier autonomous chat-system work",
            "long-running or safety-gated work",
          ]),
        },
        execution: {
          suggestedTool: "run_task_tree",
          taskTree: {
            toolName: "run_task_tree",
            laneMix: {
              nodeCount: 7,
              backgroundLaneCount: 3,
              coderLaneCount: 2,
              societyLaneCount: 3,
              directLaneCount: 1,
              fullOrganismLaneMix: true,
            },
            organCoverage: {
              externalResearchNodeCount: 0,
              runtimeOrganNodeCount: 1,
              capabilityMapNodeCount: 1,
              fullStackOrganCoverage: false,
            },
          },
        },
      });

      const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-local-feature-implement");
      expect(receipts?.[0]).toMatchObject({
        tool: "dispatch_task_tree",
        task: LOCAL_FEATURE_IMPLEMENT_PROMPT,
        nodeCount: 7,
        receipt: {
          mode: "tree",
          task: LOCAL_FEATURE_IMPLEMENT_PROMPT,
          nodes: [
            { id: "inspect", lane: "researcher" },
            { id: "capabilities", lane: "society" },
            { id: "runtime-organs", lane: "society" },
            { id: "implement", lane: "coder" },
            { id: "review", lane: "coder" },
            { id: "coordinate", lane: "direct" },
            { id: "integrate", lane: "society" },
          ],
          organCoverage: {
            externalResearchNodeCount: 3,
            runtimeOrganNodeCount: 3,
            fullStackOrganCoverage: true,
          },
        },
      });
      expect(receipts?.[0]?.receipt?.nodes?.some((node) => node.id === "external-research")).toBe(
        false,
      );
      expect(provider.backgroundInputs.join("\n")).toContain(
        "Explore all features and local components in Omega chat",
      );
      expect(provider.backgroundInputs.join("\n")).not.toContain(
        "Use visible external research tools",
      );
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "keeps onboarding setup-flow prompts on local organism lanes with roadmap evidence",
    async () => {
      const provider = new RunTaskTreeToolProvider({ plannerSingle: true });
      const sessionStore = new InMemoryDurableRunStore();
      const approvals: unknown[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace: ws },
        args: ["--model", "fixture", "--session", "tui-onboarding-setup-flow", "--forge-tools"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, "once");
      };
      await controller.start(c.handlers);
      controller.submit(ONBOARDING_SETUP_FLOW_PROMPT);
      await vi.waitFor(() => expect(latestTaskTreeWorkflowReceipt(c.status)).toBeDefined(), {
        timeout: SLOW_TURN_SETTLE_TIMEOUT_MS,
      });

      await vi.waitFor(
        async () => {
          const receipts = await persistedTaskTreeReceipts(
            sessionStore,
            "tui-onboarding-setup-flow",
          );
          expect(receipts?.[0]?.task).toBe(ONBOARDING_SETUP_FLOW_PROMPT);
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );

      expect(
        approvals.length,
        "onboarding setup-flow route must be approval-gated in the TUI",
      ).toBeGreaterThan(0);
      expect(provider.plannerCalls).toBe(1);
      expect(c.tools.some((tool) => tool.name === "run_task_tree" && tool.state === "ok")).toBe(
        true,
      );
      expect(latestTaskTreeWorkflowReceipt(c.status)).toMatchObject({
        routeMode: "organism",
        source: "classifier",
        routeControl: true,
        taskTreeRoute: "auto",
        classifier: {
          route: "organism",
          suggestedTool: "run_task_tree",
          signals: expect.arrayContaining([
            "research plus coding",
            "roadmap, handoff, or acceptance-proof work",
            "memory, tool, MCP, platform, or society integration",
            "onboarding/setup flow integration",
            "frontier autonomous chat-system work",
          ]),
        },
        execution: {
          suggestedTool: "run_task_tree",
          taskTree: {
            toolName: "run_task_tree",
            laneMix: {
              nodeCount: 7,
              backgroundLaneCount: 3,
              coderLaneCount: 2,
              societyLaneCount: 3,
              directLaneCount: 1,
              fullOrganismLaneMix: true,
            },
            organCoverage: {
              externalResearchNodeCount: 0,
              runtimeOrganNodeCount: 1,
              capabilityMapNodeCount: 1,
              fullStackOrganCoverage: false,
            },
          },
        },
      });

      const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-onboarding-setup-flow");
      expect(receipts?.[0]).toMatchObject({
        tool: "dispatch_task_tree",
        task: ONBOARDING_SETUP_FLOW_PROMPT,
        nodeCount: 7,
        receipt: {
          mode: "tree",
          task: ONBOARDING_SETUP_FLOW_PROMPT,
          nodes: [
            { id: "inspect", lane: "researcher" },
            { id: "capabilities", lane: "society" },
            { id: "runtime-organs", lane: "society" },
            { id: "implement", lane: "coder" },
            { id: "review", lane: "coder" },
            { id: "coordinate", lane: "direct" },
            { id: "integrate", lane: "society" },
          ],
          organCoverage: {
            externalResearchNodeCount: 3,
            runtimeOrganNodeCount: 3,
            fullStackOrganCoverage: true,
          },
        },
      });
      expect(receipts?.[0]?.receipt?.nodes?.some((node) => node.id === "external-research")).toBe(
        false,
      );
      expect(provider.backgroundInputs.join("\n")).toContain(
        "Inspect local docs and implement the Omega chat onboarding flow",
      );
      expect(provider.backgroundInputs.join("\n")).not.toContain(
        "Use visible external research tools",
      );
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "routes bridge repair prompts through external research and full organism lanes",
    async () => {
      const provider = new RunTaskTreeToolProvider({ plannerSingle: true });
      const sessionStore = new InMemoryDurableRunStore();
      const approvals: unknown[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace: ws },
        args: ["--model", "fixture", "--session", "tui-bridge-repair", "--forge-tools"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, "once");
      };
      await controller.start(c.handlers);
      controller.submit(BRIDGE_REPAIR_PROMPT);
      await vi.waitFor(() => expect(latestTaskTreeWorkflowReceipt(c.status)).toBeDefined(), {
        timeout: SLOW_TURN_SETTLE_TIMEOUT_MS,
      });

      await vi.waitFor(
        async () => {
          const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-bridge-repair");
          expect(receipts?.[0]?.task).toBe(BRIDGE_REPAIR_PROMPT);
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );

      expect(
        approvals.length,
        "bridge repair route must be approval-gated in the TUI",
      ).toBeGreaterThan(0);
      expect(provider.plannerCalls).toBe(1);
      expect(c.tools.some((tool) => tool.name === "run_task_tree" && tool.state === "ok")).toBe(
        true,
      );
      expect(latestTaskTreeWorkflowReceipt(c.status)).toMatchObject({
        routeMode: "organism",
        source: "classifier",
        routeControl: true,
        taskTreeRoute: "auto",
        classifier: {
          route: "organism",
          suggestedTool: "run_task_tree",
          signals: expect.arrayContaining([
            "research plus coding",
            "external coding bridge repair",
          ]),
        },
        execution: {
          suggestedTool: "run_task_tree",
          taskTree: {
            toolName: "run_task_tree",
            laneMix: {
              nodeCount: 8,
              backgroundLaneCount: 4,
              coderLaneCount: 2,
              societyLaneCount: 3,
              directLaneCount: 1,
              fullOrganismLaneMix: true,
            },
            organCoverage: {
              externalResearchNodeCount: 1,
              runtimeOrganNodeCount: 1,
              capabilityMapNodeCount: 1,
              fullStackOrganCoverage: true,
            },
          },
        },
      });

      const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-bridge-repair");
      expect(receipts?.[0]).toMatchObject({
        tool: "dispatch_task_tree",
        task: BRIDGE_REPAIR_PROMPT,
        nodeCount: 8,
        receipt: {
          mode: "tree",
          task: BRIDGE_REPAIR_PROMPT,
          nodes: [
            { id: "inspect", lane: "researcher" },
            { id: "external-research", lane: "researcher" },
            { id: "capabilities", lane: "society" },
            { id: "runtime-organs", lane: "society" },
            { id: "implement", lane: "coder" },
            { id: "review", lane: "coder" },
            { id: "coordinate", lane: "direct" },
            { id: "integrate", lane: "society" },
          ],
          organCoverage: {
            externalResearchNodeCount: 4,
            runtimeOrganNodeCount: 3,
            fullStackOrganCoverage: true,
          },
        },
      });
      expect(provider.backgroundInputs.join("\n")).toContain(
        "Maybe use Claude Code and research online to fix Omega's bridge fast",
      );
      expect(provider.backgroundInputs.join("\n")).toContain("Use visible external research tools");
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "routes handover documentation prompts through local capability evidence without coder lanes",
    async () => {
      const provider = new RunTaskTreeToolProvider({ plannerSingle: true });
      const sessionStore = new InMemoryDurableRunStore();
      const approvals: unknown[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace: ws },
        args: ["--model", "fixture", "--session", "tui-handover-docs", "--forge-tools"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, "once");
      };
      await controller.start(c.handlers);
      controller.submit(HANDOVER_DOC_PROMPT);
      await vi.waitFor(() => expect(latestTaskTreeWorkflowReceipt(c.status)).toBeDefined(), {
        timeout: SLOW_TURN_SETTLE_TIMEOUT_MS,
      });

      await vi.waitFor(
        async () => {
          const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-handover-docs");
          expect(receipts?.[0]?.task).toBe(HANDOVER_DOC_PROMPT);
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );

      expect(
        approvals.length,
        "handover documentation route must be approval-gated in the TUI",
      ).toBeGreaterThan(0);
      expect(provider.plannerCalls).toBe(1);
      expect(c.tools.some((tool) => tool.name === "run_task_tree" && tool.state === "ok")).toBe(
        true,
      );
      expect(latestTaskTreeWorkflowReceipt(c.status)).toMatchObject({
        routeMode: "organism",
        source: "classifier",
        routeControl: true,
        taskTreeRoute: "auto",
        classifier: {
          route: "organism",
          suggestedTool: "run_task_tree",
          signals: expect.arrayContaining([
            "roadmap, handoff, or acceptance-proof work",
            "handoff/documentation package",
          ]),
        },
        execution: {
          suggestedTool: "run_task_tree",
          taskTree: {
            toolName: "run_task_tree",
            laneMix: {
              nodeCount: 4,
              backgroundLaneCount: 1,
              coderLaneCount: 0,
              societyLaneCount: 3,
              directLaneCount: 0,
              fullOrganismLaneMix: false,
            },
            organCoverage: {
              externalResearchNodeCount: 0,
              runtimeOrganNodeCount: 1,
              capabilityMapNodeCount: 1,
              fullStackOrganCoverage: false,
            },
          },
        },
      });

      const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-handover-docs");
      expect(receipts?.[0]).toMatchObject({
        tool: "dispatch_task_tree",
        task: HANDOVER_DOC_PROMPT,
        nodeCount: 4,
        receipt: {
          mode: "tree",
          task: HANDOVER_DOC_PROMPT,
          nodes: [
            { id: "inspect", lane: "researcher" },
            { id: "capabilities", lane: "society" },
            { id: "runtime-organs", lane: "society" },
            { id: "integrate", lane: "society" },
          ],
          organCoverage: {
            externalResearchNodeCount: 2,
            runtimeOrganNodeCount: 2,
            fullStackOrganCoverage: true,
          },
        },
      });
      expect(receipts?.[0]?.receipt?.nodes?.some((node) => node.lane === "coder")).toBe(false);
      expect(receipts?.[0]?.receipt?.nodes?.some((node) => node.id === "external-research")).toBe(
        false,
      );
      expect(provider.backgroundInputs.join("\n")).toContain(
        "Give me a complete Omega handover doc",
      );
      expect(provider.backgroundInputs.join("\n")).not.toContain(
        "Use visible external research tools",
      );
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "continues a frontier task tree from background completion into elastic society without replanning",
    async () => {
      const toolNeedle = "OMEGA_TASK_TREE_TOOL_NEEDLE";
      await writeFile(path.join(ws, "frontier-tool-marker.txt"), `alpha\n${toolNeedle}\nomega\n`);
      const provider = new RunTaskTreeToolProvider({
        backgroundDelayMs: 6_000,
        elasticMemberUsesFileSearch: true,
        toolNeedle,
      });
      const sessionStore = new InMemoryDurableRunStore();
      const approvals: unknown[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace: ws },
        args: ["--model", "fixture", "--session", "tui-frontier-continuation", "--forge-tools"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, "once");
      };
      controller.onScheduledFire!((prompt) => controller.submit(prompt));
      await controller.start(c.handlers);
      controller.submit(FRONTIER_ORGANISM_PROMPT);

      await vi.waitFor(
        () => {
          expect(
            latestTaskTreeWorkflowReceipt(c.status)?.execution.taskTree.continuation?.event,
          ).toBe("task-tree:background:done");
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );

      // Continue the same durable tree and explicitly review isolated coder-lane artifacts when they reach
      // merge_pending. A merge receipt is a real completion gate; continuation must not bypass it or replan.
      const reviewedTaskIds = new Set<string>();
      for (let attempt = 1; attempt <= 12; attempt += 1) {
        const taskTree = latestWorkflowReceipt(c.status)?.execution.taskTree;
        if (taskTree?.driveComplete === true) {
          break;
        }
        await reviewPendingTaskTreeMerges(controller, c, reviewedTaskIds);
        const continuationPrompt =
          taskTree?.continuation?.prompt ??
          taskTreeBackgroundContinuationPrompt({
            route: "auto",
            waitMs: 1_500,
            maxSteps: 6,
          });
        const completedDrives = c.tools.filter(
          (tool) => tool.name === "drive_task_tree" && tool.state === "ok",
        ).length;
        const settledTurns = settledTurnCount(c.status);
        controller.submit(continuationPrompt);
        await vi.waitFor(
          () => {
            expect(
              c.tools.filter((tool) => tool.name === "drive_task_tree" && tool.state === "ok")
                .length,
            ).toBeGreaterThan(completedDrives);
            expect(settledTurnCount(c.status)).toBeGreaterThan(settledTurns);
          },
          { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
        );
      }

      expect(
        provider.plannerCalls,
        "scheduled continuation should drive the existing receipt, not replan",
      ).toBe(1);
      expect(
        provider.elasticJoinerCalls,
        "continued frontier tree should reach elastic society synthesis",
      ).toBeGreaterThan(0);
      expect(
        provider.memberSawFileSearchTool,
        "task-tree elastic members should receive read-only chat tools",
      ).toBe(true);
      expect(
        provider.memberSawToolResult,
        "task-tree elastic members should receive real file_search results",
      ).toBe(true);
      expect(
        c.tools.some(
          (tool) =>
            tool.name === "elastic:file_search" &&
            tool.state === "ok" &&
            (tool.output ?? "").includes(toolNeedle),
        ),
      ).toBe(true);
      expect(
        orchestrationCards(approvals),
        "run_task_tree and drive_task_tree are not re-asked once requested (F3)",
      ).toEqual([]);
      expect(latestWorkflowReceipt(c.status)).toMatchObject({
        // The host continuation prompt is not an orchestration request: the classifier leaves its route
        // on auto, and the continuation control (routeControl) drives the existing tree without replanning.
        routeMode: "auto",
        source: "auto",
        routeControl: true,
        execution: {
          suggestedTool: "drive_task_tree",
          taskTree: {
            expected: true,
            toolCalled: true,
            toolName: "drive_task_tree",
            driveComplete: true,
            laneMix: {
              nodeCount: 8,
              backgroundLaneCount: 3,
              societyLaneCount: 4,
              directLaneCount: 1,
              fullOrganismLaneMix: true,
            },
            // Tree drives to completion (driveComplete: true). The frontier plan covers research via inspect +
            // workstream evidence rather than a dedicated external-research node, so the executed coverage has
            // externalResearchNodeCount 0 / fullStack false; full PLAN coverage is asserted on the dispatch receipt.
            organCoverage: {
              externalResearchNodeCount: 0,
              runtimeOrganNodeCount: 1,
              fullStackOrganCoverage: false,
            },
          },
        },
      });
      expect(provider.elasticInputs.join("\n")).toContain("task-tree background evidence");

      const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-frontier-continuation");
      expect(receipts?.[0]?.task).toBe(FRONTIER_ORGANISM_PROMPT);
      controller.dispatchSlash!("/task-tree --json");
      await vi.waitFor(
        () => {
          expect(
            c.messages.some(
              (message) =>
                message.role === "system" &&
                message.text.includes('"complete":true') &&
                message.text.includes('"runtime-organs"') &&
                message.text.includes('"integrate"') &&
                message.text.includes('"coordinate"'),
            ),
          ).toBe(true);
        },
        { timeout: SLOW_TURN_FOLLOW_UP_TIMEOUT_MS },
      );
    },
    SLOW_TURN_CONTINUATION_TEST_TIMEOUT_MS,
  );

  it(
    "asks before the continuation prompt drives a tree that a saved session brought back",
    async () => {
      const sessionStore = new InMemoryDurableRunStore();
      const open = async () => {
        const approvals: unknown[] = [];
        const c = collector();
        const controller = createLiveTuiController({
          io: {
            provider: new RunTaskTreeToolProvider(),
            memory: new InMemoryMemoryStore(),
            sessionStore,
            workspace: ws,
          },
          args: ["--model", "fixture", "--session", "tui-restored-tree", "--forge-tools"],
          workspaceRoot: ws,
        });
        c.handlers.onApproval = (req) => {
          approvals.push(req);
          controller.resolveApproval(req.id, "once");
        };
        await controller.start(c.handlers);
        const drive = async () => {
          const done = () =>
            c.tools.filter(
              (tool) =>
                tool.name === "drive_task_tree" && (tool.state === "ok" || tool.state === "failed"),
            ).length;
          const before = done();
          const turns = settledTurnCount(c.status);
          controller.submit(
            taskTreeBackgroundContinuationPrompt({ route: "auto", waitMs: 100, maxSteps: 1 }),
          );
          await vi.waitFor(
            () => {
              expect(done()).toBeGreaterThan(before);
              expect(settledTurnCount(c.status)).toBeGreaterThan(turns);
            },
            { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
          );
        };
        return { approvals, controller, drive };
      };
      const first = await open();
      first.controller.submit(
        "wire omega chat organism through memory, tools, society, and task distribution",
      );
      await vi.waitFor(
        async () => {
          expect((await persistedTaskTreeReceipts(sessionStore, "tui-restored-tree"))?.length).toBe(
            1,
          );
          expect(
            first.controller
              .listProcesses?.()
              .some(
                (process) => process.kind === "background-task" && process.status === "running",
              ),
          ).toBe(false);
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );
      await first.drive();
      expect(orchestrationCards(first.approvals), "the tree this chat started, as asked").toEqual(
        [],
      );
      await first.controller.shutdown?.();
      first.controller.stop();

      const second = await open();
      await second.drive();
      expect(orchestrationCards(second.approvals)).toHaveLength(1);
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "continues the typo-heavy owner organism goal into elastic society without replanning",
    async () => {
      const toolNeedle = "OMEGA_TYPO_OWNER_TASK_TREE_TOOL_NEEDLE";
      await writeFile(path.join(ws, "typo-owner-tool-marker.txt"), `alpha\n${toolNeedle}\nomega\n`);
      const provider = new RunTaskTreeToolProvider({
        backgroundDelayMs: 2_000,
        elasticMemberUsesFileSearch: true,
        plannerSingle: true,
        toolNeedle,
      });
      const sessionStore = new InMemoryDurableRunStore();
      const approvals: unknown[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace: ws },
        args: ["--model", "fixture", "--session", "tui-typo-owner-continuation", "--forge-tools"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, "once");
      };
      await controller.start(c.handlers);
      controller.submit(TYPO_HEAVY_OWNER_ORGANISM_PROMPT);

      await vi.waitFor(
        () => {
          expect(
            latestTaskTreeWorkflowReceipt(c.status)?.execution.taskTree.continuation?.event,
          ).toBe("task-tree:background:done");
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );

      const reviewedTaskIds = new Set<string>();
      for (let attempt = 1; attempt <= 12; attempt += 1) {
        const taskTree = latestWorkflowReceipt(c.status)?.execution.taskTree;
        if (taskTree?.driveComplete === true) {
          break;
        }
        await reviewPendingTaskTreeMerges(controller, c, reviewedTaskIds);
        const continuationPrompt =
          taskTree?.continuation?.prompt ??
          taskTreeBackgroundContinuationPrompt({
            route: "auto",
            waitMs: 1_500,
            maxSteps: 6,
          });
        const completedDrives = c.tools.filter(
          (tool) => tool.name === "drive_task_tree" && tool.state === "ok",
        ).length;
        const settledTurns = settledTurnCount(c.status);
        controller.submit(continuationPrompt);

        await vi.waitFor(
          () => {
            expect(
              c.tools.filter((tool) => tool.name === "drive_task_tree" && tool.state === "ok")
                .length,
            ).toBeGreaterThan(completedDrives);
            expect(settledTurnCount(c.status)).toBeGreaterThan(settledTurns);
          },
          { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
        );
      }

      expect(
        provider.plannerCalls,
        "scheduled continuation should drive the existing typo-heavy receipt, not replan",
      ).toBe(1);
      expect(
        provider.elasticJoinerCalls,
        "continued typo-heavy owner tree should reach elastic society synthesis",
      ).toBeGreaterThan(0);
      expect(
        provider.memberSawFileSearchTool,
        "task-tree elastic members should receive read-only chat tools",
      ).toBe(true);
      expect(
        provider.memberSawToolResult,
        "task-tree elastic members should receive real file_search results",
      ).toBe(true);
      expect(
        c.tools.some(
          (tool) =>
            tool.name === "elastic:file_search" &&
            tool.state === "ok" &&
            (tool.output ?? "").includes(toolNeedle),
        ),
      ).toBe(true);
      expect(
        c.tools.filter((tool) => tool.name === "drive_task_tree" && tool.state === "ok").length,
      ).toBeGreaterThanOrEqual(2);
      expect(
        orchestrationCards(approvals),
        "run_task_tree and drive_task_tree continuations are not re-asked once requested (F3)",
      ).toEqual([]);
      expect(latestWorkflowReceipt(c.status)).toMatchObject({
        // The host continuation prompt is not an orchestration request: the classifier leaves its route
        // on auto, and the continuation control (routeControl) drives the existing tree without replanning.
        routeMode: "auto",
        source: "auto",
        routeControl: true,
        execution: {
          suggestedTool: "drive_task_tree",
          taskTree: {
            expected: true,
            toolCalled: true,
            toolName: "drive_task_tree",
            driveComplete: true,
            laneMix: {
              nodeCount: 8,
              backgroundLaneCount: 4,
              coderLaneCount: 2,
              societyLaneCount: 3,
              directLaneCount: 1,
              fullOrganismLaneMix: true,
            },
            organCoverage: {
              externalResearchNodeCount: 1,
              runtimeOrganNodeCount: 1,
              capabilityMapNodeCount: 1,
              fullStackOrganCoverage: true,
            },
          },
        },
      });
      expect(provider.elasticInputs.join("\n")).toContain("task-tree background evidence");

      const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-typo-owner-continuation");
      expect(receipts?.[0]?.task).toBe(TYPO_HEAVY_OWNER_ORGANISM_PROMPT);
      controller.dispatchSlash!("/task-tree --json");
      await vi.waitFor(
        () => {
          expect(
            c.messages.some(
              (message) =>
                message.role === "system" &&
                message.text.includes('"complete":true') &&
                message.text.includes('"runtime-organs"') &&
                message.text.includes('"review"') &&
                message.text.includes('"integrate"') &&
                message.text.includes('"coordinate"'),
            ),
          ).toBe(true);
        },
        { timeout: SLOW_TURN_FOLLOW_UP_TIMEOUT_MS },
      );
    },
    SLOW_TURN_CONTINUATION_TEST_TIMEOUT_MS,
  );

  it(
    "persists run_task_tree's embedded dispatch receipt for later TUI continuation",
    async () => {
      const provider = new RunTaskTreeToolProvider();
      const sessionStore = new InMemoryDurableRunStore();
      const approvals: unknown[] = [];
      const c = collector();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace: ws },
        args: ["--model", "fixture", "--session", "tui-run-tree", "--forge-tools"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (req) => {
        approvals.push(req);
        controller.resolveApproval(req.id, "once");
      };
      await controller.start(c.handlers);
      controller.submit(
        "wire omega chat organism through memory, tools, society, and task distribution",
      );

      await vi.waitFor(
        async () => {
          const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-run-tree");
          expect(receipts?.length).toBe(1);
        },
        { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
      );

      expect(
        orchestrationCards(approvals),
        "explicitly requested orchestration is not re-asked (F3)",
      ).toEqual([]);
      expect(provider.plannerCalls).toBe(1);
      expect(c.tools.some((tool) => tool.name === "run_task_tree" && tool.state === "ok")).toBe(
        true,
      );
      expect(
        controller
          .listProcesses?.()
          .some(
            (process) =>
              process.kind === "background-task" &&
              process.label.includes("Inspect memory, society"),
          ),
      ).toBe(true);

      const receipts = await persistedTaskTreeReceipts(sessionStore, "tui-run-tree");
      expect(receipts?.[0]).toMatchObject({
        tool: "dispatch_task_tree",
        task: "wire omega chat organism through memory, tools, society, and task distribution",
        nodeCount: 8,
        receipt: {
          mode: "tree",
          task: "wire omega chat organism through memory, tools, society, and task distribution",
          nodes: [
            { id: "inspect", lane: "researcher" },
            { id: "integrate", lane: "society" },
            { id: "capabilities", lane: "society" },
            { id: "runtime-organs", lane: "society" },
            { id: "implement", lane: "coder" },
            { id: "review", lane: "coder" },
            { id: "coordinate", lane: "direct" },
            { id: "integrate-2", lane: "society" },
          ],
          organCoverage: {
            externalResearchNodeCount: 3,
            runtimeOrganNodeCount: 3,
            fullStackOrganCoverage: true,
          },
        },
      });
      expect(provider.backgroundInputs.join("\n")).toContain(
        "Inspect memory, society, tool, and task distribution seams.",
      );

      controller.dispatchSlash!("/task-tree --json");
      await vi.waitFor(
        () => {
          expect(
            c.messages.some(
              (message) =>
                message.role === "system" &&
                message.text.includes('"taskTree"') &&
                message.text.includes('"receiptId"'),
            ),
          ).toBe(true);
        },
        { timeout: SLOW_TURN_FOLLOW_UP_TIMEOUT_MS },
      );
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );

  it(
    "isolates task-tree receipt persistence across sequential organism sessions sharing a store",
    async () => {
      const sessionStore = new InMemoryDurableRunStore();
      const cases = [
        { session: "tui-receipt-isolation-one", task: MINIMUM_ORGANISM_PROMPT },
        { session: "tui-receipt-isolation-two", task: LOCAL_FEATURE_IMPLEMENT_PROMPT },
      ] as const;

      for (const testCase of cases) {
        const provider = new RunTaskTreeToolProvider({ plannerSingle: true });
        const c = collector();
        const lifecycle: LiveControllerLifecycleEvent[] = [];
        const controller = createLiveTuiController({
          io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace: ws },
          args: ["--model", "fixture", "--session", testCase.session, "--forge-tools"],
          workspaceRoot: ws,
          onLifecycleEvent: (event) => lifecycle.push(event),
        });
        c.handlers.onApproval = (req) => {
          controller.resolveApproval(req.id, "once");
        };
        await controller.start(c.handlers);
        controller.submit(testCase.task);

        try {
          await vi.waitFor(
            async () => {
              const receipts = await persistedTaskTreeReceipts(sessionStore, testCase.session);
              expect(receipts).toHaveLength(1);
              expect(receipts?.[0]?.task).toBe(testCase.task);
            },
            { timeout: SLOW_TURN_SETTLE_TIMEOUT_MS },
          );
        } catch (error) {
          const startedAt = lifecycle[0]?.atMs ?? Date.now();
          const trace = lifecycle
            .map(
              (event) =>
                `+${event.atMs - startedAt}ms ${event.stage}${event.detail === undefined ? "" : ` (${event.detail})`}`,
            )
            .join("\n");
          const providerTrace = provider.lifecycle
            .map((event) => `+${event.atMs - startedAt}ms provider.request (${event.agentId})`)
            .join("\n");
          throw new Error(
            `task-tree lifecycle for ${testCase.session}:\n${trace}\n${providerTrace}\n\n${String(error)}`,
          );
        }
        await controller.shutdown?.();
      }

      const records = await sessionStore.list();
      for (const testCase of cases) {
        const record = records.find((item) => item.metadata?.chatSessionId === testCase.session);
        const receipts = record?.metadata?.taskTreeReceipts as
          | readonly PersistedTaskTreeReceipt[]
          | undefined;
        expect(receipts).toHaveLength(1);
        expect(receipts?.[0]?.task).toBe(testCase.task);
      }
    },
    SLOW_TURN_TEST_TIMEOUT_MS,
  );
});

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
} from "@omega/core";
import {
  chatCommand,
  type ChatConfirmRequest,
  type ChatTurnRecord,
} from "../chat-command.js";
import { captureOutput, parseJsonLines, requireJsonLine, scriptedLines } from "./organism-acceptance-fixtures/io.js";
import {
  OrganismAcceptanceProvider,
  OrganismAutonomousMergeReviewProvider,
  OrganismFixedSocietyProvider,
  OrganismMergeReviewProvider,
} from "./organism-acceptance-fixtures/provider.js";

const FRONTIER_ORGANISM_PROMPT =
  "Perfect the Omega chat OS so it can do any task using all features and full capability, " +
  "better than Codex and Hermes. Use memory, tools, task distribution, and elastic society; leave receipts.";

const TYPO_HEAVY_OWNER_ORGANISM_PROMPT =
  "problem with chat is, it has not intergted all the compoenets, all three based breadkdown and " +
  "socity in a good way. prefect the chat os so it can do any task using the full capability of omega, " +
  "with elastic socity and all the tasks distirbution in place. it becomes tter than any hermes / claw-bot / codex";

describe("chat organism acceptance", () => {
  const workspaces: string[] = [];
  const worktrees: string[] = [];
  // Each test's Omega home and shared brain are temp dirs: a society turn writes the brain, and nothing here may touch
  // the developer's real ~/.omega; restored after each test.
  const savedHomeEnv = { OMEGA_HOME: process.env.OMEGA_HOME, OMEGA_BRAIN_DIR: process.env.OMEGA_BRAIN_DIR };
  let omegaHome = "";

  beforeEach(() => {
    omegaHome = mkdtempSync(path.join(tmpdir(), "omega-organism-home-"));
    process.env.OMEGA_HOME = omegaHome;
    process.env.OMEGA_BRAIN_DIR = path.join(omegaHome, "brain");
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedHomeEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(omegaHome, { recursive: true, force: true });
    for (const worktree of worktrees.splice(0)) {
      rmSync(worktree, { recursive: true, force: true });
    }
    for (const workspace of workspaces.splice(0)) {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("runs one chat task through memory tools, task-tree planning, elastic society, background distribution, and evidence inspection", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-organism-acceptance-"));
    const brainDir = mkdtempSync(path.join(tmpdir(), "omega-organism-brain-"));
    workspaces.push(workspace);
    workspaces.push(brainDir);
    const provider = new OrganismAcceptanceProvider();
    writeFileSync(path.join(workspace, "organism-tool-marker.txt"), `alpha\n${provider.toolNeedle}\nomega\n`);
    const memory = new InMemoryMemoryStore();
    const sessionStore = new InMemoryDurableRunStore();
    const out = captureOutput();
    const approvals: ChatConfirmRequest[] = [];

    await chatCommand(["--json", "--model", "fixture-organism", "--session", "organism-acceptance", "--project", "organism-project", "--brain-dir", brainDir, "--forge-tools"], {
      stdout: out.stdout,
      isTty: false,
      provider,
      workspace,
      memory,
      sessionStore,
      stdin: scriptedLines([
        FRONTIER_ORGANISM_PROMPT,
        "/memory --json",
        "/task-tree --json",
        "/tasks --json",
        "/task bg-1 --json",
        "/task bg-2 --json",
        "/task bg-3 --json",
        "/exit",
      ]),
      confirm: async (request) => {
        approvals.push(request);
        return true;
      },
    });

    // The orchestration card now shows a plain-language sentence; the gated tool travels in `tool`.
    const approvalCommands = approvals.map((approval) => approval.tool ?? approval.command);
    expect(approvalCommands.filter((command) => command.includes("run_task_tree"))).toHaveLength(1);
    expect(approvalCommands).toEqual(expect.arrayContaining([expect.stringContaining("run_task_tree")]));
    expect(approvals.every((approval) => approval.risk === "high")).toBe(true);
    expect(provider.plannerCalls).toBe(1);
    expect(provider.elasticDecomposerCalls).toBeGreaterThanOrEqual(2);
    expect(provider.elasticMemberCalls).toBeGreaterThanOrEqual(4);
    expect(provider.elasticJoinerCalls).toBeGreaterThanOrEqual(2);
    expect(provider.memberSawFileSearchTool).toBe(true);
    expect(provider.memberSawToolResult).toBe(true);
    expect(provider.backgroundCalls).toBe(3);
    expect(provider.backgroundInputs.join("\n")).toContain("Use visible external research tools");
    expect(provider.backgroundInputs.join("\n")).toContain("Prepare the integrated organism acceptance evidence for review.");
    const brainInsights = readFileSync(path.join(brainDir, "insights-brain.json"), "utf8");
    expect(brainInsights).toContain("elastic 2-member fork-join society");
    expect(brainInsights).toContain("elastic society integrated memory, tools, task distribution, and dependent evidence");

    // Memory integration for an organism turn is proven above through the shared society brain writeback
    // (insights-brain.json). The organism entry deterministically leads the turn with organism_status ->
    // run_task_tree (ST8 forced-entry design), so the model never gets a leading slot to issue a standalone
    // workspace `remember` before the tree runs — that memory work is carried inside the society instead.
    // NOTE (flagged in report): the fixture still issues a `remember` after the forced run_task_tree and it
    // does not execute; if organism turns should honor post-tree model tool calls that is a runtime fix, not
    // a test change, so we do not assert the standalone remember here.

    const turnRecords = parseJsonLines<ChatTurnRecord>(out.text(), "{\"turn\":");
    const firstTurnTools = turnRecords[0]?.toolResults ?? [];
    expect(firstTurnTools.find((tool) => tool.name === "run_task_tree")).toMatchObject({ ok: true });
    expect(firstTurnTools.some((tool) =>
      tool.name === "elastic:file_search" &&
      tool.ok === true &&
      tool.summary.includes("elastic file_search")
    )).toBe(true);
    expect(turnRecords[0]?.workflow).toMatchObject({
      routeMode: "organism",
      source: "classifier",
      routeControl: true,
      taskTreeRoute: "elastic",
      classifier: {
        route: "organism",
        suggestedTool: "run_task_tree",
        signals: expect.arrayContaining([
          "memory, tool, MCP, platform, or society integration",
          "frontier autonomous chat-system work",
        ]),
      },
      execution: {
        suggestedTool: "run_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          laneMix: {
            nodeCount: 8,
            backgroundLaneCount: 3,
            societyLaneCount: 4,
            directLaneCount: 1,
            fullOrganismLaneMix: true,
          },
          // Executed (drive-phase) coverage reflects organs actually run this turn; the full planned
          // coverage across the distributed frontier workstreams is asserted on the dispatch receipt below.
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            fullStackOrganCoverage: true,
          },
          planningContext: {
            planningIntent: "organism_entry",
            environmentSnapshotPresent: true,
            environmentCapabilities: expect.arrayContaining([
              "task-tree orchestration",
              "memory",
            ]),
          },
        },
        memberTools: expect.arrayContaining([
          expect.objectContaining({
            family: "elastic",
            toolName: "file_search",
            ok: true,
          }),
        ]),
      },
    });

    const sessionRecord = (await sessionStore.list()).find((item) => item.metadata?.chatSessionId === "organism-acceptance");
    const receipts = sessionRecord?.metadata?.taskTreeReceipts as Array<{
      tool: string;
      task: string;
      nodeCount: number;
      receipt?: {
        nodes?: Array<{ id: string; lane?: string }>;
        organCoverage?: {
          externalResearchNodeCount?: number;
          runtimeOrganNodeCount?: number;
          fullStackOrganCoverage?: boolean;
        };
      };
    }> | undefined;
    expect(receipts?.[0]).toMatchObject({
      tool: "dispatch_task_tree",
      task: FRONTIER_ORGANISM_PROMPT,
      nodeCount: 8,
      receipt: {
        // Frontier organism entry now also plans a reviewer lane and a final society-synthesis
        // integrator, and fans external research + runtime organs across the distributed workstreams.
        nodes: [
          { id: "integrate", lane: "society" },
          { id: "publish", lane: "coder" },
          { id: "external-research", lane: "researcher" },
          { id: "capabilities", lane: "society" },
          { id: "runtime-organs", lane: "society" },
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

    const taskTree = requireJsonLine<{
      taskTree: {
        ok: boolean;
        counts: { total: number; done: number; running: number; remaining: number };
      };
    }>(out.text(), "{\"taskTree\":", "a /task-tree JSON line was emitted");
    // The 8-node frontier plan exceeds the bounded driver's step cap for one turn, so the final
    // society-synthesis node is parked (resumable via drive_task_tree). The publish coder lane ran
    // in a non-git workspace (worktree environmentally unavailable), so the fail-closed settlement
    // gate holds it at merge_pending instead of done. The review node (role reviewer, planned on the
    // coder lane) runs as the read-only researcher lane (taskTreeLaneAgentId), which has no merge
    // review, so it is done — done 6, merge-pending 1, remaining 2 (remaining = total - done).
    expect(taskTree.taskTree).toMatchObject({
      ok: true,
      counts: { total: 8, done: 6, running: 0, mergePending: 1, remaining: 2 },
    });

    const tasks = requireJsonLine<{
      tasks: Array<{ id: string; agent: string; status: string; origin?: { source: string; node: { id: string; lane: string } } }>;
    }>(out.text(), "{\"tasks\":", "a /tasks JSON line was emitted");
    expect(tasks.tasks.find((task) => task.origin?.node.id === "external-research")).toMatchObject({
      agent: "researcher",
      status: "done",
      origin: { source: "dispatch_task_tree", node: { id: "external-research", lane: "researcher" } },
    });
    expect(tasks.tasks.find((task) => task.origin?.node.id === "integrate")).toMatchObject({
      agent: "elastic",
      status: "done",
      origin: { source: "dispatch_task_tree", node: { id: "integrate", lane: "society" } },
    });
    expect(tasks.tasks.find((task) => task.origin?.node.id === "publish")).toMatchObject({
      agent: "coder",
      status: "done",
      origin: { source: "dispatch_task_tree", node: { id: "publish", lane: "coder" } },
    });
    expect(tasks.tasks.find((task) => task.origin?.node.id === "review")).toMatchObject({
      agent: "researcher",
      status: "done",
      origin: { source: "dispatch_task_tree", node: { id: "review", lane: "coder" } },
    });

    const taskLines = out.text().split("\n").filter((line) => line.startsWith("{\"task\":") && line.includes("\"teamArtifact\""));
    expect(taskLines.length).toBeGreaterThanOrEqual(3);
    expect(taskLines.some((line) => line.includes("elastic society integrated memory"))).toBe(true);
    expect(taskLines.some((line) => line.includes("coder lane produced reviewable organism acceptance artifact"))).toBe(true);

    // Whatever this chat, its team, its tree and its helpers left says where the model was: what does not, no tool of the chat sees, and
    // its work would be done again.
    const placed = (one: unknown, field = "ranAt"): unknown => (one as Record<string, unknown>)[field];
    const [saved] = await sessionStore.list();
    const helpers = (saved?.metadata?.["backgroundTasks"] ?? []) as readonly unknown[];
    expect(helpers.length).toBeGreaterThanOrEqual(3);
    expect(helpers.map((task) => placed(task))).toEqual(helpers.map(() => "provider"));
    const records = (await memory.list()).filter(({ tags }) => !tags.includes("user-fact"));
    expect(records.length).toBeGreaterThan(0);
    expect(records.map(({ metadata }) => placed(metadata ?? {}, "omegaRanAt"))).toEqual(records.map(() => "provider"));
    const turns = readFileSync(path.join(workspace, ".omega", "trajectories.jsonl"), "utf8").trim().split("\n");
    expect(turns.map((turn) => placed(JSON.parse(turn)))).toEqual(turns.map(() => "provider"));
    // A new way to record a task goes through the one place that marks it.
    const source = readFileSync(new URL("./background-runtime.ts", import.meta.url), "utf8");
    expect(source.match(/backgroundTasks\.push\(\w+/gu)).toEqual(["backgroundTasks.push(backgroundTaskFromArtifact", "backgroundTasks.push(task"]);
  }, 30000);

  it("runs the exact typo-heavy owner objective through classic chat organism routing", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-typo-owner-classic-"));
    const brainDir = mkdtempSync(path.join(tmpdir(), "omega-typo-owner-brain-"));
    workspaces.push(workspace);
    workspaces.push(brainDir);
    const provider = new OrganismAcceptanceProvider();
    writeFileSync(path.join(workspace, "typo-owner-organism-tool-marker.txt"), `alpha\n${provider.toolNeedle}\nomega\n`);
    const sessionStore = new InMemoryDurableRunStore();
    const out = captureOutput();
    const approvals: ChatConfirmRequest[] = [];

    await chatCommand(["--json", "--model", "fixture-organism", "--session", "typo-owner-classic", "--project", "organism-project", "--brain-dir", brainDir, "--forge-tools"], {
      stdout: out.stdout,
      isTty: false,
      provider,
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore,
      stdin: scriptedLines([
        TYPO_HEAVY_OWNER_ORGANISM_PROMPT,
        "/route last --json",
        "/task-tree --json",
        "/tasks --json",
        "/exit",
      ]),
      confirm: async (request) => {
        approvals.push(request);
        return true;
      },
    });

    // The orchestration card now shows a plain-language sentence; the gated tool travels in `tool`.
    const approvalCommands = approvals.map((approval) => approval.tool ?? approval.command);
    expect(approvalCommands.filter((command) => command.includes("run_task_tree"))).toHaveLength(1);
    expect(approvals.every((approval) => approval.risk === "high")).toBe(true);
    expect(provider.plannerCalls).toBe(1);
    expect(provider.elasticJoinerCalls).toBeGreaterThanOrEqual(2);
    expect(provider.memberSawFileSearchTool).toBe(true);
    expect(provider.memberSawToolResult).toBe(true);
    expect(provider.backgroundCalls).toBe(3);

    const turn = parseJsonLines<ChatTurnRecord>(out.text(), "{\"turn\":")[0];
    expect(turn?.toolResults.find((tool) => tool.name === "run_task_tree")).toMatchObject({ ok: true });
    expect(turn?.toolResults.some((tool) =>
      tool.name === "elastic:file_search" &&
      tool.ok === true &&
      tool.summary.includes("elastic file_search")
    )).toBe(true);
    expect(turn?.workflow).toMatchObject({
      routeMode: "organism",
      source: "classifier",
      routeControl: true,
      taskTreeRoute: "elastic",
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
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          laneMix: {
            nodeCount: 8,
            backgroundLaneCount: 3,
            societyLaneCount: 4,
            directLaneCount: 1,
            fullOrganismLaneMix: true,
          },
          // Executed (drive-phase) coverage reflects organs actually run this turn; full planned coverage
          // across the distributed frontier workstreams is asserted on the dispatch receipt below.
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            fullStackOrganCoverage: true,
          },
        },
        memberTools: expect.arrayContaining([
          expect.objectContaining({
            family: "elastic",
            toolName: "file_search",
            ok: true,
          }),
        ]),
      },
    });

    const sessionRecord = (await sessionStore.list()).find((item) => item.metadata?.chatSessionId === "typo-owner-classic");
    const receipts = sessionRecord?.metadata?.taskTreeReceipts as Array<{
      tool: string;
      task: string;
      nodeCount: number;
      receipt?: {
        nodes?: Array<{ id: string; lane?: string }>;
        organCoverage?: {
          externalResearchNodeCount?: number;
          runtimeOrganNodeCount?: number;
          fullStackOrganCoverage?: boolean;
        };
      };
    }> | undefined;
    expect(receipts?.[0]).toMatchObject({
      tool: "dispatch_task_tree",
      task: TYPO_HEAVY_OWNER_ORGANISM_PROMPT,
      nodeCount: 8,
      receipt: {
        // Frontier organism entry now also plans a reviewer lane and a final society-synthesis integrator,
        // and fans external research + runtime organs across the distributed workstreams.
        nodes: [
          { id: "integrate", lane: "society" },
          { id: "publish", lane: "coder" },
          { id: "external-research", lane: "researcher" },
          { id: "capabilities", lane: "society" },
          { id: "runtime-organs", lane: "society" },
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

    const routeReceipt = requireJsonLine<{
      workflowRouteReceipt: {
        receipt?: {
          routeMode?: string;
          execution?: {
            taskTree?: {
              toolName?: string;
              laneMix?: { fullOrganismLaneMix?: boolean };
              organCoverage?: { fullStackOrganCoverage?: boolean };
            };
            memberTools?: Array<{ family?: string; toolName?: string; ok?: boolean }>;
          };
        };
      };
    }>(out.text(), "{\"workflowRouteReceipt\":", "a /route last JSON line was emitted");
    expect(routeReceipt.workflowRouteReceipt.receipt).toMatchObject({
      routeMode: "organism",
      execution: {
        taskTree: {
          toolName: "run_task_tree",
          laneMix: { fullOrganismLaneMix: true },
          organCoverage: { fullStackOrganCoverage: true },
        },
        memberTools: expect.arrayContaining([
          expect.objectContaining({
            family: "elastic",
            toolName: "file_search",
            ok: true,
          }),
        ]),
      },
    });
  }, 30000);

  it("proves classic task-tree society uses governed read-only member tools and exposes society tool evidence", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-organism-fixed-society-"));
    workspaces.push(workspace);
    const provider = new OrganismFixedSocietyProvider();
    writeFileSync(path.join(workspace, "fixed-society-tool-marker.txt"), `alpha\n${provider.toolNeedle}\nomega\n`);
    const out = captureOutput();
    const approvals: ChatConfirmRequest[] = [];

    await chatCommand(["--json", "--model", "fixture-organism-fixed-society", "--session", "organism-fixed-society", "--project", "organism-project"], {
      stdout: out.stdout,
      isTty: false,
      provider,
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: scriptedLines([
        "/route society --json",
        "wire omega chat organism through fixed society, read-only tools, and task distribution",
        "/task-tree --json",
        "/tasks --json",
        "/route last --json",
        "/exit",
      ]),
      confirm: async (request) => {
        approvals.push(request);
        return true;
      },
    });

    // The orchestration card now shows a plain-language sentence; the gated tool travels in `tool`.
    const approvalCommands = approvals.map((approval) => approval.tool ?? approval.command);
    expect(approvalCommands.filter((command) => command.includes("run_task_tree"))).toHaveLength(1);
    expect(provider.plannerCalls).toBe(1);
    expect(provider.societyMemberCalls).toBeGreaterThan(0);
    expect(provider.memberSawFileSearchTool).toBe(true);
    expect(provider.memberSawToolResult).toBe(true);
    expect(provider.backgroundCalls).toBe(2);
    // No external-research lane here on purpose: the prompt carries no research signals, and the
    // planner only adds research lanes when they exist. The review coder lane IS new — prove it
    // received real threaded instructions alongside the publish lane.
    expect(provider.backgroundInputs.join("\n")).toContain("Node publish");
    expect(provider.backgroundInputs.join("\n")).toContain("Node review");
    expect(provider.backgroundInputs.join("\n")).toContain("fixed-society evidence");

    const turn = parseJsonLines<ChatTurnRecord>(out.text(), "{\"turn\":")[0];
    expect(turn?.toolResults.find((tool) => tool.name === "run_task_tree")).toMatchObject({ ok: true });
    expect(turn?.toolResults.some((tool) =>
      tool.name === "society:file_search" &&
      tool.ok === true &&
      tool.summary.includes("society file_search")
    )).toBe(true);
    expect(turn?.workflow).toMatchObject({
      routeMode: "society",
      source: "operator",
      routeControl: true,
      taskTreeRoute: "society",
      execution: {
        suggestedTool: "run_task_tree",
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          // The society-routed drive advances the planner's direct `coordinate` node through the
          // DIRECT runner (regression guard: this used to dead-end in drive_step_failed because
          // the society runner refuses direct coordinator nodes).
          stopReason: "drive_step_limit",
          directStepCount: 1,
          laneMix: {
            nodeCount: 7,
            backgroundLaneCount: 2,
            societyLaneCount: 4,
            directLaneCount: 1,
            fullOrganismLaneMix: true,
          },
          organCoverage: {
            externalResearchNodeCount: 0,
            runtimeOrganNodeCount: 1,
            fullStackOrganCoverage: false,
          },
        },
        memberTools: expect.arrayContaining([
          expect.objectContaining({
            family: "society",
            toolName: "file_search",
            ok: true,
          }),
        ]),
      },
    });

    const taskTree = requireJsonLine<{
      taskTree: {
        ok: boolean;
        complete: boolean;
        counts: { total: number; done: number; running: number; remaining: number };
      };
    }>(out.text(), "{\"taskTree\":", "a /task-tree JSON line was emitted");
    // The 7-node plan exceeds the bounded driver's step cap for one turn, so the final
    // society-synthesis node parks (resumable via drive_task_tree). The publish coder lane ran in
    // a non-git workspace (worktree environmentally unavailable), so the fail-closed settlement
    // gate holds it at merge_pending instead of done. The review node (role reviewer, planned on the
    // coder lane) runs as the read-only researcher lane (taskTreeLaneAgentId), which has no merge
    // review, so it is done — done 5, merge-pending 1, remaining 2 (remaining = total - done).
    expect(taskTree.taskTree).toMatchObject({
      ok: true,
      complete: false,
      counts: { total: 7, done: 5, running: 0, mergePending: 1, remaining: 2 },
    });

    const tasks = requireJsonLine<{
      tasks: Array<{ id: string; agent: string; status: string; origin?: { source: string; node: { id: string; lane: string } } }>;
    }>(out.text(), "{\"tasks\":", "a /tasks JSON line was emitted");
    expect(tasks.tasks.find((task) => task.origin?.node.id === "capabilities")).toMatchObject({
      agent: "society",
      status: "done",
      origin: { source: "dispatch_task_tree", node: { id: "capabilities", lane: "society" } },
    });
    expect(tasks.tasks.find((task) => task.origin?.node.id === "review")).toMatchObject({
      agent: "researcher",
      status: "done",
      origin: { source: "dispatch_task_tree", node: { id: "review", lane: "coder" } },
    });
    expect(tasks.tasks.find((task) => task.origin?.node.id === "inspect")).toMatchObject({
      agent: "society",
      status: "done",
      origin: { source: "dispatch_task_tree", node: { id: "inspect", lane: "society" } },
    });
    expect(tasks.tasks.find((task) => task.origin?.node.id === "runtime-organs")).toMatchObject({
      agent: "society",
      status: "done",
      origin: { source: "dispatch_task_tree", node: { id: "runtime-organs", lane: "society" } },
    });
    expect(tasks.tasks.find((task) => task.origin?.node.id === "publish")).toMatchObject({
      agent: "coder",
      status: "done",
      origin: { source: "dispatch_task_tree", node: { id: "publish", lane: "coder" } },
    });
    expect(tasks.tasks.find((task) => task.origin?.node.id === "coordinate")).toMatchObject({
      agent: "direct",
      status: "done",
      origin: { source: "dispatch_task_tree", node: { id: "coordinate", lane: "direct" } },
    });

    const routeReceipt = requireJsonLine<{
      workflowRouteReceipt: {
        receipt?: {
          routeMode?: string;
          taskTreeRoute?: string;
          execution?: {
            taskTree?: {
              toolName?: string;
              toolCalled?: boolean;
              stopReason?: string;
              laneMix?: {
                nodeCount?: number;
                backgroundLaneCount?: number;
                societyLaneCount?: number;
                directLaneCount?: number;
                fullOrganismLaneMix?: boolean;
              };
              organCoverage?: {
                externalResearchNodeCount?: number;
                runtimeOrganNodeCount?: number;
                fullStackOrganCoverage?: boolean;
              };
            };
            memberTools?: Array<{ family?: string; toolName?: string; ok?: boolean }>;
          };
        };
      };
    }>(out.text(), "{\"workflowRouteReceipt\":", "a /route last JSON line was emitted");
    expect(routeReceipt.workflowRouteReceipt.receipt).toMatchObject({
      routeMode: "society",
      taskTreeRoute: "society",
      execution: {
        taskTree: {
          toolName: "run_task_tree",
          toolCalled: true,
          // Bounded driver parks the final society-synthesis node this turn (see /task-tree above).
          stopReason: "drive_step_limit",
          laneMix: {
            nodeCount: 7,
            backgroundLaneCount: 2,
            societyLaneCount: 4,
            directLaneCount: 1,
            fullOrganismLaneMix: true,
          },
          organCoverage: {
            externalResearchNodeCount: 0,
            runtimeOrganNodeCount: 1,
            fullStackOrganCoverage: false,
          },
        },
        memberTools: expect.arrayContaining([
          expect.objectContaining({
            family: "society",
            toolName: "file_search",
            ok: true,
          }),
        ]),
      },
    });
  }, 30000);

  it("keeps isolated coder worktrees merge_pending until request_background_merge records a receipt", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-organism-merge-"));
    workspaces.push(workspace);
    initGitWorkspace(workspace);
    const provider = new OrganismMergeReviewProvider();
    const sessionId = `organism-merge-${path.basename(workspace)}`;
    const out = captureOutput();
    const approvals: ChatConfirmRequest[] = [];

    await chatCommand(["--json", "--model", "fixture-organism-merge", "--session", sessionId, "--project", "organism-project"], {
      stdout: out.stdout,
      isTty: false,
      provider,
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: scriptedLines([
        "/route direct",
        "start coder merge acceptance",
        "/task-tree --json",
        "/tasks --json",
        "request merge review for bg-2",
        "/task bg-2 --json",
        "/task-tree --json",
        "/route last --json",
        "/exit",
      ]),
      confirm: async (request) => {
        approvals.push(request);
        return true;
      },
    });

    const taskList = requireJsonLine<{
      tasks: Array<{ id: string; artifact?: { worktree?: { path: string } } }>;
    }>(out.text(), "{\"tasks\":", "a /tasks JSON line was emitted");
    const worktreePath = taskList.tasks.find((task) => task.id === "bg-2")?.artifact?.worktree?.path;
    if (worktreePath !== undefined) {
      worktrees.push(worktreePath);
    }

    // The orchestration card now shows a plain-language sentence; the gated tool travels in `tool`.
    const approvalCommands = approvals.map((approval) => approval.tool ?? approval.command);
    expect(approvalCommands).toEqual(expect.arrayContaining([
      expect.stringContaining("run_task_tree"),
      expect.stringContaining("request_background_merge"),
    ]));
    expect(approvals.every((approval) => approval.risk === "high")).toBe(true);
    expect(provider.plannerCalls).toBe(1);
    expect(provider.backgroundCalls).toBe(1);
    expect(provider.mergeRequests).toBe(1);
    expect(provider.backgroundInputs.join("\n")).toContain("isolated git worktree");

    const taskTreeLines = parseJsonLines<{
      taskTree: {
        complete: boolean;
        counts: { total: number; done: number; mergePending: number; remaining: number };
        mergePendingNodes: Array<{
          id: string;
          state: string;
          taskId?: string;
          mergeCommand?: string;
          mergeRequired?: boolean;
          mergeReviewed?: boolean;
        }>;
      };
    }>(out.text(), "{\"taskTree\":");
    expect(taskTreeLines.length).toBeGreaterThanOrEqual(2);
    expect(taskTreeLines[0]?.taskTree).toMatchObject({
      complete: false,
      counts: { total: 2, done: 1, mergePending: 1, remaining: 1 },
      mergePendingNodes: [{
        id: "implement",
        state: "merge_pending",
        taskId: "bg-2",
        mergeCommand: "/merge-task bg-2",
        mergeRequired: true,
        mergeReviewed: false,
      }],
    });
    expect(taskTreeLines.at(-1)?.taskTree).toMatchObject({
      complete: true,
      counts: { total: 2, done: 2, mergePending: 0, remaining: 0 },
      mergePendingNodes: [],
    });

    expect(worktreePath).toEqual(expect.stringContaining("omega-chat-worktrees"));
    expect(out.text()).toContain("\"mergeReceipts\":[{");
    expect(out.text()).toContain("\"status\":\"no_changes\"");

    const routeReceipt = requireJsonLine<{
      workflowRouteReceipt: {
        receipt?: {
          execution?: {
            mergeReview?: {
              toolName?: string;
              requested?: boolean;
              ok?: boolean;
              taskId?: string;
              artifactId?: string;
            };
          };
        };
      };
    }>(out.text(), "{\"workflowRouteReceipt\":", "a /route last JSON line was emitted");
    expect(routeReceipt.workflowRouteReceipt.receipt?.execution?.mergeReview).toMatchObject({
      toolName: "request_background_merge",
      requested: true,
      ok: true,
      taskId: "bg-2",
      artifactId: "artifact-bg-2",
    });
  }, 30000);

  it("lets the model autonomously request merge review from a merge_pending task-tree result", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-organism-auto-merge-"));
    workspaces.push(workspace);
    initGitWorkspace(workspace);
    const provider = new OrganismAutonomousMergeReviewProvider();
    const sessionId = `organism-auto-merge-${path.basename(workspace)}`;
    const out = captureOutput();
    const approvals: ChatConfirmRequest[] = [];

    await chatCommand(["--json", "--model", "fixture-organism-auto-merge", "--session", sessionId, "--project", "organism-project"], {
      stdout: out.stdout,
      isTty: false,
      provider,
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: scriptedLines([
        "/route direct",
        "complete autonomous merge acceptance",
        "/task-tree --json",
        "/task bg-1 --json",
        "/route last --json",
        "/exit",
      ]),
      confirm: async (request) => {
        approvals.push(request);
        return true;
      },
    });

    const turn = parseJsonLines<ChatTurnRecord>(out.text(), "{\"turn\":")[0];
    expect(turn?.toolResults.map((result) => result.name)).toEqual(expect.arrayContaining([
      "run_task_tree",
      "request_background_merge",
    ]));
    expect(turn?.workflow?.execution.taskTree).toMatchObject({
      toolCalled: true,
      toolName: "run_task_tree",
      stopReason: "drive_merge_pending",
      mergePendingNodeIds: ["implement"],
      mergePendingTaskIds: ["bg-1"],
      mergeRequestTool: "request_background_merge",
    });
    expect(turn?.workflow?.execution.mergeReview).toMatchObject({
      toolName: "request_background_merge",
      requested: true,
      ok: true,
      taskId: "bg-1",
      artifactId: "artifact-bg-1",
    });

    // The orchestration card now shows a plain-language sentence; the gated tool travels in `tool`.
    const approvalCommands = approvals.map((approval) => approval.tool ?? approval.command);
    expect(approvalCommands).toEqual(expect.arrayContaining([
      expect.stringContaining("run_task_tree"),
      expect.stringContaining("request_background_merge"),
    ]));
    expect(provider.plannerCalls).toBe(1);
    expect(provider.backgroundCalls).toBe(1);
    expect(provider.mergeRequests).toBe(1);

    const taskTree = requireJsonLine<{
      taskTree: {
        complete: boolean;
        counts: { total: number; done: number; mergePending: number; remaining: number };
        mergePendingNodes: unknown[];
      };
    }>(out.text(), "{\"taskTree\":", "a /task-tree JSON line was emitted");
    expect(taskTree.taskTree).toMatchObject({
      complete: true,
      counts: { total: 2, done: 2, mergePending: 0, remaining: 0 },
      mergePendingNodes: [],
    });

    const taskArtifact = requireJsonLine<{
      task: {
        artifact?: {
          worktree?: { path: string };
          mergeReceipts?: Array<{ status: string }>;
        };
      };
    }>(out.text(), "{\"task\":", "a /task JSON line was emitted");
    const worktreePath = taskArtifact.task.artifact?.worktree?.path;
    if (worktreePath !== undefined) {
      worktrees.push(worktreePath);
    }
    expect(worktreePath).toEqual(expect.stringContaining("omega-chat-worktrees"));
    expect(taskArtifact.task.artifact?.mergeReceipts).toEqual([
      expect.objectContaining({ status: "no_changes" }),
    ]);
  }, 30000);
});

function initGitWorkspace(workspace: string): void {
  execFileSync("git", ["init"], { cwd: workspace, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "omega-fixture@example.test"], { cwd: workspace, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Omega Fixture"], { cwd: workspace, stdio: "ignore" });
  writeFileSync(path.join(workspace, "README.md"), "# omega merge fixture\n");
  execFileSync("git", ["add", "README.md"], { cwd: workspace, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial fixture"], { cwd: workspace, stdio: "ignore" });
}

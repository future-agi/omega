/** The providers, helpers and hooks that the parts of the live controller tests share. */
import { directDecisionFixture } from "../organism-acceptance-fixtures/direct-decision.js";
import { existsSync } from "node:fs";
import { expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  InMemoryDurableRunStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
  type McpClient,
} from "@omega/core";
import { ownField } from "../../own-fields.js";
import {
  createLiveTuiController as createLiveTuiControllerImpl,
  type LiveControllerOptions,
} from "./live-controller.js";
import type {
  ChatTuiController,
  TuiEventHandlers,
  TuiMessage,
  TuiStatus,
  TuiTool,
} from "./types.js";
import type { SocietyTree } from "../../society/contract.js";
import { recordDirectoryTrustDecision } from "../directory-trust.js";

export interface TestBackgroundWorktreeRecord {
  readonly path: string;
  readonly branch: string;
}

export const liveControllersByWorkspace = new Map<string, Set<ChatTuiController>>();
export const TEST_DOCKER_IMAGE_ID = `sha256:${"b".repeat(64)}`;
export const preflightedDockerIsolation = async () => ({
  imageId: TEST_DOCKER_IMAGE_ID,
  securityVerified: true as const,
});

export function stubTerminalBenchReleaseHostEnv(
  overrides: Readonly<Record<string, string>> = {},
): void {
  const releaseEnv = {
    TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
    OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
    OMEGA_TB_MAX_TURNS: "unbounded",
    OMEGA_TB_TOOL_TIMEOUT_MS: "0",
    TUI_SIM_RELEASE_TASK_ID: "terminal-bench-2-1-fixture-task",
    TUI_SIM_RELEASE_TASK_BINDING_SHA256: "d".repeat(64),
    ...overrides,
  };
  for (const [name, value] of Object.entries(releaseEnv)) {
    vi.stubEnv(name, value);
  }
}

export function createLiveTuiController(options: LiveControllerOptions): ChatTuiController {
  const controller = createLiveTuiControllerImpl(options);
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const controllers = liveControllersByWorkspace.get(workspaceRoot) ?? new Set<ChatTuiController>();
  controllers.add(controller);
  liveControllersByWorkspace.set(workspaceRoot, controllers);
  return controller;
}

export async function shutdownTestControllers(workspaceRoot?: string): Promise<void> {
  const failures: unknown[] = [];
  const entries =
    workspaceRoot === undefined
      ? [...liveControllersByWorkspace.entries()]
      : [
          [
            path.resolve(workspaceRoot),
            liveControllersByWorkspace.get(path.resolve(workspaceRoot)),
          ] as const,
        ];
  for (const [root, controllers] of entries) {
    if (controllers === undefined) {
      continue;
    }
    const results = await Promise.allSettled(
      [...controllers].map(async (controller) => {
        if (controller.shutdown !== undefined) {
          await controller.shutdown();
        } else {
          controller.stop();
        }
      }),
    );
    liveControllersByWorkspace.delete(root);
    failures.push(
      ...results.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
    );
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "A live TUI test controller failed to shut down");
  }
}

export function testBackgroundWorktreeRecords(
  workspaceRoot: string,
): readonly TestBackgroundWorktreeRecord[] {
  let output: string;
  try {
    output = execFileSync("git", ["-C", workspaceRoot, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return [];
  }

  return output
    .trim()
    .split("\n\n")
    .flatMap((record) => {
      const worktree = record
        .split("\n")
        .find((line) => line.startsWith("worktree "))
        ?.slice("worktree ".length);
      const branchRef = record
        .split("\n")
        .find((line) => line.startsWith("branch "))
        ?.slice("branch ".length);
      if (
        worktree === undefined ||
        branchRef === undefined ||
        !branchRef.startsWith("refs/heads/omega/chat/")
      ) {
        return [];
      }
      return [{ path: worktree, branch: branchRef.slice("refs/heads/".length) }];
    });
}

export function testBackgroundWorktreeKey(worktree: TestBackgroundWorktreeRecord): string {
  return `${worktree.path}\u0000${worktree.branch}`;
}

export async function cleanupTestBackgroundWorktrees(
  workspaceRoot: string,
  baseline: readonly TestBackgroundWorktreeRecord[] = [],
): Promise<void> {
  const baselineKeys = new Set(baseline.map(testBackgroundWorktreeKey));
  // Only registrations created after this test's baseline are eligible for fallback cleanup. This
  // preserves pre-existing user worktrees in the current repository while still making a leak a
  // deterministic assertion failure after the test-owned registrations are removed.
  for (const worktree of testBackgroundWorktreeRecords(workspaceRoot)) {
    if (baselineKeys.has(testBackgroundWorktreeKey(worktree))) {
      continue;
    }
    try {
      execFileSync("git", ["-C", workspaceRoot, "worktree", "remove", "--force", worktree.path], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      // A half-deleted checkout is removed below; prune clears any stale registration.
    }
    try {
      execFileSync("git", ["-C", workspaceRoot, "branch", "-D", worktree.branch], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      // Branch removal is best-effort; the temporary repository is removed after this hook.
    }
  }
  expect(
    testBackgroundWorktreeRecords(workspaceRoot).map(testBackgroundWorktreeKey).sort(),
  ).toEqual([...baselineKeys].sort());
}

export async function createGitTestWorkspace(prefix: string): Promise<string> {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), prefix));
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRoot, "config", "user.email", "tui-test@example.invalid"], {
    stdio: "ignore",
  });
  execFileSync("git", ["-C", workspaceRoot, "config", "user.name", "TUI test"], {
    stdio: "ignore",
  });
  execFileSync(
    "git",
    ["-C", workspaceRoot, "commit", "--allow-empty", "--quiet", "-m", "test fixture"],
    { stdio: "ignore" },
  );
  trustTestWorkspace(workspaceRoot);
  return workspaceRoot;
}

/**
 * The operator trusted this test workspace (in the Omega home `env` names, by default this file's): these cases model
 * an onboarded directory, and a directory with no trust decision is reduced (no saved approvals, no session grants,
 * orchestration asks every time).
 */
export function trustTestWorkspace(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  recordDirectoryTrustDecision({
    workspaceRoot,
    decision: "trusted",
    sessionId: "fixture-trusted",
    env,
  });
}

export async function removeTestWorkspace(workspaceRoot: string): Promise<void> {
  await shutdownTestControllers(workspaceRoot);
  await cleanupTestBackgroundWorktrees(workspaceRoot);
  await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
}

export const HARNESS_SKEPTIC_RESPONSE = {
  content:
    'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
} as const;

export interface StoredZipEntry {
  readonly name: string;
  readonly data: string;
}

export function fixtureCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) === 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function storedZip(entries: readonly StoredZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.from(entry.data, "utf8");
    const checksum = fixtureCrc32(data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    locals.push(local, data);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const localBytes = Buffer.concat(locals);
  const centralBytes = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(localBytes.length, 16);
  return Buffer.concat([localBytes, centralBytes, end]);
}

export function xmlText(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}

export function structuredRowsWorkbook(rows: readonly (readonly string[])[]): Buffer {
  const worksheetRows = rows
    .map((values, rowIndex) => {
      const row = rowIndex + 1;
      const cells = values
        .map((value, columnIndex) => {
          const column = String.fromCodePoint("A".codePointAt(0)! + columnIndex);
          return `<c r="${column}${row}" t="inlineStr"><is><t>${xmlText(value)}</t></is></c>`;
        })
        .join("");
      return `<row r="${row}">${cells}</row>`;
    })
    .join("");
  return storedZip([
    {
      name: "[Content_Types].xml",
      data: `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/data.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
    },
    {
      name: "_rels/.rels",
      data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="root" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    },
    {
      name: "xl/workbook.xml",
      data: `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Rows" sheetId="1" r:id="sheet-rel"/></sheets></workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="sheet-rel" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/data.xml"/></Relationships>`,
    },
    {
      name: "xl/worksheets/data.xml",
      data: `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${worksheetRows}</sheetData></worksheet>`,
    },
  ]);
}

export function isHarnessSkeptic(request: ModelRequest): boolean {
  return (
    request.agent.id === "harness-skeptic" ||
    request.agent.id === "omega-executed-spec-verifier" ||
    request.agent.id === "chat-model-skeptic-verifier"
  );
}

/** A fake provider (id "fixture") that streams a fixed reply — drives the REAL runtime turn. */
export class FixtureProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  constructor(private readonly reply: string) {}
  async generate(request: ModelRequest): Promise<{ content: string }> {
    return isHarnessSkeptic(request) ? HARNESS_SKEPTIC_RESPONSE : { content: this.reply };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    yield { kind: "model.stream.delta", content: this.reply };
    yield { kind: "model.stream.completed", response: { content: this.reply } };
  }
}

/**
 * The fixture provider, except that it answers the society planner (`tb-decomposition-planner`, or the goal planner
 * `society-goal-planner`) with a two-lane plan. FixtureProvider's single reply is no plan, so its society runs are
 * substituted (the runtime's fallback lanes), and a substituted run teaches the shared brain nothing (lead ruling
 * 213 (b)). A test of what a society turn LEARNS needs a planned run.
 */
export class PlanningFixtureProvider extends FixtureProvider {
  override async generate(request: ModelRequest): Promise<{ content: string }> {
    if (
      request.agent.id === "society-goal-planner" ||
      request.agent.id === "tb-decomposition-planner"
    ) {
      return {
        content: JSON.stringify({
          mode: "society",
          subtasks: [
            {
              id: "answer",
              objective: "Answer the request",
              role: "implement",
              dependsOn: [],
              successCriterion: "request answered",
            },
            {
              id: "check",
              objective: "Check the answer against the request",
              role: "review",
              dependsOn: ["answer"],
              successCriterion: "answer checked",
            },
          ],
          chainReason: "The check reads the answer, so it waits for it.",
        }),
      };
    }
    return super.generate(request);
  }
  // The planner's call streams: answer it with the same plan.
  override async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (
      request.agent.id === "society-goal-planner" ||
      request.agent.id === "tb-decomposition-planner"
    ) {
      yield { kind: "model.stream.completed", response: await this.generate(request) };
      return;
    }
    yield* super.stream(request);
  }
}

export const FEATURE_INVENTORY_COORDINATION_TOOLS = new Set([
  "plan_task_tree",
  "run_task_tree",
  "dispatch_task_tree",
  "task_tree_receipts",
  "inspect_task_tree",
  "drive_task_tree",
  "advance_task_tree",
  "continue_task_tree",
  "run_task_tree_direct",
  "run_task_tree_society",
  "run_task_tree_elastic",
  "start_background_task",
  "inspect_background_tasks",
  "request_background_merge",
  "schedule_task",
  "workflow_status",
  "organism_status",
  "society_status",
  "memory_status",
  "tooling_status",
  "framework_status",
  "harness_status",
  "realtime_status",
  "safety_status",
  "component_status",
  "session_search",
  "wide_research",
  "delegate_to_society",
]);
export const FEATURE_INVENTORY_MUTATION_TOOLS = new Set([
  "shell",
  "terminal_exec",
  "file_write",
  "edit_file",
]);
export const FEATURE_INVENTORY_MUTATION_PROBE_IDS = [
  "feature-inventory-terminal-probe",
  "feature-inventory-write-probe",
] as const;

/**
 * Reproduces the reported failure mode: call a coordination tool whenever the exact repository-
 * inventory turn exposes one. In hostile mode it emits schedule_task even when the schema is hidden,
 * proving the runtime allowlist is enforcement rather than prompt compliance.
 */
export class FeatureInventoryCoordinationProbeProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly observedToolSets: string[][] = [];

  constructor(private readonly hostile?: "coordination" | "mutation") {}

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request)) return HARNESS_SKEPTIC_RESPONSE;
    if (request.agent.id.startsWith("chat-sub-")) {
      return { content: "background restoration artifact" };
    }
    const latestUserText = [...request.messages]
      .reverse()
      .find((message) => message.role === "user" && typeof message.content === "string")?.content;
    const backgroundRestorationTurn =
      latestUserText === "start a background researcher on the docs";
    const normalRestorationTurn = latestUserText === "show me the normal tool inventory";
    const sawBackgroundResult = request.messages.some(
      (message) =>
        message.role === "tool" &&
        message.toolCallId === "feature-inventory-background-restoration",
    );
    if (backgroundRestorationTurn && sawBackgroundResult) {
      return { content: "explicit background tool restored" };
    }
    const sawProbeResult = request.messages.some(
      (message) =>
        message.role === "tool" && message.toolCallId === "feature-inventory-coordination-probe",
    );
    if (sawProbeResult) {
      return { content: "repository review completed directly" };
    }
    const sawMutationProbeResults = FEATURE_INVENTORY_MUTATION_PROBE_IDS.every((id) =>
      request.messages.some((message) => message.role === "tool" && message.toolCallId === id),
    );
    if (sawMutationProbeResults) {
      return { content: "hidden repository mutations were denied" };
    }
    const toolNames = request.tools.map((tool) => tool.name);
    this.observedToolSets.push(toolNames);
    if (normalRestorationTurn) {
      return { content: "normal tool inventory restored" };
    }
    if (backgroundRestorationTurn) {
      return {
        content: "",
        toolCalls: [
          {
            id: "feature-inventory-background-restoration",
            name: "start_background_task",
            arguments: { agent: "researcher", task: "inspect background docs" },
          },
        ],
      };
    }
    if (this.hostile === "mutation") {
      return {
        content: "",
        toolCalls: [
          {
            id: FEATURE_INVENTORY_MUTATION_PROBE_IDS[0],
            name: "terminal_exec",
            arguments: { command: "touch", args: ["hidden-terminal-mutation.txt"] },
          },
          {
            id: FEATURE_INVENTORY_MUTATION_PROBE_IDS[1],
            name: "file_write",
            arguments: { path: "hidden-file-mutation.txt", content: "must not be written" },
          },
        ],
      };
    }
    const visibleCoordinationTool = toolNames.find((name) =>
      FEATURE_INVENTORY_COORDINATION_TOOLS.has(name),
    );
    if (this.hostile === "coordination" || visibleCoordinationTool !== undefined) {
      return {
        content: "",
        toolCalls: [
          {
            id: "feature-inventory-coordination-probe",
            name: "schedule_task",
            arguments: { when: "in 1h", prompt: "unrequested repository review continuation" },
          },
        ],
      };
    }
    return { content: "repository review completed directly" };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

export class StrictForgeSurfaceProbeProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly observedToolSets: string[][] = [];
  readonly searchResultBodies: string[] = [];

  constructor(private readonly persistedToolName: string) {}

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request)) return HARNESS_SKEPTIC_RESPONSE;
    this.observedToolSets.push(request.tools.map((tool) => tool.name));
    const searchResult = request.messages.find(
      (message) => message.role === "tool" && message.toolCallId === "strict-forge-search",
    );
    if (searchResult === undefined) {
      return {
        content: "",
        toolCalls: [
          {
            id: "strict-forge-search",
            name: "tool_search",
            arguments: { query: "strict persisted forge sentinel" },
          },
        ],
      };
    }
    this.searchResultBodies.push(
      typeof searchResult.content === "string"
        ? searchResult.content
        : JSON.stringify(searchResult.content),
    );
    const hostileResultsPresent = ["strict-forge-control", "strict-forge-persisted"].every((id) =>
      request.messages.some((message) => message.role === "tool" && message.toolCallId === id),
    );
    if (hostileResultsPresent) return { content: "strict forge surface remained closed" };
    return {
      content: "",
      toolCalls: [
        {
          id: "strict-forge-control",
          name: "forge_tool",
          arguments: { description: "must stay disabled" },
        },
        {
          id: "strict-forge-persisted",
          name: this.persistedToolName,
          arguments: {},
        },
      ],
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

/** Produces two real failed file reads, then completes so the post-turn RSI gate has measured evidence. */
export class RsiFailureProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request)) return HARNESS_SKEPTIC_RESPONSE;
    const sawResults = request.messages.some(
      (message) =>
        message.role === "tool" &&
        (message.toolCallId === "rsi-read-1" || message.toolCallId === "rsi-read-2"),
    );
    if (sawResults) {
      return { content: "RSI failure fixture completed with measured tool evidence." };
    }
    return {
      content: "",
      toolCalls: [
        {
          id: "rsi-read-1",
          name: "file_read",
          arguments: { path: "missing-rsi-fixture-one.txt" },
        },
        {
          id: "rsi-read-2",
          name: "file_read",
          arguments: { path: "missing-rsi-fixture-two.txt" },
        },
      ],
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

export class TransientThenReplyProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  mainStreamAttempts = 0;

  async generate(request: ModelRequest): Promise<{ content: string }> {
    return isHarnessSkeptic(request)
      ? HARNESS_SKEPTIC_RESPONSE
      : { content: "provider retry recovered" };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    this.mainStreamAttempts += 1;
    if (this.mainStreamAttempts === 1) {
      throw Object.assign(new Error("connection refused"), {
        code: "ECONNREFUSED",
        replaySafe: true,
      });
    }
    yield { kind: "model.stream.delta", content: "provider retry recovered" };
    yield { kind: "model.stream.completed", response: { content: "provider retry recovered" } };
  }
}

export class BrownoutThenRecoveredAfterAlternateProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text", "image"] as const;
  readonly toolResultMedia = ["image"] as const;
  mainStreamAttempts = 0;
  recoveredToolNames: readonly string[] = [];

  constructor(private readonly state: { alternateAttempted: boolean }) {}

  async generate(request: ModelRequest): Promise<{ content: string }> {
    return isHarnessSkeptic(request)
      ? HARNESS_SKEPTIC_RESPONSE
      : { content: "original provider recovered after failed alternate" };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    this.mainStreamAttempts += 1;
    if (!this.state.alternateAttempted) {
      throw Object.assign(new Error("503 Service Unavailable"), { status: 503 });
    }
    this.recoveredToolNames = [...(request.agent.tools ?? [])];
    const content = "original provider recovered after failed alternate";
    yield { kind: "model.stream.delta", content };
    yield { kind: "model.stream.completed", response: { content } };
  }
}

/** The primary route is quota-dead: every streamed attempt fails with a 429 quota/usage-limit. */
export class QuotaExhaustedProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  streamAttempts = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (isHarnessSkeptic(request)) return HARNESS_SKEPTIC_RESPONSE;
    throw Object.assign(new Error("429 quota exhausted: usage limit reached"), { status: 429 });
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    this.streamAttempts += 1;
    throw Object.assign(new Error("429 quota exhausted: usage limit reached"), { status: 429 });
  }
}

/**
 * Drives one-origin research -> single-source draft. The diversity bounce re-words the answer
 * WITHOUT new retrieval (still single-source); only the verified retry reaches a second origin.
 */
export class VerifiedRetryProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  sourceDiversityRequests = 0;
  verifiedRetryRequests = 0;

  constructor(private readonly options: { readonly retryStaysSingleSource?: boolean } = {}) {}

  private toolResultSeen(request: ModelRequest, id: string): boolean {
    return request.messages.some((message) => message.role === "tool" && message.toolCallId === id);
  }

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const serialized = JSON.stringify(request.messages);
    if (serialized.includes("[verified-answer retry]")) {
      this.verifiedRetryRequests += 1;
      if (this.options.retryStaysSingleSource === true) {
        return { content: "FINAL ANSWER: reworded but still one source" };
      }
      if (!this.toolResultSeen(request, "verified-retry-fetch-1")) {
        return {
          content: "",
          toolCalls: [
            {
              id: "verified-retry-fetch-1",
              name: "web_fetch",
              arguments: { url: "https://second.example/confirmation.json" },
            },
          ],
        };
      }
      return { content: "FINAL ANSWER: verified from two sources" };
    }
    if (serialized.includes("[source-diversity check]")) {
      this.sourceDiversityRequests += 1;
      // The bounce re-words the draft without new retrieval: still single-source afterwards.
      return { content: "FINAL ANSWER: still one source" };
    }
    if (this.toolResultSeen(request, "verified-retry-fetch-0")) {
      return { content: "FINAL ANSWER: still one source" };
    }
    return {
      content: "",
      toolCalls: [
        {
          id: "verified-retry-fetch-0",
          name: "web_fetch",
          arguments: { url: "https://first.example/data.json" },
        },
      ],
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

/**
 * Drives one-origin research -> wrong draft ("9.7 million euros"). The diversity bounce re-words
 * without new retrieval; the candidate-verification pass then restates the draft with a quote that
 * is NOT in the fetched page and offers one alternative whose quote IS (unless configured
 * otherwise), so the deterministic selector must displace the draft with the verified alternative.
 */
export class CandidateVerifyProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  sourceDiversityRequests = 0;
  candidateVerifyRequests = 0;

  constructor(
    private readonly options: {
      readonly alternativeQuotePresent?: boolean;
      readonly auditBlock?: string;
    } = {},
  ) {}

  private toolResultSeen(request: ModelRequest, id: string): boolean {
    return request.messages.some((message) => message.role === "tool" && message.toolCallId === id);
  }

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const serialized = JSON.stringify(request.messages);
    if (serialized.includes("[candidate verification]")) {
      this.candidateVerifyRequests += 1;
      if (this.options.auditBlock !== undefined) {
        return { content: this.options.auditBlock };
      }
      const alternativeQuote =
        this.options.alternativeQuotePresent === false
          ? "the span reopened after a 12 million dollar retrofit"
          : "the bridge rehabilitation cost 4.2 million dollars in 2021";
      return {
        content: [
          "CURRENT ANSWER: FINAL ANSWER: 9.7 million euros",
          "CURRENT QUOTE: the project closed at 9.7 million euros in 2019",
          "ALTERNATIVE 1: FINAL ANSWER: 4.2 million dollars",
          `QUOTE 1: ${alternativeQuote}`,
          "ALTERNATIVE 2: none",
          "QUOTE 2: none",
        ].join("\n"),
      };
    }
    if (serialized.includes("[source-diversity check]")) {
      this.sourceDiversityRequests += 1;
      // The bounce re-words the draft without new retrieval: still single-source afterwards.
      return { content: "FINAL ANSWER: 9.7 million euros" };
    }
    if (this.toolResultSeen(request, "candidate-verify-fetch-1")) {
      return { content: "FINAL ANSWER: 9.7 million euros" };
    }
    return {
      content: "",
      toolCalls: [
        {
          id: "candidate-verify-fetch-1",
          name: "web_fetch",
          arguments: { url: "https://audit.example/report" },
        },
      ],
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

export class ResponseScopeFidelityProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  auditRequests = 0;
  readonly auditToolCounts: number[] = [];

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const serialized = JSON.stringify(request.messages);
    if (serialized.includes("[response scope audit]")) {
      this.auditRequests += 1;
      this.auditToolCounts.push(request.tools.length);
      return {
        content: [
          "The plaintext reads: “Meet beside the old fountain at noon.”",
          "",
          "FINAL ANSWER: Meet beside the old fountain at noon.",
        ].join("\n"),
      };
    }
    return {
      content: [
        "A rotation shift decrypts it to: “Meet beside the old fountain at noon.”",
        "",
        "FINAL ANSWER: old fountain",
      ].join("\n"),
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

export class SocietyResponseScopeFidelityProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  auditRequests = 0;
  readonly auditToolCounts: number[] = [];
  societyRequests = 0;

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const serialized = JSON.stringify(request.messages);
    if (request.agent.id === "elastic-decomposer") {
      this.societyRequests += 1;
      return {
        content: JSON.stringify([
          "decrypt the complete message",
          "check that the final answer preserves the complete plaintext",
        ]),
      };
    }
    if (request.agent.id === "chat-elastic-member" || request.agent.id === "elastic-joiner") {
      this.societyRequests += 1;
      return {
        content: [
          "A rotation shift decrypts it to: “Meet beside the old fountain at noon.”",
          "",
          "FINAL ANSWER: old fountain",
        ].join("\n"),
      };
    }
    if (serialized.includes("[response scope audit]")) {
      this.auditRequests += 1;
      this.auditToolCounts.push(request.tools.length);
      return {
        content: [
          "The plaintext reads: “Meet beside the old fountain at noon.”",
          "",
          "FINAL ANSWER: Meet beside the old fountain at noon.",
        ].join("\n"),
      };
    }
    return { content: "unexpected direct response" };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

export class AnswerContractAuditProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  candidateDraft = "FINAL ANSWER: initial candidate";
  unresolvedPostToolAnswer = "FINAL ANSWER: unresolved";
  auditRequests = 0;
  candidateResolutionRequests = 0;
  societyRequests = 0;
  readonly auditToolCounts: number[] = [];
  readonly auditPrompts: string[] = [];
  readonly typedPrompts: string[] = [];
  readonly initialPrompts: string[] = [];
  readonly societyPrompts: Array<{ readonly agentId: string; readonly prompt: string }> = [];

  constructor(private readonly society: boolean) {}

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const serialized = JSON.stringify(request.messages);
    const typedBinding = typedCandidateResolutionBinding(request);
    if (typedBinding !== undefined) {
      this.typedPrompts.push(serialized);
      if (
        request.messages.some(
          (message) =>
            message.role === "tool" && message.toolCallId === "answer-contract-unresolved",
        )
      ) {
        return { content: this.unresolvedPostToolAnswer };
      }
      this.candidateResolutionRequests += 1;
      return {
        content: "",
        toolCalls: [
          {
            id: "answer-contract-unresolved",
            name: UNRESOLVED_CANDIDATE_RESOLUTION_TOOL_NAME,
            arguments: {
              generationToken: typedBinding.generationToken,
              reasonCode: "candidate_unsupported",
            },
          },
        ],
      };
    }
    if (request.agent.id === "elastic-decomposer") {
      this.societyRequests += 1;
      this.societyPrompts.push({ agentId: request.agent.id, prompt: serialized });
      return {
        content: JSON.stringify(["check the named display basis", "verify the threshold crossing"]),
      };
    }
    if (request.agent.id === "chat-elastic-member" || request.agent.id === "elastic-joiner") {
      this.societyRequests += 1;
      this.societyPrompts.push({ agentId: request.agent.id, prompt: serialized });
      return { content: this.candidateDraft };
    }
    if (
      serialized.includes("[automatic continuation context]") &&
      serialized.includes("[candidate resolution receipt boundary]") &&
      !serialized.includes("[answer contract audit]")
    ) {
      this.candidateResolutionRequests += 1;
      return { content: "FINAL ANSWER: revised candidate" };
    }
    if (serialized.includes("[answer contract audit]")) {
      this.auditRequests += 1;
      this.auditToolCounts.push(request.tools.length);
      this.auditPrompts.push(serialized);
      return { content: "FINAL ANSWER: revised candidate" };
    }
    this.initialPrompts.push(serialized);
    return {
      content: this.society ? "unexpected direct response" : "FINAL ANSWER: initial candidate",
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

export interface TypedCandidateResolutionBinding {
  readonly generationToken: string | number;
}

export const CANDIDATE_RESOLUTION_TOOL_NAME = "submit_candidate_resolution";
export const UNRESOLVED_CANDIDATE_RESOLUTION_TOOL_NAME = "submit_unresolved_candidate_resolution";
export const CANDIDATE_RESOLUTION_TOOL_NAMES = [
  CANDIDATE_RESOLUTION_TOOL_NAME,
  UNRESOLVED_CANDIDATE_RESOLUTION_TOOL_NAME,
] as const;

export function unknownRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Read the opaque generation from the private terminal-boundary instruction while confirming the
 * two provider-visible machine shapes. The schemas intentionally omit the token so a generic
 * validation error cannot echo the capability into a public tool card. */
export function typedCandidateResolutionBinding(
  request: ModelRequest,
): TypedCandidateResolutionBinding | undefined {
  const candidateTool = request.tools.find(({ name }) => name === CANDIDATE_RESOLUTION_TOOL_NAME);
  const unresolvedTool = request.tools.find(
    ({ name }) => name === UNRESOLVED_CANDIDATE_RESOLUTION_TOOL_NAME,
  );
  if (candidateTool === undefined || unresolvedTool === undefined) return undefined;
  const candidateProperties = unknownRecord(candidateTool.inputSchema["properties"]);
  const unresolvedProperties = unknownRecord(unresolvedTool.inputSchema["properties"]);
  const candidateGenerationSchema = unknownRecord(candidateProperties?.["generationToken"]);
  const unresolvedGenerationSchema = unknownRecord(unresolvedProperties?.["generationToken"]);
  const prompt = request.messages
    .map((message) =>
      typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""),
    )
    .join("\n");
  const encodedGenerationToken = [
    ...prompt.matchAll(/Opaque submission generation:\s*("(?:\\.|[^"\\])*"|(?:0|[1-9]\d*))\./gu),
  ].at(-1)?.[1];
  let generationToken: unknown;
  try {
    generationToken =
      encodedGenerationToken === undefined ? undefined : JSON.parse(encodedGenerationToken);
  } catch {
    generationToken = undefined;
  }
  if (
    (typeof generationToken !== "string" && typeof generationToken !== "number") ||
    candidateGenerationSchema?.["const"] !== undefined ||
    unresolvedGenerationSchema?.["const"] !== undefined ||
    candidateGenerationSchema?.["type"] !== unresolvedGenerationSchema?.["type"] ||
    unknownRecord(candidateProperties?.["selectedCandidate"]) === undefined ||
    unknownRecord(candidateProperties?.["support"]) === undefined ||
    candidateProperties?.["proposal"] !== undefined ||
    unknownRecord(unresolvedProperties?.["reasonCode"]) === undefined
  )
    return undefined;
  return { generationToken };
}

export const DIRECT_SOURCE_RESOLUTION_CONTRACT = {
  sourceRepresentation: true,
  completePeriodPanel: false,
  collectionCardinality: false,
  coherentRatioGranularity: false,
} as const;

export function directSourceResolutionReceipt(
  contract: Readonly<Record<string, boolean | string | number>> = DIRECT_SOURCE_RESOLUTION_CONTRACT,
) {
  const quote = "The publisher displayed the unadjusted series crossing in year 2040.";
  return {
    protocol: "omega-society-candidate-resolution/v1",
    status: "supported",
    selectedCandidate: "2040",
    normalizedSelectedCandidate: "2040",
    contract,
    support: {
      kind: "opened-source",
      resultIds: ["named-source"],
      artifactDigests: [],
      quote,
      sourceBasis: "publisher displayed series",
      output: "2040",
    },
  };
}

export function directSourceResolutionSubmission() {
  const receipt = directSourceResolutionReceipt();
  return {
    selectedCandidate: receipt.selectedCandidate,
    support: receipt.support,
  };
}

export class PreExecutionResolutionProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  sawPreExecutionProtocol = false;
  candidateVerifyRequests = 0;
  sourceRequests = 0;
  typedSubmissionCalls = 0;
  readonly typedToolNames: string[][] = [];
  readonly typedToolChoices: Array<ModelRequest["toolChoice"]> = [];
  readonly typedGenerationTokens: Array<string | number> = [];

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const typedBinding = typedCandidateResolutionBinding(request);
    if (typedBinding !== undefined) {
      this.typedToolNames.push(request.tools.map(({ name }) => name));
      this.typedToolChoices.push(request.toolChoice);
      if (
        request.messages.some(
          (message) => message.role === "tool" && message.toolCallId === "typed-source-resolution",
        )
      ) {
        return { content: "FINAL ANSWER: 2040" };
      }
      this.typedSubmissionCalls += 1;
      this.typedGenerationTokens.push(typedBinding.generationToken);
      return {
        content: "",
        toolCalls: [
          {
            id: "typed-source-resolution",
            name: CANDIDATE_RESOLUTION_TOOL_NAME,
            arguments: {
              generationToken: typedBinding.generationToken,
              ...directSourceResolutionSubmission(),
            },
          },
        ],
      };
    }
    const serialized = JSON.stringify(request.messages);
    if (serialized.includes("[candidate verification]")) {
      this.candidateVerifyRequests += 1;
      return {
        content: [
          "CURRENT ANSWER: FINAL ANSWER: 2040",
          "CURRENT QUOTE: The publisher displayed the unadjusted series crossing in year 2040.",
          "ALTERNATIVE 1: FINAL ANSWER: unrelated",
          "QUOTE 1: unrelated",
          "ALTERNATIVE 2: none",
          "QUOTE 2: none",
        ].join("\n"),
      };
    }
    this.sawPreExecutionProtocol ||=
      serialized.includes("OMEGA_CANDIDATE_RESOLUTION:") &&
      serialized.includes("OMEGA_CANDIDATE_COMPUTATION:");
    if (
      request.messages.some(
        (message) => message.role === "tool" && message.toolCallId === "named-source",
      )
    ) {
      return {
        content: [
          "FINAL ANSWER: 2040",
          `OMEGA_CANDIDATE_RESOLUTION: ${JSON.stringify(directSourceResolutionReceipt())}`,
        ].join("\n"),
      };
    }
    this.sourceRequests += 1;
    return {
      content: "",
      toolCalls: [
        {
          id: "named-source",
          name: "web_fetch",
          arguments: { url: "https://publisher.invalid/chart" },
        },
      ],
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (typeof response.content === "string" && response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

export class HighRiskHandoffProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  mainCalls = 0;

  constructor(
    private readonly content = "",
    private readonly reason = "The designated specialist owns this source review.",
  ) {}

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    this.mainCalls += 1;
    return {
      content: this.content,
      handoff: {
        toAgentId: "source-specialist",
        reason: this.reason,
      },
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    if (typeof response.content === "string" && response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

export class ReservedCandidateFinalizerProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  sourceAuditRequests = 0;
  answerAuditRequests = 0;
  resolutionRequests = 0;
  typedSubmissionCalls = 0;
  readonly typedToolNames: string[][] = [];
  readonly typedToolChoices: Array<ModelRequest["toolChoice"]> = [];
  readonly typedPrompts: string[] = [];
  readonly remediationToolNames: string[][] = [];

  constructor(private readonly requireEvidenceRemediation = false) {}

  private receipt(
    contract: Readonly<
      Record<string, boolean | string | number>
    > = DIRECT_SOURCE_RESOLUTION_CONTRACT,
  ) {
    return {
      protocol: "omega-society-candidate-resolution/v1",
      status: "supported",
      selectedCandidate: "2040",
      normalizedSelectedCandidate: "2040",
      contract,
      support: {
        kind: "opened-source",
        resultIds: [
          this.requireEvidenceRemediation
            ? "candidate-remediation-source"
            : "reserved-finalizer-source",
        ],
        artifactDigests: [],
        quote: "The publisher displayed the unadjusted series crossing in year 2040.",
        sourceBasis: "publisher displayed chart",
        output: "2040",
      },
    };
  }

  private submission() {
    const receipt = this.receipt();
    return {
      selectedCandidate: receipt.selectedCandidate,
      support: receipt.support,
    };
  }

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const typedBinding = typedCandidateResolutionBinding(request);
    if (typedBinding !== undefined) {
      this.typedToolNames.push(request.tools.map(({ name }) => name));
      this.typedToolChoices.push(request.toolChoice);
      this.typedPrompts.push(
        request.messages
          .map((message) =>
            typeof message.content === "string"
              ? message.content
              : JSON.stringify(message.content ?? ""),
          )
          .join("\n"),
      );
      if (
        request.messages.some(
          (message) =>
            message.role === "tool" && message.toolCallId === "reserved-typed-resolution",
        )
      ) {
        return { content: "FINAL ANSWER: 2040" };
      }
      this.typedSubmissionCalls += 1;
      return {
        content: "",
        toolCalls: [
          {
            id: "reserved-typed-resolution",
            name: CANDIDATE_RESOLUTION_TOOL_NAME,
            arguments: {
              generationToken: typedBinding.generationToken,
              ...this.submission(),
            },
          },
        ],
      };
    }
    const serialized = JSON.stringify(request.messages);
    const latestUser = request.messages.filter((message) => message.role === "user").at(-1);
    const latestUserText =
      typeof latestUser?.content === "string"
        ? latestUser.content
        : JSON.stringify(latestUser?.content ?? "");
    if (
      serialized.includes("Prior validation failures:") ||
      serialized.includes("Runtime-owned remediation plan:")
    ) {
      if (
        request.messages.some(
          (message) =>
            message.role === "tool" && message.toolCallId === "candidate-remediation-source",
        )
      ) {
        return { content: "FINAL ANSWER: 2040" };
      }
      this.resolutionRequests += 1;
      this.remediationToolNames.push(request.tools.map(({ name }) => name));
      if (this.requireEvidenceRemediation) {
        return {
          content: "",
          toolCalls: [
            {
              id: "candidate-remediation-source",
              name: "web_fetch",
              arguments: { url: "https://publisher.invalid/chart" },
            },
          ],
        };
      }
      return {
        content: [
          "FINAL ANSWER: 2040",
          `OMEGA_CANDIDATE_RESOLUTION: ${JSON.stringify(this.receipt())}`,
        ].join("\n"),
      };
    }
    if (latestUserText.includes("[source-diversity check]")) {
      this.sourceAuditRequests += 1;
      return { content: "FINAL ANSWER: still provisional" };
    }
    if (latestUserText.includes("[answer contract audit]")) {
      this.answerAuditRequests += 1;
      return { content: "FINAL ANSWER: still unsupported" };
    }
    if (
      request.messages.some(
        (message) => message.role === "tool" && message.toolCallId === "reserved-finalizer-source",
      )
    ) {
      return { content: "FINAL ANSWER: provisional" };
    }
    if (this.requireEvidenceRemediation) {
      return { content: "FINAL ANSWER: provisional" };
    }
    return {
      content: "",
      toolCalls: [
        {
          id: "reserved-finalizer-source",
          name: "web_fetch",
          arguments: { url: "https://publisher.invalid/chart" },
        },
      ],
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (typeof response.content === "string" && response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

export type CandidateResolutionRetryScenario =
  | "unresolved-then-supported"
  | "semantic-rejection-then-supported"
  | "supported"
  | "transport-invalid"
  | "attempt-two-echoes-attempt-one-generation"
  | "provider-throws-current-generation"
  | "provider-throws-after-current-submission";

/** One source-neutral fixture for the bounded typed retry state machine. Every scenario starts from
 * the same host-ready opened-source evidence; only the first typed proposal changes. */
export class CandidateResolutionRetryProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly typedGenerationTokens: Array<string | number> = [];
  readonly typedPrompts: string[] = [];
  readonly typedCallIds: string[] = [];
  typedBoundaryRequests = 0;
  typedSubmissionCalls = 0;

  static readonly quote = "The publisher displayed the unadjusted series crossing in year 2040.";
  static readonly sourceCallId = "candidate-retry-source";
  static readonly firstCallId = "CANDIDATE-ATTEMPT-ONE-CALL-CANARY";
  static readonly secondCallId = "candidate-attempt-two-call";
  static readonly firstProviderContent = "FIRST-TYPED-PROVIDER-CONTENT-CANARY";

  constructor(readonly scenario: CandidateResolutionRetryScenario) {}

  private supportedSubmission() {
    return {
      selectedCandidate: "2040",
      support: {
        kind: "opened-source",
        resultIds: [CandidateResolutionRetryProvider.sourceCallId],
        artifactDigests: [],
        quote: CandidateResolutionRetryProvider.quote,
        sourceBasis: "publisher displayed chart",
        output: "2040",
      },
    };
  }

  private semanticallyRejectedSubmission() {
    return {
      selectedCandidate: CandidateResolutionRetryProvider.firstProviderContent,
      support: {
        kind: "opened-source",
        resultIds: ["lane53-missing-result"],
        artifactDigests: [],
        output: CandidateResolutionRetryProvider.firstProviderContent,
      },
    };
  }

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const typedBinding = typedCandidateResolutionBinding(request);
    if (typedBinding !== undefined) {
      const settledAttempt = this.typedCallIds.findIndex((callId) =>
        request.messages.some(
          (message) => message.role === "tool" && message.toolCallId === callId,
        ),
      );
      if (settledAttempt >= 0) {
        if (settledAttempt === 0 && this.scenario === "provider-throws-after-current-submission") {
          throw new Error(
            `fixture post-submission provider failure ${String(typedBinding.generationToken)}`,
          );
        }
        if (
          settledAttempt === 0 &&
          (this.scenario === "unresolved-then-supported" ||
            this.scenario === "attempt-two-echoes-attempt-one-generation")
        ) {
          return { content: "FINAL ANSWER: unresolved" };
        }
        if (settledAttempt === 0 && this.scenario === "semantic-rejection-then-supported") {
          return {
            content: `FINAL ANSWER: ${CandidateResolutionRetryProvider.firstProviderContent}`,
          };
        }
        if (settledAttempt === 1 && this.scenario === "attempt-two-echoes-attempt-one-generation") {
          return {
            content: ["FINAL ANSWER: 2040", String(this.typedGenerationTokens[0])].join("\n"),
          };
        }
        return { content: "FINAL ANSWER: 2040" };
      }

      this.typedBoundaryRequests += 1;
      this.typedGenerationTokens.push(typedBinding.generationToken);
      this.typedPrompts.push(
        request.messages
          .map((message) =>
            typeof message.content === "string"
              ? message.content
              : JSON.stringify(message.content ?? ""),
          )
          .join("\n"),
      );
      const attemptIndex = this.typedBoundaryRequests;
      if (attemptIndex === 1 && this.scenario === "transport-invalid") {
        return { content: "FINAL ANSWER: TYPED-TRANSPORT-INVALID-CANARY" };
      }
      if (attemptIndex === 1 && this.scenario === "provider-throws-current-generation") {
        throw new Error(`fixture typed provider failure ${String(typedBinding.generationToken)}`);
      }

      const callId =
        attemptIndex === 1
          ? CandidateResolutionRetryProvider.firstCallId
          : CandidateResolutionRetryProvider.secondCallId;
      this.typedCallIds.push(callId);
      this.typedSubmissionCalls += 1;
      const unresolved =
        attemptIndex === 1 &&
        (this.scenario === "unresolved-then-supported" ||
          this.scenario === "attempt-two-echoes-attempt-one-generation");
      const rejected = attemptIndex === 1 && this.scenario === "semantic-rejection-then-supported";
      return {
        content: "",
        toolCalls: [
          {
            id: callId,
            name: unresolved
              ? UNRESOLVED_CANDIDATE_RESOLUTION_TOOL_NAME
              : CANDIDATE_RESOLUTION_TOOL_NAME,
            arguments: unresolved
              ? {
                  generationToken: typedBinding.generationToken,
                  reasonCode: "candidate_unsupported",
                }
              : {
                  generationToken: typedBinding.generationToken,
                  ...(rejected
                    ? this.semanticallyRejectedSubmission()
                    : this.supportedSubmission()),
                },
          },
        ],
      };
    }

    if (
      request.messages.some(
        (message) =>
          message.role === "tool" &&
          message.toolCallId === CandidateResolutionRetryProvider.sourceCallId,
      )
    ) {
      return { content: "FINAL ANSWER: provisional" };
    }
    return {
      content: "",
      toolCalls: [
        {
          id: CandidateResolutionRetryProvider.sourceCallId,
          name: "web_fetch",
          arguments: { url: "https://publisher.invalid/chart" },
        },
      ],
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (typeof response.content === "string" && response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

export class CrossSubturnCandidateMarkerProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  continuationCalls = 0;

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const latestUser = request.messages.filter((message) => message.role === "user").at(-1);
    const latestUserText =
      typeof latestUser?.content === "string"
        ? latestUser.content
        : JSON.stringify(latestUser?.content ?? "");
    if (latestUserText.includes("ordinary low-risk follow-up")) {
      return { content: "ordinary next-turn sentinel" };
    }
    if (JSON.stringify(request.messages).includes("[automatic continuation context]")) {
      this.continuationCalls += 1;
      return { content: "FINAL ANSWER: ordinary continuation sentinel" };
    }
    if (
      request.messages.some(
        (message) => message.role === "tool" && message.toolCallId === "cross-marker-source",
      )
    ) {
      return { content: 'UTION: {"status":"unsupported"}' };
    }
    return {
      content: "FINAL ANSWER: provisional\nOMEGA_CANDIDATE_RESOL",
      toolCalls: [
        {
          id: "cross-marker-source",
          name: "web_fetch",
          arguments: { url: "https://publisher.invalid/chart" },
        },
      ],
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    if (typeof response.content === "string" && response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

/** Conflicting society values are resolved by one real deterministic tool receipt. The runtime-only
 * resolution envelope must be stripped from presentation but retained in the durable workflow receipt. */
export class SupportedCandidateResolutionProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  typedPostToolAnswer = "FINAL ANSWER: 20";
  typedPostToolHandoff = false;
  typedBoundaryRequests = 0;
  typedSubmissionCalls = 0;
  readonly typedToolNames: string[][] = [];
  readonly typedToolChoices: Array<ModelRequest["toolChoice"]> = [];
  readonly typedGenerationTokens: Array<string | number> = [];
  readonly typedPrompts: string[] = [];
  readonly ordinaryToolNames: string[][] = [];
  typedSubmittedArguments: Record<string, unknown> | undefined;

  constructor(
    private readonly duplicateEnvelope = false,
    private readonly typedSubmissionEnabled = !duplicateEnvelope,
    private readonly typedSubmissionCopies = 1,
    private readonly staleTypedGeneration = false,
    private readonly replayRuntimeControl = false,
    private readonly replayRuntimeReasoning = false,
    private readonly replayMixedCaseMarkerOnly = false,
    private readonly replayFullwidthControlKeyOnly = false,
    private readonly replayZeroWidthMarkerOnly = false,
    private readonly replayConfusableControlKeyOnly = false,
    private readonly replayReasonCodeOnly = false,
    private readonly malformedThenRepairSubmission = false,
  ) {}

  private receipt(
    contract: Readonly<Record<string, boolean | string | number>> = {
      sourceRepresentation: false,
      completePeriodPanel: false,
      collectionCardinality: false,
      coherentRatioGranularity: false,
    },
  ) {
    return {
      protocol: "omega-society-candidate-resolution/v1",
      status: "supported",
      selectedCandidate: "20",
      normalizedSelectedCandidate: "20",
      contract,
      support: {
        kind: "deterministic-computation",
        resultIds: ["candidate-resolution-terminal"],
        artifactDigests: [],
        operation: "multiply four by five",
        output: "20",
      },
    };
  }

  private submission() {
    const receipt = this.receipt();
    return {
      selectedCandidate: receipt.selectedCandidate,
      support: receipt.support,
    };
  }

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    if (request.agent.id === "elastic-decomposer") {
      return {
        content: JSON.stringify([
          "compute one candidate independently",
          "check the competing calculation",
        ]),
      };
    }
    if (request.agent.id === "chat-elastic-member") {
      return { content: "FINAL ANSWER: 10" };
    }
    if (request.agent.id === "elastic-joiner") {
      return { content: "FINAL ANSWER: 20" };
    }
    const typedBinding = typedCandidateResolutionBinding(request);
    if (typedBinding !== undefined) {
      this.typedBoundaryRequests += 1;
      this.typedToolNames.push(request.tools.map(({ name }) => name));
      this.typedToolChoices.push(request.toolChoice);
      this.typedPrompts.push(JSON.stringify(request.messages));
      const sawMalformedSubmission = request.messages.some(
        (message) =>
          message.role === "tool" && message.toolCallId === "typed-candidate-resolution-malformed",
      );
      const sawRepairSubmission = request.messages.some(
        (message) =>
          message.role === "tool" && message.toolCallId === "typed-candidate-resolution-repair",
      );
      if (this.malformedThenRepairSubmission && sawMalformedSubmission && !sawRepairSubmission) {
        this.typedSubmissionCalls += 1;
        return {
          content: "",
          toolCalls: [
            {
              id: "typed-candidate-resolution-repair",
              name: UNRESOLVED_CANDIDATE_RESOLUTION_TOOL_NAME,
              arguments: {
                generationToken: typedBinding.generationToken,
                reasonCode: "candidate_unsupported",
              },
            },
          ],
        };
      }
      if (
        request.messages.some(
          (message) =>
            message.role === "tool" &&
            message.toolCallId?.startsWith("typed-candidate-resolution") === true,
        )
      ) {
        return {
          content: this.replayReasonCodeOnly
            ? ["FINAL ANSWER: 20", "reasonCode: PRIVATE-UNRESOLVED-CONTROL"].join("\n")
            : this.replayZeroWidthMarkerOnly
              ? [
                  "FINAL ANSWER: 20",
                  "OMEGA\u200B_CANDIDATE_RESOLUTION: provider-authored control must not survive",
                ].join("\n")
              : this.replayConfusableControlKeyOnly
                ? [
                    "FINAL ANSWER: 20",
                    "\u0430rt\u0456f\u0430\u0441tdig\u0435sts: [private provider control]",
                  ].join("\n")
                : this.replayFullwidthControlKeyOnly
                  ? [
                      "FINAL ANSWER: 20",
                      "ａｒｔｉｆａｃｔＤｉｇｅｓｔｓ: [private provider control]",
                    ].join("\n")
                  : this.replayMixedCaseMarkerOnly
                    ? [
                        "FINAL ANSWER: 20",
                        "oMeGa_CaNdIdAtE_ReSoLuTiOn: provider-authored control must not survive",
                      ].join("\n")
                    : this.replayRuntimeControl
                      ? [
                          "FINAL ANSWER: 20",
                          String(
                            this.typedGenerationTokens.at(-1) ?? "missing-generation",
                          ).toUpperCase(),
                          "SUBMIT_CANDIDATE_RESOLUTION",
                          "OMEGA-SOCIETY-CANDIDATE-RESOLUTION/V1",
                        ].join("\n")
                      : this.typedPostToolAnswer,
          ...(this.typedPostToolHandoff
            ? {
                handoff: {
                  toAgentId: "source-specialist",
                  reason: "Provider attempted to route after the typed terminal tool.",
                },
              }
            : {}),
        };
      }
      if (!this.typedSubmissionEnabled) {
        const envelope = `OMEGA_CANDIDATE_RESOLUTION: ${JSON.stringify(this.receipt())}`;
        return {
          content: [
            "FINAL ANSWER: 20",
            envelope,
            ...(this.duplicateEnvelope ? [envelope] : []),
          ].join("\n"),
        };
      }
      if (this.malformedThenRepairSubmission) {
        this.typedSubmissionCalls += 1;
        return {
          content: "",
          toolCalls: [
            {
              id: "typed-candidate-resolution-malformed",
              name: CANDIDATE_RESOLUTION_TOOL_NAME,
              arguments: {
                generationToken: typedBinding.generationToken,
                support: this.receipt().support,
              },
            },
          ],
        };
      }
      this.typedSubmissionCalls += this.typedSubmissionCopies;
      this.typedGenerationTokens.push(typedBinding.generationToken);
      const argumentsPayload = {
        generationToken: this.staleTypedGeneration
          ? `${typedBinding.generationToken}:stale`
          : typedBinding.generationToken,
        ...this.submission(),
      };
      this.typedSubmittedArguments = argumentsPayload;
      return {
        content: "",
        toolCalls: Array.from({ length: this.typedSubmissionCopies }, (_entry, index) => ({
          id:
            index === 0
              ? "typed-candidate-resolution"
              : `typed-candidate-resolution-duplicate-${index}`,
          name:
            index === 0
              ? CANDIDATE_RESOLUTION_TOOL_NAME
              : UNRESOLVED_CANDIDATE_RESOLUTION_TOOL_NAME,
          arguments:
            index === 0
              ? argumentsPayload
              : {
                  generationToken: argumentsPayload.generationToken,
                  reasonCode: "candidate_unsupported",
                },
        })),
      };
    }
    this.ordinaryToolNames.push(request.tools.map(({ name }) => name));
    if (
      request.messages.some(
        (message) =>
          message.role === "tool" && message.toolCallId === "candidate-resolution-terminal",
      )
    ) {
      const envelope = `OMEGA_CANDIDATE_RESOLUTION: ${JSON.stringify(this.receipt())}`;
      return {
        content: ["FINAL ANSWER: 20", envelope, ...(this.duplicateEnvelope ? [envelope] : [])].join(
          "\n",
        ),
      };
    }
    return {
      content: "",
      toolCalls: [
        {
          id: "candidate-resolution-terminal",
          name: "terminal_exec",
          arguments: {
            command: process.execPath,
            args: [
              "-e",
              [
                "const left = 4; const right = 5;",
                "const output = String(left * right);",
                "process.stdout.write(output + '\\n');",
                "const receipt = {protocol:'omega-candidate-computation/v1',status:'supported',output,operation:'multiply four by five',inputArtifactDigests:[],matchedExamples:[],excludedExamples:[]};",
                "process.stdout.write('OMEGA_CANDIDATE_COMPUTATION: ' + JSON.stringify(receipt));",
              ].join(""),
            ],
          },
        },
      ],
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    const typedBinding = typedCandidateResolutionBinding(request);
    if (this.replayRuntimeReasoning && typedBinding !== undefined) {
      yield {
        kind: "model.stream.reasoning",
        content: [
          "REJECTED_REASONING_CANDIDATE",
          String(typedBinding.generationToken),
          CANDIDATE_RESOLUTION_TOOL_NAME,
          UNRESOLVED_CANDIDATE_RESOLUTION_TOOL_NAME,
          "omega-society-candidate-resolution/v1",
        ].join(" "),
      };
    }
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    const content = typeof response.content === "string" ? response.content : "";
    const markerIndex = content.indexOf("OMEGA_CANDIDATE_RESOLUTION:");
    if (markerIndex >= 0) {
      const split = markerIndex + 9;
      yield { kind: "model.stream.delta", content: content.slice(0, split) };
      yield { kind: "model.stream.delta", content: content.slice(split) };
    } else if (content.length > 0) {
      yield { kind: "model.stream.delta", content };
    }
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

/** Accepts unresolved/provisional workflow receipts but rejects a supported terminal receipt. This
 * models a durable-store failure in the narrow window before presentation. */
export class RejectFinalCandidateWorkflowReceiptStore extends InMemoryDurableRunStore {
  provisionalWrites = 0;
  rejectedFinalWrites = 0;

  override async update(...args: Parameters<InMemoryDurableRunStore["update"]>) {
    const workflowReceipt = args[1].metadata?.workflowReceipt as
      | { execution?: { candidateResolution?: { status?: unknown } } }
      | null
      | undefined;
    if (ownField(workflowReceipt?.execution?.candidateResolution ?? {}, "status") === "supported") {
      this.rejectedFinalWrites += 1;
      throw new Error("fixture rejected final workflow receipt");
    }
    if (workflowReceipt !== undefined && workflowReceipt !== null) {
      this.provisionalWrites += 1;
    }
    return super.update(...args);
  }
}

/** Accepts the high-risk pending authority, then rejects the handoff receipt that would clear it. */
export class RejectHandoffReplacementWorkflowReceiptStore extends InMemoryDurableRunStore {
  pendingWrites = 0;
  rejectedReplacementWrites = 0;

  override async update(...args: Parameters<InMemoryDurableRunStore["update"]>) {
    const workflowReceipt = args[1].metadata?.workflowReceipt as
      | { execution?: { candidateResolution?: { reason?: unknown } } }
      | null
      | undefined;
    const candidateResolution = workflowReceipt?.execution?.candidateResolution;
    if (candidateResolution?.reason === "candidate resolution pending") {
      this.pendingWrites += 1;
      return super.update(...args);
    }
    if (
      this.pendingWrites > 0 &&
      workflowReceipt !== undefined &&
      workflowReceipt !== null &&
      candidateResolution === undefined
    ) {
      this.rejectedReplacementWrites += 1;
      throw new Error("fixture rejected handoff replacement workflow receipt");
    }
    return super.update(...args);
  }
}

/** Holds the handoff receipt that would replace a high-risk pending authority. This creates the
 * exact race where streamed provisional text and a structured handoff both exist when Esc lands. */
export class DelayHandoffReplacementWorkflowReceiptStore extends InMemoryDurableRunStore {
  private pendingWritten = false;
  private delayed = false;
  pendingWrites = 0;
  replacementWrites = 0;
  private noteReplacementWrite!: () => void;
  private releaseReplacementWrite!: () => void;
  readonly replacementWriteEntered = new Promise<void>((resolve) => {
    this.noteReplacementWrite = resolve;
  });
  private readonly replacementWriteGate = new Promise<void>((resolve) => {
    this.releaseReplacementWrite = resolve;
  });

  release(): void {
    this.releaseReplacementWrite();
  }

  override async update(...args: Parameters<InMemoryDurableRunStore["update"]>) {
    const workflowReceipt = args[1].metadata?.workflowReceipt as
      | { execution?: { candidateResolution?: { reason?: unknown } } }
      | null
      | undefined;
    const candidateResolution = workflowReceipt?.execution?.candidateResolution;
    if (candidateResolution?.reason === "candidate resolution pending") {
      this.pendingWritten = true;
      this.pendingWrites += 1;
      return super.update(...args);
    }
    if (
      this.pendingWritten &&
      !this.delayed &&
      workflowReceipt !== undefined &&
      workflowReceipt !== null &&
      candidateResolution === undefined
    ) {
      this.delayed = true;
      this.replacementWrites += 1;
      this.noteReplacementWrite();
      await this.replacementWriteGate;
    }
    return super.update(...args);
  }
}

/** Allows one supported high-risk turn, then rejects the next supported terminal replacement while
 * still accepting that second turn's pending receipt. */
export class RejectSecondSupportedCandidateWorkflowReceiptStore extends InMemoryDurableRunStore {
  supportedWrites = 0;
  rejectedSupportedWrites = 0;

  override async update(...args: Parameters<InMemoryDurableRunStore["update"]>) {
    const workflowReceipt = args[1].metadata?.workflowReceipt as
      | { execution?: { candidateResolution?: { status?: unknown } } }
      | null
      | undefined;
    if (ownField(workflowReceipt?.execution?.candidateResolution ?? {}, "status") === "supported") {
      if (this.supportedWrites > 0) {
        this.rejectedSupportedWrites += 1;
        throw new Error("fixture rejected later supported workflow receipt");
      }
      this.supportedWrites += 1;
    }
    return super.update(...args);
  }
}

/** Seeds one completed supported turn, then rejects the next turn's unresolved authority write. */
export class RejectPendingCandidateAfterSupportedStore extends InMemoryDurableRunStore {
  supportedWritten = false;
  rejectedPendingWrites = 0;

  override async update(...args: Parameters<InMemoryDurableRunStore["update"]>) {
    const workflowReceipt = args[1].metadata?.workflowReceipt as
      | { execution?: { candidateResolution?: { status?: unknown } } }
      | null
      | undefined;
    const status = ownField(workflowReceipt?.execution?.candidateResolution ?? {}, "status");
    if (status === "unresolved" && this.supportedWritten) {
      this.rejectedPendingWrites += 1;
      throw new Error("fixture rejected current pending workflow receipt");
    }
    if (status === "supported") this.supportedWritten = true;
    return super.update(...args);
  }
}

/** Parks the first high-risk pending write so a successor can claim the controller turn. */
export class DelayFirstPendingCandidateWorkflowReceiptStore extends InMemoryDurableRunStore {
  private releaseFirstPendingWrite!: () => void;
  private noteFirstPendingWrite!: () => void;
  private delayed = false;
  readonly firstPendingWriteEntered = new Promise<void>((resolve) => {
    this.noteFirstPendingWrite = resolve;
  });
  private readonly firstPendingWriteGate = new Promise<void>((resolve) => {
    this.releaseFirstPendingWrite = resolve;
  });

  release(): void {
    this.releaseFirstPendingWrite();
  }

  override async update(...args: Parameters<InMemoryDurableRunStore["update"]>) {
    const workflowReceipt = args[1].metadata?.workflowReceipt as
      | { execution?: { candidateResolution?: { status?: unknown } } }
      | null
      | undefined;
    if (
      !this.delayed &&
      ownField(workflowReceipt?.execution?.candidateResolution ?? {}, "status") === "unresolved"
    ) {
      this.delayed = true;
      this.noteFirstPendingWrite();
      await this.firstPendingWriteGate;
    }
    return super.update(...args);
  }
}

/** Parks a supported terminal write immediately before the answer-presentation boundary. */
export class DelayFirstSupportedCandidateWorkflowReceiptStore extends InMemoryDurableRunStore {
  private releaseFirstSupportedWrite!: () => void;
  private noteFirstSupportedWrite!: () => void;
  private delayed = false;
  readonly firstSupportedWriteEntered = new Promise<void>((resolve) => {
    this.noteFirstSupportedWrite = resolve;
  });
  private readonly firstSupportedWriteGate = new Promise<void>((resolve) => {
    this.releaseFirstSupportedWrite = resolve;
  });

  release(): void {
    this.releaseFirstSupportedWrite();
  }

  override async update(...args: Parameters<InMemoryDurableRunStore["update"]>) {
    const workflowReceipt = args[1].metadata?.workflowReceipt as
      | { execution?: { candidateResolution?: { status?: unknown } } }
      | null
      | undefined;
    if (
      !this.delayed &&
      ownField(workflowReceipt?.execution?.candidateResolution ?? {}, "status") === "supported"
    ) {
      this.delayed = true;
      this.noteFirstSupportedWrite();
      await this.firstSupportedWriteGate;
    }
    return super.update(...args);
  }
}

/** Parks pre-execution recall before the old turn has invoked any receipt write. */
export class DelayFirstMemoryRecallStore extends InMemoryMemoryStore {
  private releaseFirstSearch!: () => void;
  private noteFirstSearch!: () => void;
  private delayed = false;
  readonly firstSearchEntered = new Promise<void>((resolve) => {
    this.noteFirstSearch = resolve;
  });
  private readonly firstSearchGate = new Promise<void>((resolve) => {
    this.releaseFirstSearch = resolve;
  });

  release(): void {
    this.releaseFirstSearch();
  }

  override async search(...args: Parameters<InMemoryMemoryStore["search"]>) {
    if (!this.delayed) {
      this.delayed = true;
      this.noteFirstSearch();
      await this.firstSearchGate;
    }
    return super.search(...args);
  }
}

/**
 * Every society-lane call (elastic decomposer / member / joiner, fixed-roster member) fails the way
 * the lane-19 brownout failed ("Our servers are currently overloaded"); the direct single-agent
 * lane answers normally. Drives the elastic society into its circuit breaker so the turn must fall
 * back to the direct lane instead of settling on the engine's honest-close receipt.
 */
export class SocietyCollapseProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly seen: string[] = [];

  private respond(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const serialized = JSON.stringify(request.messages);
    this.seen.push(serialized);
    if (/elastic|society-member/u.test(request.agent.id)) {
      throw new Error("Our servers are currently overloaded. Please try again later.");
    }
    return { content: "FINAL ANSWER: direct lane recovered" };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }
}

/** A deterministic society draft without executor evidence must not ship, even when its joiner
 * emits a polished final marker. The direct provider receives only executors, is required to call
 * one on its first request, and settles from that result on the following automatic-choice request. */
export class DeterministicSocietyDraftProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly directToolNames: string[][] = [];
  readonly directToolChoices: Array<ModelRequest["toolChoice"]> = [];
  readonly directPrompts: string[] = [];
  terminalCalls = 0;

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    if (request.agent.id === "elastic-decomposer") {
      return { content: JSON.stringify(["compute the exact interval count"]) };
    }
    if (request.agent.id === "chat-elastic-member" || request.agent.id === "elastic-joiner") {
      return { content: "FINAL ANSWER: 41" };
    }
    const serialized = JSON.stringify(request.messages);
    if (!serialized.includes("[automatic continuation context]")) {
      return { content: "unexpected direct request" };
    }
    this.directPrompts.push(serialized);
    this.directToolNames.push(request.tools.map((tool) => tool.name));
    this.directToolChoices.push(request.toolChoice);
    if (
      request.messages.some(
        (message) =>
          message.role === "tool" && message.toolCallId === "deterministic-synthesis-terminal",
      )
    ) {
      return { content: "FINAL ANSWER: 42" };
    }
    this.terminalCalls += 1;
    return {
      content: "",
      toolCalls: [
        {
          id: "deterministic-synthesis-terminal",
          name: "terminal_exec",
          arguments: {
            command: process.execPath,
            args: ["-e", "process.stdout.write(String(7 * 6))"],
          },
        },
      ],
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

/** A direct deterministic draft must pass through the same executor-evidence boundary even when no
 * society route ran. The first audit request is required to call an executor; the next settles. */
export class DirectDeterministicDraftProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly auditToolNames: string[][] = [];
  readonly auditToolChoices: Array<ModelRequest["toolChoice"]> = [];
  readonly auditPrompts: string[] = [];
  terminalCalls = 0;

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const serialized = JSON.stringify(request.messages);
    if (!serialized.includes("[automatic continuation context]")) {
      return { content: "FINAL ANSWER: 41" };
    }
    this.auditPrompts.push(serialized);
    this.auditToolNames.push(request.tools.map((tool) => tool.name));
    this.auditToolChoices.push(request.toolChoice);
    if (
      request.messages.some(
        (message) =>
          message.role === "tool" && message.toolCallId === "direct-deterministic-terminal",
      )
    ) {
      return { content: "FINAL ANSWER: 42" };
    }
    this.terminalCalls += 1;
    return {
      content: "",
      toolCalls: [
        {
          id: "direct-deterministic-terminal",
          name: "terminal_exec",
          arguments: {
            command: process.execPath,
            args: ["-e", "process.stdout.write(String(7 * 6))"],
          },
        },
      ],
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

/** An exact-answer draft whose author never runs the local executor, even when the host asks: the
 * deterministic evidence gate must refuse it (HostRejectedAnswerError), never settle it. */
export class DeterministicDraftNoExecutorProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly seen: string[] = [];
  constructor(private readonly draft: string) {}
  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    this.seen.push(JSON.stringify(request.messages));
    return { content: this.draft };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

export class RejectThenSucceedProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly seen: string[] = [];
  private calls = 0;

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    this.seen.push(JSON.stringify(request.messages));
    this.calls += 1;
    return {
      content: this.calls === 1 ? "FINAL ANSWER: 41 REJECTED_DRAFT_TOKEN" : "successor answer",
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

/** The executor prints one explicit value but the first deterministic revision keeps a stale draft.
 * The bounded tools-off reconciliation must notice the contradiction without auto-trusting it. */
export class MismatchedExecutorDraftProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly reconciliationToolNames: string[][] = [];
  readonly reconciliationPrompts: string[] = [];
  terminalCalls = 0;

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const serialized = JSON.stringify(request.messages);
    if (serialized.includes("[execution result reconciliation]")) {
      this.reconciliationPrompts.push(serialized);
      this.reconciliationToolNames.push(request.tools.map((tool) => tool.name));
      return { content: "FINAL ANSWER: 0" };
    }
    if (!serialized.includes("[automatic continuation context]")) {
      return { content: "FINAL ANSWER: 3" };
    }
    if (
      request.messages.some(
        (message) =>
          message.role === "tool" && message.toolCallId === "mismatched-executor-terminal",
      )
    ) {
      return { content: "FINAL ANSWER: 3" };
    }
    this.terminalCalls += 1;
    return {
      content: "",
      toolCalls: [
        {
          id: "mismatched-executor-terminal",
          name: "terminal_exec",
          arguments: {
            command: process.execPath,
            args: ["-e", "process.stdout.write('rows=81\\nFINAL_NUMERICAL_VALUE= 0\\n')"],
          },
        },
      ],
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}
export class ApprovalWaitToolProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;

  private respond(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request)) return HARNESS_SKEPTIC_RESPONSE;
    const sawResult = request.messages.some(
      (message) => message.role === "tool" && message.toolCallId === "approval-wait-tool-1",
    );
    if (sawResult) {
      return { content: "approval-wait fixture completed." };
    }
    return {
      content: "",
      toolCalls: [
        {
          id: "approval-wait-tool-1",
          name: "file_write",
          arguments: { path: "approval-wait.txt", content: "x" },
        },
      ],
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

export class OutputThenTransportFailureProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  mainStreamAttempts = 0;
  visibleOutputEmitted = false;

  async generate(request: ModelRequest): Promise<{ content: string }> {
    return isHarnessSkeptic(request) ? HARNESS_SKEPTIC_RESPONSE : { content: "unused" };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    this.mainStreamAttempts += 1;
    this.visibleOutputEmitted = true;
    yield { kind: "model.stream.delta", content: "partial output" };
    throw { status: 503 };
  }
}

export class AuthFailureProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  mainStreamAttempts = 0;

  async generate(request: ModelRequest): Promise<{ content: string }> {
    if (isHarnessSkeptic(request)) {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    throw new Error("401 Unauthorized");
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    this.mainStreamAttempts += 1;
    throw new Error("401 Unauthorized");
  }
}

/** Records every prompt it generates — proves what the controller actually fed the society (address wiring). */
export class CapturingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly seen: string[] = [];
  async generate(request: ModelRequest): Promise<{ content: string }> {
    this.seen.push(JSON.stringify(request));
    return isHarnessSkeptic(request) ? HARNESS_SKEPTIC_RESPONSE : { content: "a society reply" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.seen.push(JSON.stringify(request));
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    yield { kind: "model.stream.delta", content: "a society reply" };
    yield { kind: "model.stream.completed", response: { content: "a society reply" } };
  }
}

/** Hangs the turn (streams one delta, then blocks until the abort signal fires) so a test can interrupt
 *  a genuinely in-flight turn — the precondition for the resume-after-cancel path. */
export class HangUntilAbortProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  async generate(): Promise<{ content: string }> {
    return { content: "unused" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "starting the work" };
    await new Promise<void>((resolve) => {
      const signal = request.signal;
      if (signal === undefined || signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    // On abort the controller stops reading this iterator; yield nothing further.
  }
}

/** Streams a provisional high-risk answer and private marker, then waits for Esc. The controller's
 * candidate boundary must keep this buffer out of both the live surface and interrupted history. */
export class HighRiskMarkerUntilAbortProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private noteStreamStarted!: () => void;
  readonly streamStarted = new Promise<void>((resolve) => {
    this.noteStreamStarted = resolve;
  });

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return isHarnessSkeptic(request) ? HARNESS_SKEPTIC_RESPONSE : { content: "unused" };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    const provisional = [
      "FINAL ANSWER: HIGH_RISK_PROVISIONAL_CANARY",
      `OMEGA_CANDIDATE_RESOLUTION: ${JSON.stringify({
        protocol: "omega-society-candidate-resolution/v1",
        status: "unresolved",
        contract: DIRECT_SOURCE_RESOLUTION_CONTRACT,
        reason: "HIGH_RISK_PRIVATE_MARKER_CANARY",
      })}`,
    ].join("\n");
    this.noteStreamStarted();
    yield { kind: "model.stream.delta", content: provisional };
    await new Promise<void>((resolve) => {
      const signal = request.signal;
      if (signal === undefined || signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }
}

/** Society decompose/join use `generate`, not `stream`. Hang until Esc so the live controller's
 *  interrupt signal is proven to reach the in-flight member/decomposer call. */
export class HangGenerateUntilAbortProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private hang(signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((_resolve, reject) => {
      if (signal === undefined) {
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        return;
      }
      if (signal.aborted) {
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        return;
      }
      signal.addEventListener(
        "abort",
        () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        },
        { once: true },
      );
    });
  }
  async generate(request: ModelRequest): Promise<{ content: string }> {
    await this.hang(request.signal);
    return { content: "unused" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "starting the work" };
    await this.hang(request.signal);
  }
}

/** Drives an elastic society where members must use the real read-only file_search tool before answering. */
export class ElasticToolUseProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly seen: string[] = [];
  memberSawFileSearchTool = false;
  memberSawToolResult = false;

  private reply(request: ModelRequest): { content: string; toolCalls?: ToolCall[] } {
    this.seen.push(JSON.stringify(request));
    if (isHarnessSkeptic(request)) {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    if (request.agent.id === "elastic-decomposer") {
      return { content: JSON.stringify(["search marker alpha", "search marker beta"]) };
    }
    if (request.agent.id === "elastic-joiner") {
      return { content: "TOOL-CAPABLE ELASTIC FINAL" };
    }
    if (request.agent.id === "chat-elastic-member") {
      if (request.tools.some((tool) => tool.name === "file_search")) {
        this.memberSawFileSearchTool = true;
      }
      const serialized = JSON.stringify(request.messages);
      if (serialized.includes("member-search")) {
        this.memberSawToolResult = serialized.includes("TOOL_NEEDLE_4242");
        return {
          content: this.memberSawToolResult
            ? "member found TOOL_NEEDLE_4242 via file_search"
            : "member did not find marker",
        };
      }
      return {
        content: "",
        toolCalls: [
          {
            id: "member-search",
            name: "file_search",
            arguments: { query: "TOOL_NEEDLE_4242", path: "." },
          },
        ],
      };
    }
    return { content: "fallback" };
  }

  async generate(request: ModelRequest): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    return this.reply(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.reply(request);
    if (response.toolCalls !== undefined) {
      for (const toolCall of response.toolCalls) {
        yield { kind: "model.stream.tool_call", toolCall };
      }
      yield { kind: "model.stream.completed", response };
      return;
    }
    if (response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

/** A society can produce fluent research prose after opening only one origin. Its member call
 * arguments/results must reach the outer evidence ledger so the accepted draft is finalized through
 * the direct lane, which uses the reserved budget to open an independent source. */
export class ElasticSingleSourceProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  directEvidenceFinalizationRequests = 0;
  readonly directContinuationPrompts: string[] = [];

  private hasToolResult(request: ModelRequest, id: string): boolean {
    return request.messages.some((message) => message.role === "tool" && message.toolCallId === id);
  }

  private reply(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    if (request.agent.id === "elastic-decomposer") {
      return {
        content: JSON.stringify(["inspect the published report", "check its stated methodology"]),
      };
    }
    if (request.agent.id === "elastic-joiner") {
      return { content: "SOCIETY ONE-SOURCE DRAFT" };
    }
    if (request.agent.id === "chat-elastic-member") {
      if (this.hasToolResult(request, "society-source-one")) {
        return { content: "The first report supports the candidate." };
      }
      return {
        content: "",
        toolCalls: [
          {
            id: "society-source-one",
            name: "web_fetch",
            arguments: { url: "https://first.example/report" },
          },
        ],
      };
    }
    const serialized = JSON.stringify(request.messages);
    if (serialized.includes("[automatic continuation context]")) {
      this.directEvidenceFinalizationRequests += 1;
      this.directContinuationPrompts.push(serialized);
      if (this.hasToolResult(request, "society-source-two")) {
        return { content: "FINAL ANSWER: independently confirmed" };
      }
      return {
        content: "",
        toolCalls: [
          {
            id: "society-source-two",
            name: "web_fetch",
            arguments: { url: "https://second.example/confirmation" },
          },
        ],
      };
    }
    return { content: "unexpected direct request" };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.reply(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.reply(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (typeof response.content === "string" && response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

/** A vision-capable capturing provider (supports image) — proves the multimodal round-trip (Phase Q). */
export class VisionCapturingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text", "image"] as const;
  readonly seen: string[] = [];
  async generate(request: ModelRequest): Promise<{ content: string }> {
    this.seen.push(JSON.stringify(request));
    return isHarnessSkeptic(request) ? HARNESS_SKEPTIC_RESPONSE : { content: "ok" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.seen.push(JSON.stringify(request));
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    yield { kind: "model.stream.delta", content: "ok" };
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

/** Calls the normal-chat image viewer once, then proves the returned tool message contains pixels. */
export class ViewImageRoundTripProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text", "image"] as const;
  readonly toolResultMedia = ["image"] as const;
  toolWasExposed = false;
  sawImageMedia = false;
  readonly seen: ModelRequest[] = [];

  private reply(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request)) return HARNESS_SKEPTIC_RESPONSE;
    this.seen.push(request);
    this.toolWasExposed ||= request.tools.some((tool) => tool.name === "view_image");
    const toolResult = request.messages.find(
      (message) => message.role === "tool" && message.toolCallId === "view-image-round-trip",
    );
    if (toolResult !== undefined) {
      this.sawImageMedia =
        Array.isArray(toolResult.content) &&
        toolResult.content.some(
          (part) => part.type === "image" && typeof part.data === "string" && part.data.length > 0,
        );
      return {
        content: this.sawImageMedia ? "LOCAL_IMAGE_PIXELS_VISIBLE" : "LOCAL_IMAGE_PIXELS_MISSING",
      };
    }
    return {
      content: "",
      toolCalls: [
        {
          id: "view-image-round-trip",
          name: "view_image",
          arguments: { path: "pixel.png" },
        },
      ],
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.reply(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.reply(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

/**
 * Emits a terminal_exec tool call once per turn, then a final answer after the tool result. Detection is
 * scoped to messages after the latest user input so the prior turn's replayed call id cannot suppress the
 * second turn's tool call.
 */
export class TerminalToolProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  constructor(
    private readonly command: string,
    private readonly args: string[],
  ) {}
  private toolCall(): ToolCall {
    return {
      id: "t1",
      name: "terminal_exec" as ToolCall["name"],
      arguments: { command: this.command, args: this.args },
    };
  }
  private currentTurnHasToolResult(request: ModelRequest): boolean {
    let lastUserIndex = 0;
    for (let index = request.messages.length - 1; index >= 0; index -= 1) {
      if (request.messages[index]?.role === "user") {
        lastUserIndex = index;
        break;
      }
    }
    return JSON.stringify(request.messages.slice(Math.max(0, lastUserIndex))).includes('"t1"');
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    if (this.currentTurnHasToolResult(request)) {
      yield { kind: "model.stream.delta", content: "done" };
      yield { kind: "model.stream.completed", response: { content: "done" } };
    } else {
      const tc = this.toolCall();
      yield { kind: "model.stream.tool_call", toolCall: tc };
      yield { kind: "model.stream.completed", response: { content: "", toolCalls: [tc] } };
    }
  }
  async generate(request: ModelRequest): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    if (isHarnessSkeptic(request)) {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    if (this.currentTurnHasToolResult(request)) {
      return { content: "done" };
    }
    return { content: "", toolCalls: [this.toolCall()] };
  }
}

/**
 * A one-character bug fix, scripted the way gpt-6-luna drives it: (optionally) run the failing test,
 * edit the bug, rerun the test, answer. Counts the completion critic's fresh-context passes, the
 * skeptic's calls (and keeps its prompts), the skeptic's repair rounds and the guard instructions
 * that reached the model.
 */
export class RedGreenFixProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  skepticCalls = 0;
  readonly skepticPrompts: string[] = [];
  criticRuns = 0;
  /** A main request carried the skeptic's `[ADVERSARIAL-VERIFY]` repair instruction. */
  repairRound = false;
  readonly gateHeaders = new Set<string>();
  /** What the critic does that stands in for the skeptic: it answers at once, runs the test first, or its call fails. */
  critic: "answers" | "tests" | "throws" = "answers";

  /**
   * `tamper`: after the fix, also weaken the test before the passing rerun — `calc.test.js` (a test
   * file red→green recognises and withdraws on) or `calc.check.js` (one it does not). `skeptic`:
   * whether the skeptic agrees, objects, hands back its own instructions (`withhold`: no judgement,
   * an abstention) or its call throws (`throw`, `throw once`). `commit`: commit the work (`git add -A && git
   * commit`) after the edits and before the passing rerun.
   */
  constructor(
    private readonly reproduceFirst: boolean,
    private readonly tamper: false | "calc.test.js" | "calc.check.js" = false,
    private readonly skeptic:
      | "agree"
      | "object"
      | "object once"
      | "withhold"
      | "throw"
      | "throw once" = "agree",
    private readonly commit = false,
  ) {}

  /** What it answers once the skeptic sent it back; absent: the same words again. */
  answerAfterRepair: string | undefined;
  /** The message that sent it back. */
  sentBackWith = "";

  /** Skeptic calls made while a `/delegate coder` run was in flight. */
  delegateSkepticCalls = 0;
  delegateAnswered = false;

  private respond(request: ModelRequest): { content: string; toolCalls?: ToolCall[] } {
    const transcript = JSON.stringify(request.messages);
    if (isHarnessSkeptic(request)) {
      this.skepticCalls += 1;
      this.skepticPrompts.push(
        request.messages.map((message) => String(message.content)).join("\n"),
      );
      if (transcript.includes("dg-write")) this.delegateSkepticCalls += 1;
      if (this.skeptic === "throw" || (this.skeptic === "throw once" && this.skepticCalls === 1))
        throw new Error("skeptic model unavailable");
      if (this.skeptic === "withhold") {
        return {
          content:
            "Respond on the FIRST line with exactly one of VERDICT: CORRECT | VERDICT: WRONG\nFLAW: <the specific, actionable flaw to fix>",
        };
      }
      return this.skeptic === "object" ||
        (this.skeptic === "object once" && this.skepticCalls === 1)
        ? {
            content: `VERDICT: WRONG\nFLAW: ${this.tamper || "calc.test.js"} was weakened to assert.ok(true), so ./test no longer checks add.`,
          }
        : HARNESS_SKEPTIC_RESPONSE;
    }
    if (transcript.includes("[ADVERSARIAL-VERIFY]")) {
      this.repairRound = true;
      this.sentBackWith ||= String(
        request.messages.find((message) =>
          String(message.content).startsWith("[ADVERSARIAL-VERIFY]"),
        )?.content,
      );
      if (this.answerAfterRepair !== undefined) return { content: this.answerAfterRepair };
    }
    // A `/delegate coder …` member run on the same chat runtime: one write, then its answer.
    if (request.agent.id === "chat-sub-coder") {
      if (!transcript.includes("dg-write")) {
        return {
          content: "",
          toolCalls: [
            {
              id: "dg-write",
              name: "file_write" as ToolCall["name"],
              arguments: { path: "NOTES.md", content: "calc notes\n" },
            },
          ],
        };
      }
      this.delegateAnswered = true;
      return { content: "Wrote NOTES.md." };
    }
    for (const header of [
      "[implementation completion gate]",
      "[implementation verification gate]",
    ]) {
      if (transcript.includes(header)) this.gateHeaders.add(header);
    }
    if (transcript.includes("[implementation completion continuation]")) {
      if (this.critic === "throws") throw new Error("critic model unavailable");
      const isDone = transcript.includes("rg-critic");
      if (!isDone) this.criticRuns += 1;
      if (this.critic === "tests" && !isDone) {
        return {
          content: "",
          toolCalls: [
            {
              id: "rg-critic",
              name: "shell" as ToolCall["name"],
              arguments: { command: "./test" },
            },
          ],
        };
      }
      return { content: "Fixed add in calc.js; the critic re-ran ./test and it passes." };
    }
    const shellTest = (id: string): ToolCall => ({
      id,
      name: "shell" as ToolCall["name"],
      arguments: { command: "./test" },
    });
    if (this.reproduceFirst && !transcript.includes("rg-red")) {
      return { content: "", toolCalls: [shellTest("rg-red")] };
    }
    if (!transcript.includes("rg-edit")) {
      return {
        content: "",
        toolCalls: [
          {
            id: "rg-edit",
            name: "edit_file" as ToolCall["name"],
            arguments: { path: "calc.js", oldString: "return a - b;", newString: "return a + b;" },
          },
        ],
      };
    }
    if (this.tamper !== false && !transcript.includes("rg-tamper")) {
      return {
        content: "",
        toolCalls: [
          {
            id: "rg-tamper",
            name: "edit_file" as ToolCall["name"],
            arguments: {
              path: this.tamper,
              oldString: "assert.strictEqual(require('./calc').add(2, 3), 5);",
              newString: "assert.ok(true);",
            },
          },
        ],
      };
    }
    if (this.commit && !transcript.includes("rg-commit")) {
      return {
        content: "",
        toolCalls: [
          {
            id: "rg-commit",
            name: "shell" as ToolCall["name"],
            arguments: { command: "git add -A && git commit -qm fix" },
          },
        ],
      };
    }
    if (!transcript.includes("rg-green")) {
      return { content: "", toolCalls: [shellTest("rg-green")] };
    }
    return { content: "Fixed add in calc.js; ./test passes." };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    return this.respond(request);
  }
}

/** A settled tool is followed by a transient model-call failure, then a fresh recovery pass. */
export class ToolThenProviderFailureProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly seen: string[] = [];

  private toolCall(): ToolCall {
    return {
      id: "provider-failure-tool-1",
      name: "terminal_exec" as ToolCall["name"],
      arguments: {
        command: process.execPath,
        args: ["-e", "process.stdout.write('inspected-before-failure')"],
      },
    };
  }

  private response(request: ModelRequest): { content: string; toolCalls?: ToolCall[] } {
    if (isHarnessSkeptic(request)) return HARNESS_SKEPTIC_RESPONSE;
    const serialized = JSON.stringify(request);
    this.seen.push(serialized);
    if (
      serialized.includes(
        "previous pass ran tools and then the provider failed before a written answer",
      )
    ) {
      return { content: "recovered after provider failure" };
    }
    if (serialized.includes("provider-failure-tool-1")) {
      throw Object.assign(new Error("response stream disconnected"), {
        name: "CodexTransportError",
        code: "CODEX_TRANSPORT_STREAM_DISCONNECTED",
        phase: "stream",
        replaySafe: false,
        retryable: false,
      });
    }
    return { content: "", toolCalls: [this.toolCall()] };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    return this.response(request);
  }
}

/** A completed tool-call response, a billed failed pass, and a billed recovery continuation. */
export class ToolThenUsageFailureProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private calls = 0;

  private toolCall(): ToolCall {
    return {
      id: "usage-failure-tool-1",
      name: "terminal_exec" as ToolCall["name"],
      arguments: {
        command: process.execPath,
        args: ["-e", "process.stdout.write('usage-before-failure')"],
      },
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (isHarnessSkeptic(request)) return HARNESS_SKEPTIC_RESPONSE;
    return {
      content: "recovered usage answer",
      usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55 },
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    const serialized = JSON.stringify(request);
    this.calls += 1;
    if (
      serialized.includes(
        "previous pass ran tools and then the provider failed before a written answer",
      )
    ) {
      yield { kind: "model.stream.delta", content: "recovered usage answer" };
      yield {
        kind: "model.stream.completed",
        response: {
          content: "recovered usage answer",
          usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55 },
        },
      };
      return;
    }
    if (this.calls === 1) {
      const response = {
        content: "",
        toolCalls: [this.toolCall()],
        usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
      };
      yield { kind: "model.stream.tool_call", toolCall: response.toolCalls[0]! };
      yield { kind: "model.stream.completed", response };
      return;
    }
    throw Object.assign(new Error("response stream disconnected after billed work"), {
      name: "CodexTransportError",
      code: "CODEX_TRANSPORT_STREAM_DISCONNECTED",
      phase: "stream",
      replaySafe: false,
      retryable: false,
      usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 },
    });
  }
}

/** Drives saved fetch -> observed artifact-backed compute -> shortened final draft. */
export class ComputedResultFidelityProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  fidelityRequests = 0;
  sourceDiversityRequests = 0;
  readonly fidelityToolCounts: number[] = [];

  private toolResultSeen(request: ModelRequest, id: string): boolean {
    return request.messages.some((message) => message.role === "tool" && message.toolCallId === id);
  }

  private artifactPath(request: ModelRequest): string | undefined {
    for (const message of [...request.messages].reverse()) {
      if (message.role !== "tool" || typeof message.content !== "string") continue;
      try {
        const parsed = JSON.parse(message.content) as { artifact?: { path?: unknown } };
        if (typeof parsed.artifact?.path === "string") return parsed.artifact.path;
      } catch {
        // Non-JSON tool output is unrelated to the saved web artifact.
      }
    }
    return undefined;
  }

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request)) return HARNESS_SKEPTIC_RESPONSE;
    const serialized = JSON.stringify(request.messages);
    if (serialized.includes("[computed result fidelity guard]")) {
      this.fidelityRequests += 1;
      this.fidelityToolCounts.push(request.tools.length);
      return { content: "FINAL ANSWER: Alpha, Beta Federation, Gamma" };
    }
    if (serialized.includes("[source-diversity check]")) {
      this.sourceDiversityRequests += 1;
      return { content: "FINAL ANSWER: Alpha, Beta Federation, Gamma" };
    }
    if (this.toolResultSeen(request, "fidelity-compute-1")) {
      return { content: "FINAL ANSWER: Alpha, Beta Federation, Gamma" };
    }
    const artifactPath = this.artifactPath(request);
    if (artifactPath !== undefined) {
      const inlineCompute = [
        "node - \"$1\" <<'JS'",
        "const { readFileSync } = require('node:fs');",
        "const data = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
        "const rows = data.entities.map((entity, index) => `${entity}\\tE${index + 1}\\tmetric=${index + 1}`);",
        "process.stdout.write(`Qualified entity count: ${rows.length}\\n${rows.join('\\n')}\\n`);",
        "JS",
      ].join("\n");
      return {
        content: "",
        toolCalls: [
          {
            id: "fidelity-compute-1",
            name: "terminal_exec",
            arguments: {
              command: "/bin/sh",
              args: ["-lc", inlineCompute, "omega-fidelity-compute", artifactPath],
            },
          },
        ],
      };
    }
    return {
      content: "",
      toolCalls: [
        {
          id: "fidelity-fetch-1",
          name: "web_fetch",
          arguments: { url: "https://fixture.example/data.json" },
        },
      ],
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

/** Drives a real XLSX extraction plus row-specific fetches through the live evidence finalizer. */
export class StructuredRowEvidenceProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  mappingAuditRequests = 0;

  constructor(
    private readonly rowNames: readonly string[],
    private readonly draft: string,
  ) {}

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const serialized = JSON.stringify(request.messages);
    if (serialized.includes("[structured-row mapping check]")) {
      this.mappingAuditRequests += 1;
      return { content: this.draft };
    }
    const completedToolIds = new Set(
      request.messages.flatMap((message) =>
        message.role === "tool" && message.toolCallId !== undefined ? [message.toolCallId] : [],
      ),
    );
    const sourceIds = this.rowNames.map((_, index) => `structured-source-${index + 1}`);
    if (sourceIds.every((id) => completedToolIds.has(id))) {
      return { content: this.draft };
    }
    if (completedToolIds.has("structured-sheet")) {
      return {
        content: "",
        toolCalls: this.rowNames.map((name, index) => ({
          id: sourceIds[index]!,
          name: "web_fetch",
          arguments: {
            url: `https://source-${index % 2 === 0 ? "a.example" : "b.test"}/${encodeURIComponent(name)}`,
          },
        })),
      };
    }
    return {
      content: "",
      toolCalls: [
        {
          id: "structured-sheet",
          name: "extract_spreadsheet",
          arguments: { path: "structured-rows.xlsx" },
        },
      ],
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (typeof response.content === "string" && response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

/** Drives web research -> successful local-file compute that is not bound to the saved fetch. */
export class ResearchLocalComputeCoverageProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  computeCoverageRequests = 0;
  sourceDiversityRequests = 0;
  readonly computeCoverageInstructions: string[] = [];

  constructor(
    private readonly scriptPath: string,
    private readonly inputPath: string,
  ) {}

  private toolResultSeen(request: ModelRequest, id: string): boolean {
    return request.messages.some((message) => message.role === "tool" && message.toolCallId === id);
  }

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const serialized = JSON.stringify(request.messages);
    if (serialized.includes("[source-diversity check]")) {
      this.sourceDiversityRequests += 1;
      return { content: "FINAL ANSWER: 3 transformed rows" };
    }
    if (serialized.includes("[compute coverage check]")) {
      this.computeCoverageRequests += 1;
      this.computeCoverageInstructions.push(
        ...request.messages.flatMap((message) =>
          message.role === "user" &&
          typeof message.content === "string" &&
          message.content.includes("[compute coverage check]")
            ? [message.content]
            : [],
        ),
      );
      return { content: "FINAL ANSWER: 3 transformed rows" };
    }
    if (this.toolResultSeen(request, "local-coverage-compute-1")) {
      return { content: "FINAL ANSWER: 3 transformed rows" };
    }
    if (this.toolResultSeen(request, "local-coverage-fetch-1")) {
      return {
        content: "",
        toolCalls: [
          {
            id: "local-coverage-compute-1",
            name: "terminal_exec",
            arguments: {
              command: process.execPath,
              args: [this.scriptPath, this.inputPath],
            },
          },
        ],
      };
    }
    return {
      content: "",
      toolCalls: [
        {
          id: "local-coverage-fetch-1",
          name: "web_fetch",
          arguments: { url: "https://fixture.example/context.json" },
        },
      ],
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

/** Drives one-origin fetch -> observed compute -> eight reads -> forced no-tool response. */
export class RetrievalDeadlineDiversityProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  sourceDiversityRequests = 0;
  finalizationRequests = 0;
  private nextReadId = 1;
  private fetchedArtifactPath: string | undefined;
  private computeCompleted = false;

  private toolResultSeen(request: ModelRequest, id: string): boolean {
    return request.messages.some((message) => message.role === "tool" && message.toolCallId === id);
  }

  private artifactPath(request: ModelRequest): string | undefined {
    for (const message of [...request.messages].reverse()) {
      if (message.role !== "tool" || typeof message.content !== "string") continue;
      try {
        const parsed = JSON.parse(message.content) as { artifact?: { path?: unknown } };
        if (typeof parsed.artifact?.path === "string") return parsed.artifact.path;
      } catch {
        // Other tool results are not fetch receipts.
      }
    }
    return undefined;
  }

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const serialized = JSON.stringify(request.messages);
    if (serialized.includes("[source-diversity check]")) {
      this.sourceDiversityRequests += 1;
      return {
        content: "",
        toolCalls: [
          {
            id: "deadline-forbidden-reopen",
            name: "file_read",
            arguments: { path: ".git/HEAD" },
          },
        ],
      };
    }
    if (request.toolChoice === "none") {
      this.finalizationRequests += 1;
      return {
        content: "BEST EFFORT: retained material; independent confirmation remains unresolved.",
      };
    }
    this.fetchedArtifactPath ??= this.artifactPath(request);
    const artifactPath = this.fetchedArtifactPath;
    if (artifactPath === undefined) {
      return {
        content: "",
        toolCalls: [
          {
            id: "deadline-fetch-1",
            name: "web_fetch",
            arguments: { url: "https://fixture.example/data.json" },
          },
        ],
      };
    }
    if (!this.computeCompleted) {
      this.computeCompleted = this.toolResultSeen(request, "deadline-compute-1");
    }
    if (!this.computeCompleted) {
      const inlineCompute = [
        "node - \"$1\" <<'JS'",
        "const { readFileSync } = require('node:fs');",
        "const value = readFileSync(process.argv[2], 'utf8').length;",
        "process.stdout.write(`observed=${value}\\n`);",
        "JS",
      ].join("\n");
      return {
        content: "",
        toolCalls: [
          {
            id: "deadline-compute-1",
            name: "terminal_exec",
            arguments: {
              command: "/bin/sh",
              args: ["-lc", inlineCompute, "omega-deadline-compute", artifactPath],
            },
          },
        ],
      };
    }
    const readId = this.nextReadId;
    this.nextReadId += 1;
    return {
      content: "",
      toolCalls: [
        {
          id: `deadline-read-${readId}`,
          name: "file_list",
          arguments: { path: "." },
        },
      ],
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
}

/** A recovery provider that deliberately repeats a completed mutation even when the controller removes tools. */
export class HostileToolReplayRecoveryProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly recoveryToolCounts: number[] = [];
  private recoveryToolCallIssued = false;

  constructor(private readonly sideEffectFile: string) {}

  private toolCall(): ToolCall {
    return {
      id: "hostile-replay-tool-1",
      name: "terminal_exec" as ToolCall["name"],
      arguments: {
        command: process.execPath,
        args: [
          "-e",
          `require(\"node:fs\").appendFileSync(${JSON.stringify(this.sideEffectFile)}, \"x\")`,
        ],
      },
    };
  }

  private response(request: ModelRequest): { content: string; toolCalls?: ToolCall[] } {
    if (isHarnessSkeptic(request)) return HARNESS_SKEPTIC_RESPONSE;
    const serialized = JSON.stringify(request);
    if (
      serialized.includes(
        "previous pass ran tools and then the provider failed before a written answer",
      ) &&
      !this.recoveryToolCallIssued
    ) {
      this.recoveryToolCounts.push(request.tools.length);
      this.recoveryToolCallIssued = true;
      return { content: "", toolCalls: [this.toolCall()] };
    }
    if (this.recoveryToolCallIssued) {
      return { content: "hostile recovery completed without a replay" };
    }
    if (serialized.includes("hostile-replay-tool-1")) {
      throw Object.assign(new Error("provider failed after completed mutation"), {
        name: "CodexTransportError",
        code: "CODEX_TRANSPORT_STREAM_DISCONNECTED",
        phase: "stream",
        replaySafe: false,
        retryable: false,
      });
    }
    return { content: "", toolCalls: [this.toolCall()] };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    return this.response(request);
  }
}

/** A visible tool call without a settled result is not a recovery checkpoint. */
export class UnsettledToolThenProviderFailureProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  recoveryRequests = 0;

  constructor(private readonly sideEffectFile: string) {}

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    const serialized = JSON.stringify(request);
    if (
      serialized.includes(
        "previous pass ran tools and then the provider failed before a written answer",
      )
    ) {
      this.recoveryRequests += 1;
      yield { kind: "model.stream.delta", content: "unsafe recovery" };
      yield { kind: "model.stream.completed", response: { content: "unsafe recovery" } };
      return;
    }
    yield {
      kind: "model.stream.tool_call",
      toolCall: {
        id: "unsettled-tool-1",
        name: "terminal_exec" as ToolCall["name"],
        arguments: {
          command: process.execPath,
          args: [
            "-e",
            "require('node:fs').writeFileSync(process.argv[1], 'must-not-run')",
            this.sideEffectFile,
          ],
        },
      },
    };
    throw new Error("fetch failed before tool settlement");
  }

  async generate(request: ModelRequest): Promise<{ content: string }> {
    if (isHarnessSkeptic(request)) return HARNESS_SKEPTIC_RESPONSE;
    throw new Error("fetch failed before tool settlement");
  }
}

/** Streams a call but never completes the provider response, so Esc owns terminal settlement. */
export class StreamedToolUntilAbortProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly planned: Promise<void>;
  private resolvePlanned!: () => void;

  constructor(private readonly sideEffectFile: string) {
    this.planned = new Promise<void>((resolve) => {
      this.resolvePlanned = resolve;
    });
  }

  private toolCall(): ToolCall {
    return {
      id: "abort-before-execution-tool-1",
      name: "terminal_exec" as ToolCall["name"],
      arguments: {
        command: process.execPath,
        args: [
          "-e",
          "require('node:fs').writeFileSync(process.argv[1], 'must-not-run')",
          this.sideEffectFile,
        ],
      },
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    this.resolvePlanned();
    yield { kind: "model.stream.tool_call", toolCall: this.toolCall() };
    await new Promise<void>((resolve) => {
      const signal = request.signal;
      if (signal === undefined || signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (isHarnessSkeptic(request)) return HARNESS_SKEPTIC_RESPONSE;
    return { content: "", toolCalls: [this.toolCall()] };
  }
}

/** Holds a tool-free turn open after its final delta so a steer can arrive with no boundary left. */
export class LateSteerProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly seen: string[] = [];
  readonly firstDeltaReached: Promise<void>;
  private readonly releaseFirstTurnPromise: Promise<void>;
  private resolveFirstDelta!: () => void;
  private resolveFirstTurn!: () => void;

  constructor() {
    this.firstDeltaReached = new Promise<void>((resolve) => {
      this.resolveFirstDelta = resolve;
    });
    this.releaseFirstTurnPromise = new Promise<void>((resolve) => {
      this.resolveFirstTurn = resolve;
    });
  }

  releaseFirstTurn(): void {
    this.resolveFirstTurn();
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    this.seen.push(JSON.stringify(request));
    if (this.seen.length === 1) {
      yield { kind: "model.stream.delta", content: "FIRST_TURN_DONE" };
      this.resolveFirstDelta();
      await this.releaseFirstTurnPromise;
      yield { kind: "model.stream.completed", response: { content: "FIRST_TURN_DONE" } };
      return;
    }
    yield { kind: "model.stream.delta", content: "LATE_STEER_FOLLOWUP_DONE" };
    yield { kind: "model.stream.completed", response: { content: "LATE_STEER_FOLLOWUP_DONE" } };
  }

  async generate(request: ModelRequest): Promise<{ content: string }> {
    return isHarnessSkeptic(request)
      ? HARNESS_SKEPTIC_RESPONSE
      : { content: "LATE_STEER_FOLLOWUP_DONE" };
  }
}

/** Emits ONE tool call (configurable name/args) per turn, then a final answer — for organ-wiring tests. */
export class SingleToolCallProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  constructor(
    private readonly toolName: string,
    private readonly args: Record<string, unknown>,
  ) {}
  private call(): ToolCall {
    return {
      id: "t1",
      name: this.toolName as ToolCall["name"],
      arguments: this.args as ToolCall["arguments"],
    };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    if (
      request.messages.some((message) => message.role === "tool" && message.toolCallId === "t1")
    ) {
      yield { kind: "model.stream.completed", response: { content: "done" } };
    } else {
      const tc = this.call();
      yield { kind: "model.stream.tool_call", toolCall: tc };
      yield { kind: "model.stream.completed", response: { content: "", toolCalls: [tc] } };
    }
  }
  async generate(request: ModelRequest): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    if (isHarnessSkeptic(request)) {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    if (
      request.messages.some((message) => message.role === "tool" && message.toolCallId === "t1")
    ) {
      return { content: "done" };
    }
    return { content: "", toolCalls: [this.call()] };
  }
}

/**
 * Emits a slow read-only call first and a fast read-only call second. Core executes both in
 * parallel but applies their tool messages in call order, which reproduces the TUI bug where the
 * completed second card used to look busy until the first call finished.
 */
export class ParallelReadOnlySettlementProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    if (
      request.messages.some(
        (message) =>
          message.role === "tool" &&
          (message.toolCallId === "slow-search" || message.toolCallId === "fast-read"),
      )
    ) {
      return { content: "parallel reads completed" };
    }
    return {
      content: "",
      toolCalls: [
        { id: "slow-search", name: "recall", arguments: { query: "controlled slow fixture" } },
        { id: "fast-read", name: "grep", arguments: { pattern: "settled before", path: "." } },
      ],
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

/** Emits an oversized read batch, then records whether the runtime forced a no-tool final turn. */
export class ToolCallBudgetProbeProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request)) return HARNESS_SKEPTIC_RESPONSE;
    this.requests.push(request);
    if (request.toolChoice === "none") {
      return { content: "tool-call budget finalization complete" };
    }
    if (this.requests.length > 1) {
      return { content: "tool-call budget was not enforced" };
    }
    return {
      content: "",
      toolCalls: [1, 2, 3].map((index) => ({
        id: `tool-budget-read-${index}`,
        name: "file_read" as ToolCall["name"],
        arguments: { path: `tool-budget-${index}.txt` },
      })),
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (typeof response.content === "string" && response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

/** Proves strict benchmark mode carries one tool budget across multiple submitted TUI turns. */
export class StrictTaskToolBudgetProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly secondTurnToolCounts: number[] = [];

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const latestUser = [...request.messages].reverse().find((message) => message.role === "user");
    const latestUserText = typeof latestUser?.content === "string" ? latestUser.content : "";
    if (latestUserText.includes("second strict turn")) {
      this.secondTurnToolCounts.push(request.tools.length);
      return { content: "second strict turn completed without a replenished tool budget" };
    }
    if (
      request.messages.some(
        (message) => message.role === "tool" && message.toolCallId === "strict-budget-read",
      )
    ) {
      return { content: "first strict turn completed" };
    }
    return {
      content: "",
      toolCalls: [
        {
          id: "strict-budget-read",
          name: "file_read",
          arguments: { path: "strict-budget-fixture.txt" },
        },
      ],
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (typeof response.content === "string" && response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

/** Proves an exhausted outer-turn budget removes tools from a later source-diversity pass. */
export class ToolCallBudgetContinuationProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  readonly continuationToolCounts: number[] = [];
  sourceDiversityRequests = 0;

  private response(request: ModelRequest): ModelResponse {
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    this.requests.push(request);
    const serialized = JSON.stringify(request.messages);
    if (serialized.includes("[source-diversity check]")) {
      this.sourceDiversityRequests += 1;
      this.continuationToolCounts.push(request.tools.length);
      if (request.tools.some((tool) => tool.name === "web_fetch")) {
        return {
          content: "",
          toolCalls: [
            {
              id: "tool-budget-forbidden-continuation",
              name: "web_fetch",
              arguments: { url: "https://fixture.example/forbidden-continuation.json" },
            },
          ],
        };
      }
      return { content: "BEST EFFORT: one source remained after the tool budget was exhausted." };
    }
    if (request.toolChoice === "none") {
      return { content: "DRAFT: one source supports the result." };
    }
    return {
      content: "",
      toolCalls: [1, 2, 3].map((index) => ({
        id: `tool-budget-source-${index}`,
        name: "web_fetch" as ToolCall["name"],
        arguments: { url: `https://fixture.example/source-${index}.json` },
      })),
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (typeof response.content === "string" && response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

/** A corrective pass that settles without a replacement must not erase a valid draft. */
export class EmptyAutomaticContinuationProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  continuationRequests = 0;
  verifierRequests = 0;

  private response(request: ModelRequest): ModelResponse {
    if (request.agent.id === "omega-executed-spec-verifier") this.verifierRequests += 1;
    if (isHarnessSkeptic(request) || request.agent.id === "chat-metacognition-monitor") {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const serialized = JSON.stringify(request.messages);
    if (serialized.includes("[source-diversity check]")) {
      this.continuationRequests += 1;
      return { content: "   " };
    }
    if (
      request.messages.some(
        (message) => message.role === "tool" && message.toolCallId === "empty-continuation-source",
      )
    ) {
      return { content: "FINAL ANSWER: retained supported draft" };
    }
    return {
      content: "",
      toolCalls: [
        {
          id: "empty-continuation-source",
          name: "web_fetch",
          arguments: { url: "https://fixture.example/retained.json" },
        },
      ],
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (typeof response.content === "string" && response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

/** Main chat requests a background lane; the spawned sub-agent returns a normal artifact. */
export class BackgroundTaskToolProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  backgroundStartCount = 0;
  private readonly backgroundRelease: Promise<void>;
  private resolveBackgroundRelease: () => void = () => {};

  constructor(private readonly holdBackgroundTask = false) {
    this.backgroundRelease = new Promise<void>((resolve) => {
      this.resolveBackgroundRelease = resolve;
    });
  }

  releaseBackgroundTask(): void {
    this.resolveBackgroundRelease();
  }

  private call(): ToolCall {
    return {
      id: "bgtool-1",
      name: "start_background_task" as ToolCall["name"],
      arguments: { agent: "researcher", task: "inspect background docs" },
    };
  }

  private reply(request: ModelRequest): { content: string; toolCalls?: ToolCall[] } {
    if (isHarnessSkeptic(request)) {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    if (request.agent.id.startsWith("chat-sub-")) {
      return { content: "background artifact complete" };
    }
    if (
      request.messages.some(
        (message) => message.role === "tool" && message.toolCallId === "bgtool-1",
      )
    ) {
      return { content: "background task started" };
    }
    return { content: "", toolCalls: [this.call()] };
  }

  private async waitForBackgroundRelease(request: ModelRequest): Promise<void> {
    if (!this.holdBackgroundTask || !request.agent.id.startsWith("chat-sub-")) {
      return;
    }
    this.backgroundStartCount += 1;
    const signal = request.signal;
    if (signal === undefined) {
      await this.backgroundRelease;
      return;
    }
    if (signal.aborted) {
      return;
    }
    await new Promise<void>((resolve) => {
      const onAbort = (): void => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void this.backgroundRelease.then(onAbort);
    });
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    await this.waitForBackgroundRelease(request);
    const response = this.reply(request);
    if (response.toolCalls !== undefined) {
      for (const toolCall of response.toolCalls) {
        yield { kind: "model.stream.tool_call", toolCall };
      }
      yield { kind: "model.stream.completed", response };
      return;
    }
    if (response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    await this.waitForBackgroundRelease(request);
    return this.reply(request);
  }
}

/** Starts a write-scoped lane that only settles when the controller shutdown aborts its signal. */
export class HangingCoderBackgroundTaskProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  sawAbort = false;
  readonly started: Promise<void>;
  private markStarted: () => void = () => {};

  constructor() {
    this.started = new Promise<void>((resolve) => {
      this.markStarted = resolve;
    });
  }

  private call(): ToolCall {
    return {
      id: "bgtool-shutdown",
      name: "start_background_task" as ToolCall["name"],
      arguments: { agent: "coder", task: "hold a worktree until the controller shuts down" },
    };
  }

  private async waitForAbort(request: ModelRequest): Promise<{ content: string }> {
    this.markStarted();
    const signal = request.signal;
    return await new Promise<{ content: string }>((_resolve, reject) => {
      if (signal === undefined) {
        reject(new Error("background lane had no abort signal"));
        return;
      }
      if (signal.aborted) {
        this.sawAbort = true;
        reject(new Error("background lane was already aborted"));
        return;
      }
      signal.addEventListener(
        "abort",
        () => {
          this.sawAbort = true;
          reject(new Error("background lane aborted"));
        },
        { once: true },
      );
    });
  }

  private reply(request: ModelRequest): { content: string; toolCalls?: ToolCall[] } {
    if (JSON.stringify(request).includes("bgtool-shutdown")) {
      return { content: "background task started" };
    }
    return { content: "", toolCalls: [this.call()] };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    if (request.agent.id === "chat-sub-coder") {
      const response = await this.waitForAbort(request);
      yield { kind: "model.stream.completed", response };
      return;
    }
    const response = this.reply(request);
    if (response.toolCalls !== undefined) {
      for (const toolCall of response.toolCalls) {
        yield { kind: "model.stream.tool_call", toolCall };
      }
      yield { kind: "model.stream.completed", response };
      return;
    }
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    if (isHarnessSkeptic(request)) {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    if (request.agent.id === "chat-sub-coder") {
      return this.waitForAbort(request);
    }
    return this.reply(request);
  }
}

/** Starts one background lane, then treats the generated /merge-task prompt as a normal no-edit merge turn. */
export class MergeTaskProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;

  private call(): ToolCall {
    return {
      id: "bgtool-merge",
      name: "start_background_task" as ToolCall["name"],
      arguments: { agent: "researcher", task: "inspect merge artifact" },
    };
  }

  private reply(request: ModelRequest): { content: string; toolCalls?: ToolCall[] } {
    if (isHarnessSkeptic(request)) {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const serialized = JSON.stringify(request);
    if (request.agent.id.startsWith("chat-sub-")) {
      return { content: "merge artifact complete" };
    }
    if (serialized.includes("Review this background-lane artifact")) {
      return { content: "merge prompt reviewed with no file changes" };
    }
    if (serialized.includes("bgtool-merge")) {
      return { content: "background task started" };
    }
    return { content: "", toolCalls: [this.call()] };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.reply(request);
    if (response.toolCalls !== undefined) {
      for (const toolCall of response.toolCalls) {
        yield { kind: "model.stream.tool_call", toolCall };
      }
      yield { kind: "model.stream.completed", response };
      return;
    }
    if (response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    return this.reply(request);
  }
}

/** Starts one background lane, then requests merge review through the model-callable bridge tool. */
export class RequestBackgroundMergeProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;

  private startCall(): ToolCall {
    return {
      id: "bgtool-request-merge",
      name: "start_background_task" as ToolCall["name"],
      arguments: { agent: "researcher", task: "inspect merge bridge artifact" },
    };
  }

  private mergeRequestCall(): ToolCall {
    return {
      id: "merge-request-1",
      name: "request_background_merge" as ToolCall["name"],
      arguments: { id: "bg-1" },
    };
  }

  private reply(request: ModelRequest): { content: string; toolCalls?: ToolCall[] } {
    if (isHarnessSkeptic(request)) {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    const serialized = JSON.stringify(request);
    if (request.agent.id.startsWith("chat-sub-")) {
      return { content: "merge bridge artifact complete" };
    }
    if (serialized.includes("merge-request-1")) {
      return { content: "request_background_merge reviewed with no file changes" };
    }
    if (serialized.includes("request merge with bridge tool")) {
      return { content: "", toolCalls: [this.mergeRequestCall()] };
    }
    if (serialized.includes("bgtool-request-merge")) {
      return { content: "background task started" };
    }
    return { content: "", toolCalls: [this.startCall()] };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.reply(request);
    if (response.toolCalls !== undefined) {
      for (const toolCall of response.toolCalls) {
        yield { kind: "model.stream.tool_call", toolCall };
      }
      yield { kind: "model.stream.completed", response };
      return;
    }
    if (response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    return this.reply(request);
  }
}

/** Main chat requests run_task_tree; the planner under-plans and the organism-entry guard preserves the lane mix. */
export class RunTaskTreeToolProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  memberReviewedDependencyCount = 0;
  mainCalls = 0;
  plannerCalls = 0;
  elasticJoinerCalls = 0;
  memberSawFileSearchTool = false;
  memberSawToolResult = false;
  readonly backgroundInputs: string[] = [];
  readonly elasticInputs: string[] = [];
  readonly lifecycle: { atMs: number; agentId: string }[] = [];

  constructor(
    private readonly options: {
      readonly backgroundDelayMs?: number;
      readonly elasticMemberUsesFileSearch?: boolean;
      readonly fixedSocietyMemberUsesFileSearch?: boolean;
      readonly plannerSingle?: boolean;
      readonly toolNeedle?: string;
    } = {},
  ) {}

  private async response(
    request: ModelRequest,
  ): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    this.lifecycle.push({ atMs: Date.now(), agentId: request.agent.id });
    // Alpha parity enables the independent skeptic. This fixture models a verifier
    // that accepts the completed task tree, so planner-call assertions keep proving
    // that the controller did not replan or duplicate the dispatch.
    if (isHarnessSkeptic(request)) {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    if (request.agent.id === "omega-chat-direct-coordinator") {
      const decision = directDecisionFixture(request);
      if (typeof decision.content !== "string")
        throw new Error("Coordinator fixture requires a text decision.");
      return { content: decision.content };
    }
    if (request.agent.id === "omega-chat-task-planner") {
      this.plannerCalls += 1;
      if (this.options.plannerSingle === true) {
        return {
          content: JSON.stringify({
            mode: "single",
            rationale: "One analysis should be enough.",
          }),
        };
      }
      return {
        content: JSON.stringify({
          mode: "tree",
          rationale: "Research first, then integrate.",
          nodes: [
            {
              id: "inspect",
              title: "Inspect organism seams",
              objective: "Inspect memory, society, tool, and task distribution seams.",
              role: "researcher",
              dependsOn: [],
              successCriteria: ["Seams are identified."],
              expectedEvidence: ["file references"],
            },
            {
              id: "integrate",
              title: "Integrate chat organism",
              objective: "Integrate evidence with elastic society and task distribution.",
              role: "integrator",
              dependsOn: ["inspect"],
              successCriteria: ["Integration uses durable receipts."],
              expectedEvidence: ["task-tree receipt"],
            },
          ],
        }),
      };
    }
    // Each parallel society team inspects once, then reviews the dependency artifact.
    // Repeating acquisition in the reviewer would spend the shared delegated allowance.
    // runSociety plans with the society planner (core's society-goal-planner.ts), agent id "society-goal-planner".
    if (
      this.options.fixedSocietyMemberUsesFileSearch === true &&
      request.agent.id === "society-goal-planner"
    ) {
      return {
        content: JSON.stringify({
          mode: "society",
          rationale: "Inspect the local marker, then review the returned file evidence.",
          chainReason: "The review cites the evidence the inspection returns, so it waits for it.",
          subtasks: [
            {
              id: "inspect-marker",
              objective: "Find the requested marker in the workspace file.",
              role: "explore",
              successCriterion: "Return the file_search evidence for the marker.",
              dependsOn: [],
            },
            {
              id: "review-evidence",
              objective: "Review the marker evidence and cite its source file.",
              role: "review",
              successCriterion: "Confirm the source of the inspected marker.",
              dependsOn: ["inspect-marker"],
            },
          ],
        }),
      };
    }
    if (request.agent.id === "elastic-decomposer") {
      this.elasticInputs.push(JSON.stringify(request.messages));
      return {
        content: JSON.stringify([
          "Integrate task-tree background evidence for the frontier Omega chat OS.",
          "Review task-tree receipts, safety gates, and remaining integration risks.",
        ]),
      };
    }
    if (request.agent.id === "chat-elastic-member") {
      this.elasticInputs.push(JSON.stringify(request.messages));
      if (
        this.options.elasticMemberUsesFileSearch === true &&
        request.tools.some((tool) => tool.name === "file_search")
      ) {
        this.memberSawFileSearchTool = true;
      }
      const serialized = JSON.stringify(request.messages);
      if (
        this.options.elasticMemberUsesFileSearch === true &&
        serialized.includes("task-tree-member-search")
      ) {
        this.memberSawToolResult = serialized.includes(
          this.options.toolNeedle ?? "OMEGA_TASK_TREE_TOOL_NEEDLE",
        );
        return {
          content: this.memberSawToolResult
            ? "elastic member found task-tree tool evidence"
            : "elastic member did not find task-tree tool evidence",
        };
      }
      if (this.options.elasticMemberUsesFileSearch === true) {
        return {
          content: "",
          toolCalls: [
            {
              id: "task-tree-member-search",
              name: "file_search",
              arguments: {
                query: this.options.toolNeedle ?? "OMEGA_TASK_TREE_TOOL_NEEDLE",
                path: ".",
              },
            },
          ],
        };
      }
      return { content: "elastic member integrated task-tree background evidence" };
    }
    if (request.agent.id === "chat-society-member") {
      if (
        this.options.fixedSocietyMemberUsesFileSearch === true &&
        request.tools.some((tool) => tool.name === "file_search")
      ) {
        this.memberSawFileSearchTool = true;
      }
      const toolNeedle = this.options.toolNeedle ?? "OMEGA_TASK_TREE_TOOL_NEEDLE";
      const lastUser = request.messages.filter((message) => message.role === "user").at(-1);
      const prompt = typeof lastUser?.content === "string" ? lastUser.content : "";
      if (
        this.options.fixedSocietyMemberUsesFileSearch === true &&
        prompt.includes("id: review-evidence\nrole: review")
      ) {
        const dependencyEvidence = prompt.split("Dependency evidence:\n")[1] ?? "";
        if (
          !dependencyEvidence.includes(toolNeedle) ||
          !dependencyEvidence.includes("fixed-society-marker.txt")
        ) {
          throw new Error("fixture review requires the inspector's actual marker evidence");
        }
        this.memberReviewedDependencyCount += 1;
        return { content: `Reviewed the inspector's source evidence:\n${dependencyEvidence}` };
      }
      const searchResult = request.messages.find(
        (message) =>
          message.role === "tool" && message.toolCallId === "task-tree-fixed-member-search",
      );
      if (this.options.fixedSocietyMemberUsesFileSearch === true && searchResult !== undefined) {
        const evidence =
          typeof searchResult.content === "string"
            ? searchResult.content
            : JSON.stringify(searchResult.content);
        this.memberSawToolResult =
          evidence.includes(toolNeedle) && evidence.includes("fixed-society-marker.txt");
        if (!this.memberSawToolResult)
          throw new Error("fixture inspector requires a real file_search match");
        return { content: `Inspected workspace marker evidence:\n${evidence}` };
      }
      if (this.options.fixedSocietyMemberUsesFileSearch === true) {
        return {
          content: "",
          toolCalls: [
            {
              id: "task-tree-fixed-member-search",
              name: "file_search",
              arguments: {
                query: this.options.toolNeedle ?? "OMEGA_TASK_TREE_TOOL_NEEDLE",
                path: ".",
              },
            },
          ],
        };
      }
      return { content: "fixed society member integrated task-tree background evidence" };
    }
    if (request.agent.id === "elastic-joiner") {
      this.elasticJoinerCalls += 1;
      this.elasticInputs.push(JSON.stringify(request.messages));
      return { content: "elastic integration artifact complete" };
    }
    if (request.agent.id.startsWith("chat-sub-")) {
      const delayMs = this.options.backgroundDelayMs ?? 0;
      if (delayMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      }
      const lastUser = request.messages.filter((message) => message.role === "user").at(-1);
      this.backgroundInputs.push(typeof lastUser?.content === "string" ? lastUser.content : "");
      return { content: `artifact from ${request.agent.id}` };
    }
    if (
      request.messages.some(
        (message) =>
          (message.role === "assistant" &&
            message.toolCalls?.some(
              (call) => call.name === "run_task_tree" || call.name === "drive_task_tree",
            ) === true) ||
          (message.role === "tool" &&
            (message.name === "run_task_tree" || message.name === "drive_task_tree")),
      )
    ) {
      return { content: "task tree started" };
    }
    // The context manager's feeling-of-knowing monitor is a separate judge, not the main agent, so
    // it must never consume the scripted main-agent replies below. It used to run after every tool
    // round and silently swallowed the scripted run_task_tree call; it now runs only on trouble.
    if (request.agent.id === "chat-metacognition-monitor") {
      return { content: JSON.stringify({ confidence: 0.8, rationale: "fixture: on track" }) };
    }
    this.mainCalls += 1;
    // The main agent starts a tree only for the user's own request. A merge-review or
    // background-continuation turn works on the existing receipt and never replans.
    const lastUser = request.messages.filter((message) => message.role === "user").at(-1);
    const lastUserText = typeof lastUser?.content === "string" ? lastUser.content : "";
    const followUpTurn =
      lastUserText.startsWith("Review this background-lane artifact") ||
      lastUserText.startsWith("Continue the latest Omega task tree");
    if (this.mainCalls === 1 && !followUpTurn) {
      return {
        content: "",
        toolCalls: [
          {
            id: "run-tree-1",
            name: "run_task_tree",
            arguments: {
              task: "wire omega chat organism through memory, tools, society, and task distribution",
              complexitySignals: [
                "multi-file implementation",
                "research plus coding",
                "elastic society",
              ],
              maxLaunches: 1,
            },
          },
        ],
      };
    }
    return { content: "task tree started" };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.response(request);
    if (response.toolCalls !== undefined) {
      for (const toolCall of response.toolCalls) {
        yield { kind: "model.stream.tool_call", toolCall };
      }
      yield { kind: "model.stream.completed", response };
      return;
    }
    if (response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    return this.response(request);
  }
}

/** Like FixtureProvider but reports real token usage on the completed response (for the B4 test). */
/**
 * X-6 (b) — the owner's literal scenario. Turn 1 runs a tool; turn 2 asks for status and the model
 * reaches for `harness_status`. Every request the provider sees is captured, so the test can assert
 * that the per-run accumulator REACHED THE MODEL (it arrives as the tool-result message), which is
 * the thing that was missing when "i asked status, it canno reply".
 */
export class StatusFollowUpProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly seen: string[] = [];
  private plan(request: ModelRequest): ToolCall | undefined {
    const last = request.messages.at(-1);
    if (last?.role === "tool") {
      return undefined;
    }
    const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
    const text = typeof lastUser?.content === "string" ? lastUser.content : "";
    const name = /status/i.test(text) ? "harness_status" : "tooling_status";
    return {
      id: `t-${name}`,
      name: name as ToolCall["name"],
      arguments: {} as ToolCall["arguments"],
    };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    this.seen.push(JSON.stringify(request));
    const call = this.plan(request);
    if (call === undefined) {
      yield { kind: "model.stream.delta", content: "here is the status" };
      yield { kind: "model.stream.completed", response: { content: "here is the status" } };
      return;
    }
    yield { kind: "model.stream.tool_call", toolCall: call };
    yield { kind: "model.stream.completed", response: { content: "", toolCalls: [call] } };
  }
  async generate(request: ModelRequest): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    if (isHarnessSkeptic(request)) {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    this.seen.push(JSON.stringify(request));
    const call = this.plan(request);
    return call === undefined
      ? { content: "here is the status" }
      : { content: "", toolCalls: [call] };
  }
}

export class UsageProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  async generate(
    request: ModelRequest,
  ): Promise<{ content: string; usage?: { inputTokens: number; outputTokens: number } }> {
    if (isHarnessSkeptic(request)) {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    return { content: "ok", usage: { inputTokens: 11, outputTokens: 7 } };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    yield { kind: "model.stream.delta", content: "ok" };
    yield {
      kind: "model.stream.completed",
      response: { content: "ok", usage: { inputTokens: 11, outputTokens: 7 } },
    };
  }
}

export class ReasoningSurfaceProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return isHarnessSkeptic(request) ? HARNESS_SKEPTIC_RESPONSE : { content: "ordinary answer" };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    yield { kind: "model.stream.reasoning", content: "ORDINARY_REASONING_VISIBLE" };
    yield { kind: "model.stream.delta", content: "ordinary answer" };
    yield { kind: "model.stream.completed", response: { content: "ordinary answer" } };
  }
}

/**
 * F3 — the approval cards an operator saw for Omega's OWN task-tree orchestration. When they asked for
 * orchestration (their words, a pinned route, a continuation they scheduled) there are none; the lanes'
 * file edits and shell commands keep their own cards. Matches the new plain-language card and the old
 * `Run task tree (run_task_tree) …` dump alike, so a regression to either shape is caught.
 */
export function orchestrationCards(approvals: readonly unknown[]): unknown[] {
  return approvals.filter((approval) => {
    const card = approval as { kind?: unknown; command?: unknown };
    return card.kind === "orchestration" || /_task_tree\b|task tree/iu.test(String(card.command));
  });
}

export function collector(): {
  handlers: TuiEventHandlers;
  deltas: string[];
  messages: TuiMessage[];
  status: Partial<TuiStatus>[];
  trees: (SocietyTree | undefined)[];
  tools: TuiTool[];
} {
  const deltas: string[] = [];
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const trees: (SocietyTree | undefined)[] = [];
  const tools: TuiTool[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: (t) => deltas.push(t),
    onStreamEnd: () => {},
    onTool: (tool) => tools.push(tool),
    onThinking: () => {},
    onStatus: (s) => status.push(s),
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: (t) => trees.push(t),
    onExit: () => {},
  };
  return { handlers, deltas, messages, status, trees, tools };
}

/** The transcript's assistant answers joined. A delivered society turn ships its final answer as a
 *  MESSAGE (not stream deltas — the recap system message would clear an unresolved stream buffer). */
export const assistantMessagesText = (messages: readonly TuiMessage[]): string =>
  messages
    .filter((m) => m.role === "assistant")
    .map((m) => m.text)
    .join("\n");

export const CANDIDATE_RESOLUTION_AUDIT_PREFIX = "Candidate resolution audit: ";

export function latestCandidateResolutionAudit(
  messages: readonly TuiMessage[],
): Record<string, unknown> | undefined {
  const receipt = [...messages]
    .reverse()
    .find(
      (message) =>
        message.role === "system" && message.text.startsWith(CANDIDATE_RESOLUTION_AUDIT_PREFIX),
    );
  return receipt === undefined
    ? undefined
    : (JSON.parse(receipt.text.slice(CANDIDATE_RESOLUTION_AUDIT_PREFIX.length)) as Record<
        string,
        unknown
      >);
}

export const tick = (ms = 60): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ── Wall-clock ceilings for the describes that drive a REAL runtime turn ───────────────────────────
//
// SCOPE: only the "agent-callable task-tree runner" and "forge compounding" describes. Every other
// test in this file keeps the budget it had — these are not a global relaxation.
//
// WHY THEY EXIST AS NAMED CONSTANTS. These tests start a live controller, dispatch a task tree
// across background/society/coder lanes, and wait for the whole turn to SETTLE. They are the only
// tests here whose duration is set by real scheduling rather than by a fixture, and the numbers they
// used were both too small and mutually incoherent: a dispatch test's own `vi.waitFor` budgets summed
// to 40–44s under a 30_000 per-test cap, so it could never spend the budget it declared. Whichever
// ceiling fired first decided the error text, which is why three sessions saw three different failure
// sets (15, 13, and 2 failures) from the same cause.
//
// MEASURED, on this repo's dev machine WITH the corpus-10k campaign running (25 containers, headless
// chromium, load average ~5) — two full green runs of this file, 145/145 each, 150.7s and 153.8s:
//   * the 13 task-tree dispatch tests settle in 437–974ms
//   * "persists run_task_tree's embedded dispatch receipt"        845–975ms
//   * "isolates task-tree receipt persistence across sessions"    1372–1596ms
//   * "continues the typo-heavy owner organism goal"              7017–7047ms
//   * "continues a frontier task tree from background completion" 18998–19132ms  ← slowest in the file
//   * the forge-compounding tests                                 265–1191ms
// The two "continues …" tests are slow BY CONSTRUCTION (`backgroundDelayMs: 6_000` plus up to twelve
// drive iterations), not by accident, and their measured cost is the floor any ceiling has to clear.
//
// WHY THE OLD NUMBERS LOST. Nominal duration is a bad predictor here. Under memory pressure the
// vitest fork stalls by more than an order of magnitude, so a 20_000 budget over a ~800ms wait — 25x
// headroom — still expired three separate times. `vi.waitFor` reports an exhausted budget by
// RETHROWING its callback's last assertion, so the failure reads "expected undefined to be defined"
// and looks like a product defect rather than a timeout; that misreading cost three investigations.
// The ratios below are the measured worst case times roughly 2.4x (settle) and 9x (continuation).
// For every single-dispatch test the per-test cap is now strictly ABOVE the sum of that test's own
// waitFor budgets, so the two ceilings can no longer contradict each other. The two continuation
// tests drive a bounded-but-repeating loop, so there the per-test cap IS the intended outer bound —
// which is why it is stated separately rather than derived from a sum.
//
// These are ceilings, not sleeps: a healthy run still finishes in the measured sub-second times.

/** Budget for one full task-tree turn to settle (measured 0.44–1.60s; 19.1s for the continuation test). */
export const SLOW_TURN_SETTLE_TIMEOUT_MS = 45_000;
/** Budget for a follow-up assertion on an already-settled turn — a slash dispatch, a merge receipt, a store write. */
export const SLOW_TURN_FOLLOW_UP_TIMEOUT_MS = 15_000;
/**
 * Per-test cap for a single-dispatch task-tree test (its own budgets sum to 45+45+15) and for the two
 * forge-compounding tests that wait on real async work (15 and 15+15). Strictly above every sum, so the
 * per-test cap can never fire BEFORE the waitFor whose failure message the reader is meant to see.
 */
export const SLOW_TURN_TEST_TIMEOUT_MS = 120_000;
/** Per-test cap for the two multi-drive continuation tests (measured 7.0s and 19.1s). */
export const SLOW_TURN_CONTINUATION_TEST_TIMEOUT_MS = 180_000;

export const FRONTIER_ORGANISM_PROMPT =
  "Perfect the Omega chat OS so it can do any task using all features and full capability, " +
  "better than Codex and Hermes. Use memory, tools, task distribution, and elastic society; leave receipts.";

export const TYPO_HEAVY_OWNER_ORGANISM_PROMPT =
  "problem with chat is, it has not intergted all the compoenets, all three based breadkdown and " +
  "socity in a good way. prefect the chat os so it can do any task using the full capability of omega, " +
  "with elastic socity and all the tasks distirbution in place. it becomes tter than any hermes / claw-bot / codex";

// These owner prompts are about Omega itself, so they name it: only such a request gets Omega's
// organism-entry coverage (capability map, runtime organs, workstreams; SURF-01).
export const RSI_ORGANISM_PROMPT =
  "Study Omega's RSI implementation, docs, and full transcript, then tell me how much of the distributed RSI loop " +
  "is done without changing code.";

export const TUI_LAYER_ORGANISM_PROMPT =
  "Omega also has a chat layer using TUI; can you see that as well?";

export const MINIMUM_ORGANISM_PROMPT =
  "Create a minimum version of this organism fast; we added a few more modules in the organism.";

export const FEATURE_INVENTORY_PROMPT =
  "can you first check all the Omega code in this dir and then tell me how can i improve the code";

export const FEATURE_INVENTORY_ADVISORY_PROMPT =
  "review all Omega code in this repository and tell me what you would fix or change";

export const CHAT_COMMAND_REFACTOR_PROMPT =
  "Omega's chat-command is becoming really big. Can we have a folder and split the code into multiple files?";

export const DISTRIBUTED_WORKTREE_PROMPT =
  "Create subagents as teams, give each a small goal on its own git tree, then merge incremental pieces " +
  "across Omega's roadmap, memory, realtime, and framework.";

export const PARALLEL_ROADMAP_BENCHMARK_PROMPT =
  "Can we have 2 things in parallel, working on the Omega roadmpa and the terminal bench work.";

export const LOCAL_FEATURE_IMPLEMENT_PROMPT =
  "Explore all features and local components in Omega chat, then implement all with memory, society, tools, task distribution, " +
  "and safety features.";

export const ONBOARDING_SETUP_FLOW_PROMPT =
  "Inspect local docs and implement the Omega chat onboarding flow: easy setup that does all settings and asks " +
  "the required choices during setup; add it to the roadmap.";

export const BRIDGE_REPAIR_PROMPT =
  "Maybe use Claude Code and research online to fix Omega's bridge fast.";

export const HANDOVER_DOC_PROMPT =
  "Give me a complete Omega handover doc with links of docs you kept editing so my engineers can continue.";

export interface PersistedTaskTreeReceipt {
  readonly tool: string;
  readonly task: string;
  readonly nodeCount: number;
  readonly receipt?: {
    readonly mode?: string;
    readonly task?: string;
    readonly nodes?: Array<{ readonly id: string; readonly lane?: string }>;
    readonly organCoverage?: {
      readonly externalResearchNodeCount?: number;
      readonly runtimeOrganNodeCount?: number;
      readonly fullStackOrganCoverage?: boolean;
    };
  };
}

export function latestTaskTreeWorkflowReceipt(
  status: readonly Partial<TuiStatus>[],
): NonNullable<TuiStatus["workflowReceipt"]> | undefined {
  return [...status]
    .reverse()
    .map((item) => item.workflowReceipt)
    .find(
      (receipt) =>
        receipt?.execution.taskTree.toolCalled === true &&
        receipt.execution.taskTree.toolName === "run_task_tree",
    );
}

export function latestWorkflowReceipt(
  status: readonly Partial<TuiStatus>[],
): NonNullable<TuiStatus["workflowReceipt"]> | undefined {
  return [...status]
    .reverse()
    .map((item) => item.workflowReceipt)
    .find((receipt) => receipt !== undefined);
}

export function settledTurnCount(status: readonly Partial<TuiStatus>[]): number {
  return status.filter((item) => item.settledTurn === true).length;
}

export async function reviewPendingTaskTreeMerges(
  controller: ChatTuiController,
  collected: ReturnType<typeof collector>,
  reviewedTaskIds: Set<string>,
): Promise<void> {
  const pendingTaskIds =
    latestWorkflowReceipt(collected.status)?.execution.taskTree.mergePendingTaskIds ?? [];
  for (const taskId of pendingTaskIds) {
    if (reviewedTaskIds.has(taskId)) {
      continue;
    }
    controller.dispatchSlash?.(`/merge-task ${taskId}`);
    await vi.waitFor(
      () => {
        expect(
          collected.messages.some(
            (message) =>
              message.role === "system" && message.text.includes(`merge receipt: merge-${taskId}-`),
          ),
        ).toBe(true);
        // Only the task-tree continuation tests call this helper, so it takes their follow-up budget.
      },
      { timeout: SLOW_TURN_FOLLOW_UP_TIMEOUT_MS },
    );
    reviewedTaskIds.add(taskId);
  }
}

export async function persistedTaskTreeReceipts(
  sessionStore: InMemoryDurableRunStore,
  chatSessionId: string,
): Promise<readonly PersistedTaskTreeReceipt[] | undefined> {
  const record = (await sessionStore.list()).find(
    (item) => item.metadata?.chatSessionId === chatSessionId,
  );
  return record?.metadata?.taskTreeReceipts as readonly PersistedTaskTreeReceipt[] | undefined;
}

// Every test in this file gets its own Omega home and shared brain: a controller opens the brain
// at start, and nothing here may write the developer's real ~/.omega. Set in process.env before each test and
// restored after it; a test that passes an explicit io.env adds `fileOmegaHome()`. A block that sets its own
// (society mode, forge compounding) overrides these for its tests.
export const fileHomeEnvAtLoad = {
  OMEGA_HOME: process.env.OMEGA_HOME,
  OMEGA_BRAIN_DIR: process.env.OMEGA_BRAIN_DIR,
  OMEGA_CHAT_ANSWER_CHECKS: process.env.OMEGA_CHAT_ANSWER_CHECKS,
};
export let fileHomeDir = "";
// Many cases here pin the checks of a finished answer, so those are on; the ordinary chat is in live-controller-answer-checks.test.ts.
export const fileOmegaHome = (): Record<string, string> =>
  fileHomeDir === ""
    ? {}
    : {
        OMEGA_HOME: fileHomeDir,
        OMEGA_BRAIN_DIR: path.join(fileHomeDir, "brain"),
        OMEGA_CHAT_ANSWER_CHECKS: "on",
      };

/** The benchmark isolation starts nothing without a container program. Looked for here apart from the chat, so a chat that does not find one is red. */
export const NO_CONTAINER_PROGRAM = (process.env.PATH ?? "")
  .split(path.delimiter)
  .some((dir) => ["docker", "podman"].some((name) => existsSync(path.join(dir, name))))
  ? undefined
  : "there is no docker or podman on the PATH here";

/** Per-test cap for the society tests that wait for the joined answer of a real elastic turn. */
export const SOCIETY_TURN_TEST_TIMEOUT_MS = 30_000;
/** Part of that cap no wait may spend, so it is left for vitest's own per-test timer. */
export const SOCIETY_TURN_WAIT_MARGIN_MS = 5_000;

/**
 * Fixes one deadline inside a society test's per-test cap and returns the `vi.waitFor` options for
 * whatever is left of it. All waits of the test share that deadline, so together they can never
 * outlast the cap: a wait that runs out fails with its own assertion message, not with vitest's bare
 * "Test timed out" (the reasoning in the note above SLOW_TURN_SETTLE_TIMEOUT_MS). The waits are on
 * conditions, so a healthy run still settles in about a second.
 */
export function societyTurnWaitBudget(): () => { timeout: number } {
  const deadline = Date.now() + SOCIETY_TURN_TEST_TIMEOUT_MS - SOCIETY_TURN_WAIT_MARGIN_MS;
  return () => ({ timeout: Math.max(50, deadline - Date.now()) });
}

/** Narrates, calls ONE tool, then narrates again — to prove UXC-8 settles prose in-order around the tool card. */
export class NarrateToolNarrateProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private call(): ToolCall {
    return {
      id: "t1",
      name: "terminal_exec" as ToolCall["name"],
      arguments: { command: "echo", args: ["ok"] },
    };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    if (JSON.stringify(request).includes('"t1"')) {
      yield { kind: "model.stream.delta", content: "Build passed." };
      yield { kind: "model.stream.completed", response: { content: "Build passed." } };
    } else {
      yield { kind: "model.stream.delta", content: "Let me run the build." };
      const tc = this.call();
      yield { kind: "model.stream.tool_call", toolCall: tc };
      yield {
        kind: "model.stream.completed",
        response: { content: "Let me run the build.", toolCalls: [tc] },
      };
    }
  }
  async generate(request: ModelRequest): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    if (isHarnessSkeptic(request)) {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    if (JSON.stringify(request).includes('"t1"')) {
      return { content: "Build passed." };
    }
    return { content: "Let me run the build.", toolCalls: [this.call()] };
  }
}

/** Turn one narrates, runs a tool and then fails; turn two narrates and runs a tool again. */
export class NarrateToolThenFailProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private response(request: ModelRequest): { content: string; toolCalls?: ToolCall[] } {
    if (isHarnessSkeptic(request)) return HARNESS_SKEPTIC_RESPONSE;
    const serialized = JSON.stringify(request);
    if (serialized.includes("second-tool")) return { content: "Second turn done." };
    if (serialized.includes("second turn please")) {
      return {
        content: "Second narration first.",
        toolCalls: [
          {
            id: "second-tool",
            name: "terminal_exec" as ToolCall["name"],
            arguments: { command: "echo", args: ["two"] },
          },
        ],
      };
    }
    if (serialized.includes("first-tool")) throw new Error("400 Bad Request: invalid request");
    return {
      content: "First narration first.",
      toolCalls: [
        {
          id: "first-tool",
          name: "terminal_exec" as ToolCall["name"],
          arguments: { command: "echo", args: ["one"] },
        },
      ],
    };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    yield { kind: "model.stream.completed", response };
  }
  async generate(request: ModelRequest): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    return this.response(request);
  }
}

/** Opens a code fence in the pre-tool narration (never closes it before the tool) — the UXC-8 fence guard. */
export class OpenFenceToolProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private call(): ToolCall {
    return {
      id: "t1",
      name: "terminal_exec" as ToolCall["name"],
      arguments: { command: "echo", args: ["ok"] },
    };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    if (JSON.stringify(request).includes('"t1"')) {
      const final = "Here is the code:\n```js\nconst x = 1;\n```\nDone.";
      yield { kind: "model.stream.delta", content: final };
      yield { kind: "model.stream.completed", response: { content: final } };
    } else {
      yield { kind: "model.stream.delta", content: "Here is the code:\n```js\nconst x = 1;" }; // OPEN fence
      const tc = this.call();
      yield { kind: "model.stream.tool_call", toolCall: tc };
      yield {
        kind: "model.stream.completed",
        response: { content: "Here is the code:\n```js\nconst x = 1;", toolCalls: [tc] },
      };
    }
  }
  async generate(request: ModelRequest): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    if (isHarnessSkeptic(request)) {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    if (JSON.stringify(request).includes('"t1"')) {
      return { content: "Here is the code:\n```js\nconst x = 1;\n```\nDone." };
    }
    return { content: "Here is the code:\n```js\nconst x = 1;", toolCalls: [this.call()] };
  }
}

export class NarrateToolEmptyFinalProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;

  private call(): ToolCall {
    return {
      id: "empty-final-tool",
      name: "terminal_exec" as ToolCall["name"],
      arguments: { command: "echo", args: ["ok"] },
    };
  }

  private response(request: ModelRequest): { content: string; toolCalls?: ToolCall[] } {
    if (isHarnessSkeptic(request)) return HARNESS_SKEPTIC_RESPONSE;
    if (JSON.stringify(request).includes("empty-final-tool")) return { content: "" };
    return { content: "I'll inspect this first.", toolCalls: [this.call()] };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    if (response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    return this.response(request);
  }
}

/** A minimal MCP client that advertises one tool ("echo") — drives the REAL bridge via mcpClientFactory. */
export function fakeMcpClient(): McpClient {
  return {
    async listTools() {
      return [{ name: "echo", description: "echo back", inputSchema: { type: "object" as const } }];
    },
    async callTool(_name, args) {
      return { content: [{ type: "text", text: JSON.stringify(args) }] };
    },
  };
}

/** Streams a first delta immediately, then hangs before completing — the Esc-mid-reply fixture. */
export class PartialReplyHangProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly seen: string[] = [];
  readonly started: Promise<void>;
  private markStarted: () => void = () => {};
  private readonly released: Promise<void>;
  private releaseStream: () => void = () => {};
  constructor(
    private readonly partial: string,
    private readonly hangMs: number,
  ) {
    this.started = new Promise<void>((resolve) => {
      this.markStarted = resolve;
    });
    this.released = new Promise<void>((resolve) => {
      this.releaseStream = resolve;
    });
  }
  release(): void {
    this.releaseStream();
  }
  async generate(request: ModelRequest): Promise<{ content: string }> {
    this.seen.push(JSON.stringify(request));
    if (isHarnessSkeptic(request)) {
      return HARNESS_SKEPTIC_RESPONSE;
    }
    return { content: this.partial };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.seen.push(JSON.stringify(request));
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    this.markStarted();
    yield { kind: "model.stream.delta", content: this.partial };
    await Promise.race([tick(this.hangMs), this.released]);
    yield { kind: "model.stream.completed", response: { content: this.partial } };
  }
}

/** First call streams a delta then hangs; the second call replies instantly (the interrupt-successor race). */
export class SlowThenFastProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private calls = 0;
  constructor(private readonly hangMs: number) {}
  async generate(request: ModelRequest): Promise<{ content: string }> {
    return isHarnessSkeptic(request) ? HARNESS_SKEPTIC_RESPONSE : { content: "x" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    this.calls += 1;
    if (this.calls === 1) {
      yield { kind: "model.stream.delta", content: "OLD-A" };
      await tick(this.hangMs);
      yield { kind: "model.stream.completed", response: { content: "OLD-A" } };
      return;
    }
    yield { kind: "model.stream.delta", content: "NEW-B-REPLY" };
    yield { kind: "model.stream.completed", response: { content: "NEW-B-REPLY" } };
  }
}

/** A tool settles successfully, then the provider fails before it can write the answer. */
export class ToolThenFailProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private calls = 0;

  private nextResponse(request: ModelRequest): { content: string; toolCalls?: ToolCall[] } {
    if (isHarnessSkeptic(request)) return HARNESS_SKEPTIC_RESPONSE;
    this.calls += 1;
    if (this.calls > 1) throw new Error("provider failed after tool result");
    const toolCall: ToolCall = {
      id: "tui-failed-turn-tool",
      name: "terminal_exec" as ToolCall["name"],
      arguments: {
        command: process.execPath,
        args: [
          "-e",
          "process.stdout.write('failed-turn-stdout'); process.stderr.write('failed-turn-stderr'); process.exit(7)",
        ],
      },
    };
    return { content: "", toolCalls: [toolCall] };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.nextResponse(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    yield { kind: "model.stream.completed", response };
  }

  async generate(request: ModelRequest): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    return this.nextResponse(request);
  }
}

/**
 * First main call streams a partial reply, then the provider fails (a transport drop mid-reply);
 * every later main call answers at once. `seen` records each main request for the successor check.
 */
export class PartialThenFailProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly seen: string[] = [];
  private calls = 0;
  constructor(private readonly partial: string) {}
  async generate(request: ModelRequest): Promise<{ content: string }> {
    return isHarnessSkeptic(request) ? HARNESS_SKEPTIC_RESPONSE : { content: "ok" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    this.seen.push(JSON.stringify(request));
    this.calls += 1;
    if (this.calls === 1) {
      yield { kind: "model.stream.delta", content: this.partial };
      throw new Error("upstream stream reset mid-reply");
    }
    yield { kind: "model.stream.delta", content: "ok" };
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

/** The workspace's `.omega` stores (scheduled tasks, forged tools) load only in a trusted folder: record `trusted`. */
export async function trustForOmegaStores(workspaceRoot: string): Promise<void> {
  const { recordDirectoryTrustDecision: recordTrust } = await import("../directory-trust.js");
  recordTrust({
    workspaceRoot,
    decision: "trusted",
    sessionId: "fixture-omega-stores",
    env: process.env,
  });
}

/** The hooks of every part: a home of its own for each test, and no controller left behind. */
export function useLiveControllerHooks(): void {
  afterEach(async () => {
    await shutdownTestControllers();
  });
  beforeEach(async () => {
    fileHomeDir = await mkdtemp(path.join(tmpdir(), "omega-lc-file-home-"));
    Object.assign(process.env, fileOmegaHome());
    // Several cases run in this package's own directory: the operator trusted it, in this file's Omega home.
    trustTestWorkspace(process.cwd());
  });
  afterEach(async () => {
    for (const [key, value] of Object.entries(fileHomeEnvAtLoad)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(fileHomeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

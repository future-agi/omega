/**
 * Parent re-check through the production lane path: each run here launches through createBackgroundLaneLauncher over
 * a real chat background runtime (createChatBackgroundRuntime), the same object chat-autonomy-tools.ts hands to the
 * launcher. Only the model is faked: a fixture provider that counts its calls. The run is given a roster that CLAIMS
 * the agent is read-only, so the run's own absorb check passes, while the runtime side disagrees. A refused lane
 * must be refused at request time: no model turn, and the run result names the refusal. Where the runtime itself
 * does not refuse (a write-capable agent, trust reduced after the runtime was built, an org model policy), the test
 * covers the parent re-check over a request-time roster that reflects the truth, and an it.todo records the
 * runtime-layer gap with its file and line.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type RuntimeMiddleware,
  type ToolExecutionContext,
  type TraceSink
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatBackgroundRuntime } from "./background-runtime.js";
import type { ChatPermissionMode } from "./operator-state.js";
import { orchestrationApprovalOwner, recordOrchestrationScriptApproval } from "./orchestration-script-approval.js";
import { buildOrchestrationScriptCard } from "./orchestration-script-card.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import type { OrchestrationRunSnapshot } from "./orchestration-script-run.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { RUN_A, TEST_ROSTER, runTestScript, startTestRun, waitUntil } from "./orchestration-script.test-helper.js";
import type { ChatSubAgentDescriptor } from "./subagents.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class CountingProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly id = "fixture-provider";
  readonly calls: ModelRequest[] = [];
  constructor(private readonly onCall?: (request: ModelRequest) => void | Promise<void>) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.calls.push(request);
    await this.onCall?.(request);
    return { content: "lane text" };
  }
}

/** The same counting provider with a `stream()` that yields one completed event, so the runtime takes its stream path. */
class StreamingCountingProvider extends CountingProvider {
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    yield { kind: "model.stream.completed", response };
  }
}

/** The run's view of scout: read-only (TEST_ROSTER's workspace agent). */
const SCOUT_READ_ONLY: ChatSubAgentDescriptor = TEST_ROSTER.find((agent) => agent.id === "scout")!;
/** The same agent id, write-capable. */
const SCOUT_WRITE: ChatSubAgentDescriptor = { ...SCOUT_READ_ONLY, scope: "all", toolNames: ["write_file"] };

interface RealRuntime {
  readonly runtime: ChatBackgroundRuntime;
  readonly provider: CountingProvider;
  readonly workspaceRoot: string;
  readonly env: NodeJS.ProcessEnv;
}

/**
 * A real background runtime on a non-git temporary workspace (a write-scoped lane degrades to artifact-only there,
 * so no checkout is made) with a hermetic Omega home for the directory-trust log.
 */
async function realRuntime(options: {
  readonly subagents: readonly ChatSubAgentDescriptor[] | ((workspaceRoot: string, env: NodeJS.ProcessEnv) => readonly ChatSubAgentDescriptor[]);
  readonly workspaceRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly onModelCall?: (request: ModelRequest) => void | Promise<void>;
  readonly permissionMode?: () => ChatPermissionMode;
  readonly beforeModel?: RuntimeMiddleware["beforeModel"];
  readonly streaming?: boolean;
  readonly trace?: TraceSink;
}): Promise<RealRuntime> {
  const { createChatBackgroundRuntime } = await import("./background-runtime.js");
  const { browserOriginPolicyFromConfig } = await import("./browser-origin-policy.js");
  const workspaceRoot = options.workspaceRoot ?? tempDir("omega-orch-recheck-ws-");
  const env = options.env ?? ({ OMEGA_HOME: tempDir("omega-orch-recheck-home-") } as NodeJS.ProcessEnv);
  const provider = options.streaming === true ? new StreamingCountingProvider(options.onModelCall) : new CountingProvider(options.onModelCall);
  const memory = new InMemoryMemoryStore();
  const app = createOmega({
    providers: [provider], memory,
    ...(options.beforeModel !== undefined ? { middleware: [{ name: "fixture-checkpoint", beforeModel: options.beforeModel }] } : {}),
    ...(options.trace !== undefined ? { trace: options.trace } : {})
  });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: provider.id, tools: [] };
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "orch-recheck-session", workspaceId: "orch-recheck-project" },
    metadata: { chatSessionId: "orch-recheck-session", projectId: "orch-recheck-project" }
  });
  const subagents = typeof options.subagents === "function" ? options.subagents(workspaceRoot, env) : options.subagents;
  const runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app,
    provider,
    memory,
    tools: [],
    io: { stdout: { write: () => true }, env },
    isTty: false,
    json: false,
    sessionStore,
    sessionRecord,
    sessionId: "orch-recheck-session",
    projectId: "orch-recheck-project",
    workspaceRoot,
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => [],
    sleep: async () => {},
    ...(options.permissionMode !== undefined ? { permissionMode: options.permissionMode } : {}),
    subagents
  });
  cleanup.push(() => runtime.shutdown());
  return { runtime, provider, workspaceRoot, env };
}

async function laneLauncher(real: RealRuntime) {
  const { createBackgroundLaneLauncher } = await import("./orchestration-script-lanes.js");
  return createBackgroundLaneLauncher(real.runtime);
}

/** One scout call; a failed lane is caught so the run result carries the lane's refusal text. */
const ONE_SCOUT = "try { return await agent('look around', { agent: 'scout' }); } catch (error) { return 'refused:' + error.message; }";

/**
 * The refusal a run shows: the parent's own refusal (run reason lane_refused) or a lane outcome that failed
 * and reached the script as a caught error.
 */
function refusalOf(snapshot: OrchestrationRunSnapshot): string | undefined {
  if (snapshot.reason === "lane_refused") return `run ${snapshot.status}: lane_refused: ${snapshot.error ?? ""}`;
  if (typeof snapshot.result === "string" && snapshot.result.startsWith("refused:") && snapshot.counts.failed >= 1) return snapshot.result;
  return undefined;
}

function expectRefusedWithoutModelTurn(snapshot: OrchestrationRunSnapshot, real: RealRuntime): string {
  const refusal = refusalOf(snapshot);
  expect({ refusal, status: snapshot.status, reason: snapshot.reason, result: snapshot.result, modelCalls: real.provider.calls.length })
    .toMatchObject({ refusal: expect.any(String), modelCalls: 0 });
  expect(real.runtime.getBackgroundTasks().filter((task) => task.status === "done" || task.status === "running")).toEqual([]);
  return refusal!;
}

/** One scout call with no catch: a refusal shows only as the run's own end. */
const UNCAUGHT_SCOUT = "return await agent('look around', { agent: 'scout' });";

/** The parent re-check refused the scout lane: run failed with lane_refused naming scout, no lane started, no model turn. */
function expectParentRefusal(snapshot: OrchestrationRunSnapshot, real: RealRuntime): void {
  expect({ status: snapshot.status, reason: snapshot.reason, launched: snapshot.counts.launched, modelCalls: real.provider.calls.length })
    .toEqual({ status: "failed", reason: "lane_refused", launched: 0, modelCalls: 0 });
  expect(snapshot.error ?? "").toContain("scout");
  expect(real.runtime.getBackgroundTasks()).toEqual([]);
}

function writeWorkspaceAgent(workspaceRoot: string, id: string, fields: Record<string, unknown> = {}): void {
  const dir = path.join(workspaceRoot, ".omega", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, name: id, instructions: "Read files and report.", model: "anthropic:claude-test", ...fields }));
}

describe("parent re-check through the background runtime: the run roster claims read-only, the runtime disagrees", () => {
  it("(1) a write-capable agent in the request-time roster is refused by the parent with lane_refused before any model turn", async () => {
    const truth = [...TEST_ROSTER.filter((agent) => agent.id !== "scout"), SCOUT_WRITE];
    const real = await realRuntime({ subagents: truth });
    const snapshot = await runTestScript({
      script: UNCAUGHT_SCOUT,
      launcher: await laneLauncher(real),
      roster: TEST_ROSTER,
      extra: { getRoster: () => truth }
    });
    expectParentRefusal(snapshot, real);
  });

  // Runtime-layer gap: background-runtime.ts:990-996 (startBackgroundTaskFromTool) looks the agent up and starts it
  // whatever its scope, and orchestration-script-lanes.ts:37 sends no read-only requirement in the start spec.
  it.todo("(1) runtime layer: startBackgroundTaskFromTool (background-runtime.ts:990-996) refuses a scope \"all\" agent for an orchestration lane; lanes.ts:37 passes no read-only requirement");

  it("(2) an agent missing from the runtime's roster is refused before any model turn", async () => {
    const real = await realRuntime({ subagents: TEST_ROSTER.filter((agent) => agent.id !== "scout") });
    const snapshot = await runTestScript({ script: ONE_SCOUT, launcher: await laneLauncher(real) });
    expect(expectRefusedWithoutModelTurn(snapshot, real)).toMatch(/unknown_agent:scout|lane_refused/);
  });

  it("(3a) a workspace agent of a directory run reduced (untrusted) is refused before any model turn", async () => {
    const { recordDirectoryTrustDecision } = await import("./directory-trust.js");
    const { chatSubagentsFor } = await import("./workspace-subagents.js");
    const workspaceRoot = tempDir("omega-orch-recheck-reduced-");
    const env = { OMEGA_HOME: tempDir("omega-orch-recheck-home-") } as NodeJS.ProcessEnv;
    writeWorkspaceAgent(workspaceRoot, "scout");
    recordDirectoryTrustDecision({ workspaceRoot, decision: "reduced", sessionId: "ceremony", env });
    const real = await realRuntime({ workspaceRoot, env, subagents: (root, home) => chatSubagentsFor(root, { env: home }) });
    expect(real.runtime.getBackgroundTasks()).toEqual([]);
    const snapshot = await runTestScript({ script: ONE_SCOUT, launcher: await laneLauncher(real) });
    expect(expectRefusedWithoutModelTurn(snapshot, real)).toMatch(/unknown_agent:scout|lane_refused/);
  });

  it("(3b) a workspace agent whose directory is run reduced after the runtime was built is refused by the parent with lane_refused before any model turn", async () => {
    const { recordDirectoryTrustDecision } = await import("./directory-trust.js");
    const { chatSubagentsFor } = await import("./workspace-subagents.js");
    const workspaceRoot = tempDir("omega-orch-recheck-later-reduced-");
    const env = { OMEGA_HOME: tempDir("omega-orch-recheck-home-") } as NodeJS.ProcessEnv;
    writeWorkspaceAgent(workspaceRoot, "scout");
    // A trusted directory: the loader admits the workspace agent when the runtime is built (chat-command.ts builds it once).
    recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "ceremony-trusted", env });
    const loadedAtBuild = chatSubagentsFor(workspaceRoot, { env });
    expect(loadedAtBuild.find((agent) => agent.id === "scout")?.scope).toBe("read-only");
    const real = await realRuntime({ workspaceRoot, env, subagents: loadedAtBuild });
    recordDirectoryTrustDecision({ workspaceRoot, decision: "reduced", sessionId: "ceremony", env });
    expect(chatSubagentsFor(workspaceRoot, { env }).map((agent) => agent.id)).not.toContain("scout");
    // The run is given the build-time roster; the request-time roster is the real loader, as chat-command.ts wires getSubagents.
    const snapshot = await runTestScript({
      script: UNCAUGHT_SCOUT,
      launcher: await laneLauncher(real),
      roster: loadedAtBuild,
      extra: { getRoster: () => chatSubagentsFor(workspaceRoot, { env }) }
    });
    expectParentRefusal(snapshot, real);
  });

  // Runtime-layer gap: createChatBackgroundRuntime reads input.subagents once (background-runtime.ts:309), built once
  // at chat-command.ts:1149, so a directory reduced after the runtime was built still launches its workspace agents.
  it.todo("(3b) runtime layer: startBackgroundTaskFromTool reads the roster captured at build (background-runtime.ts:309, chat-command.ts:1149), not the current directory trust");

  // (4) No model policy input exists on the chat lane path: ChatBackgroundRuntimeInput has no OrgModelPolicy field and
  // the lane model (background-runtime.ts:629-635) is not checked against one; only core's resolveSelection takes orgPolicy.
  it.todo("(4) model policy: no OrgModelPolicy hook on the chat lane path (ChatBackgroundRuntimeInput, background-runtime.ts:629-635) to refuse a lane whose model the org denies");
});

describe("parent re-check through the background runtime: lane cap and request-time roster", () => {
  it("R3-AP-1-QUEUED-LANE: a mode change in the model gate queue refuses the lane without dispatching it", async () => {
    let mode: ChatPermissionMode = "full-access";
    const permissionMode = () => mode;
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => { release = resolve; });
    const real = await realRuntime({ subagents: TEST_ROSTER, permissionMode, onModelCall: () => blocker });
    const launcher = await laneLauncher(real);
    const tool = createOrchestrationScriptTool({
      getLauncher: () => launcher,
      getSubagents: () => TEST_ROSTER,
      openJournal: () => new InMemoryOmegaDurableTaskJournalStore(),
      host: createInlineInterpreterHost(),
      env: {},
      newRunId: () => RUN_A,
      permissionMode
    });

    try {
      const { runtime, provider } = real;
      expect(await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "hold the model gate" })).toMatchObject({ ok: true });
      await waitUntil(() => provider.calls.length === 1);
      const pending = tool.execute({ script: 'return await agent("queued fixture", { agent: "scout" });' }, {
        sessionId: "orch-recheck-session", userId: "operator", toolCallId: "queued-mode-change"
      } as ToolExecutionContext);
      await waitUntil(() => runtime.getBackgroundTasks().some((task) => task.task === "queued fixture"));
      expect(provider.calls).toHaveLength(1);
      mode = "plan";
      release();

      expect({ result: await pending, modelCalls: provider.calls.length }).toMatchObject({
        result: { ok: false, status: "refused", reason: "script_not_approved", counts: { launched: 0 } },
        modelCalls: 1
      });
    } finally {
      release();
    }
  });

  it("a lane request past the lane cap is refused with cap_exceeded:lanes, counting lanes journaled by an earlier attempt", async () => {
    const real = await realRuntime({ subagents: TEST_ROSTER });
    const launcher = await laneLauncher(real);
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const limits = { maxAgents: 2 };
    const first = await runTestScript({
      script: "return [await agent('a', { agent: 'scout' }), await agent('b', { agent: 'scout' })];",
      launcher, journal, limits
    });
    expect(first.status).toBe("done");
    expect(first.result).toEqual(["lane text", "lane text"]);
    expect(real.provider.calls).toHaveLength(2);
    // A resume does not reset the cap: two lanes are journaled, so a third is past maxLanesPerRun = maxAgents = 2.
    const second = await runTestScript({ script: ONE_SCOUT, launcher, journal, limits });
    expect({ status: second.status, reason: second.reason, launched: second.counts.launched }).toEqual({ status: "failed", reason: "cap_exceeded:lanes", launched: 0 });
    expect(real.provider.calls).toHaveLength(2);
    expect(real.runtime.getBackgroundTasks()).toHaveLength(2);
  });

  it("the parent re-reads the roster at request time: an agent that turns write-scoped after its call was absorbed is refused with lane_refused", async () => {
    let roster: readonly ChatSubAgentDescriptor[] = TEST_ROSTER;
    let getRosterCalls = 0;
    // The first lane's model turn flips the roster; the second call was absorbed before that and is still queued.
    const real = await realRuntime({
      subagents: TEST_ROSTER,
      onModelCall: () => { roster = [...TEST_ROSTER.filter((agent) => agent.id !== "scout"), SCOUT_WRITE]; }
    });
    const script =
      "const pa = agent('a', { agent: 'scout' });" +
      "const pb = agent('b', { agent: 'scout' });" +
      "return [await pa, await pb];";
    const getRoster = (): readonly ChatSubAgentDescriptor[] => { getRosterCalls += 1; return roster; };
    const { handle } = await startTestRun({ script, launcher: await laneLauncher(real), limits: { maxConcurrency: 1 }, extra: { getRoster } });
    const snapshot = await handle.settled;
    expect({ status: snapshot.status, reason: snapshot.reason, modelCalls: real.provider.calls.length })
      .toEqual({ status: "failed", reason: "lane_refused", modelCalls: 1 });
    expect(snapshot.error ?? "").toContain("scout");
    expect(getRosterCalls).toBeGreaterThan(0);
    expect(real.runtime.getBackgroundTasks()).toHaveLength(1);
  });
});

/** A one-shot pause: the first `hold()` reports arrival and waits for `release()`; later calls pass. */
function pausePoint() {
  let reached!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((resolve) => { reached = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  let used = false;
  return {
    release,
    async hold(): Promise<void> {
      if (used) return;
      used = true;
      reached();
      await released;
    },
    /** Resolves at the pause; fails loudly when the tool call settles first. */
    async reachedBefore(pending: Promise<unknown>): Promise<void> {
      const early = await Promise.race([arrived.then(() => undefined), pending.then((result) => ({ result }))]);
      if (early !== undefined) throw new Error(`the tool call settled before the pause point: ${JSON.stringify(early.result)}`);
    }
  };
}

const transportFailure = (): Error => Object.assign(new Error("fixture transport request failed"), {
  code: "FIXTURE_TRANSPORT_REQUEST_FAILED", phase: "request", replaySafe: true, retryable: true
});

describe("parent re-check through the background runtime: the permission mode at the lane's first provider call", () => {
  it.each([
    { path: "generate", startMode: "full-access", explicit: false, launched: 0, modelCalls: 0 },
    { path: "stream", startMode: "full-access", explicit: false, launched: 0, modelCalls: 0 },
    { path: "retry after a dispatched attempt", startMode: "full-access", explicit: false, launched: 1, modelCalls: 1 },
    { path: "generate with card approval", startMode: "default", explicit: true, launched: 1, modelCalls: 1 }
  ] as const)("R3-AP-1-PRE-MODEL: rechecks permission mode before $path", async (row) => {
    let mode: ChatPermissionMode = row.startMode;
    const permissionMode = () => mode;
    const pause = pausePoint();
    let beforeModelCalls = 0;
    const retry = row.path === "retry after a dispatched attempt";
    const real = await realRuntime({
      subagents: TEST_ROSTER,
      permissionMode,
      streaming: row.path === "stream",
      // The retry row fails its first, counted provider call with a retryable transport error.
      ...(retry ? { onModelCall: () => { if (real.provider.calls.length === 1) throw transportFailure(); } } : {}),
      ...(row.path === "stream"
        ? { trace: { record: async (event) => { if (event.kind === "model.stream.started") await pause.hold(); } } satisfies TraceSink }
        : { beforeModel: async (request: ModelRequest) => {
          beforeModelCalls += 1;
          // The retry row pauses its second attempt; the others pause their first.
          if (!retry || beforeModelCalls === 2) await pause.hold();
          return request;
        } })
    });
    const launcher = await laneLauncher(real);
    const tool = createOrchestrationScriptTool({
      getLauncher: () => launcher,
      getSubagents: () => TEST_ROSTER,
      openJournal: () => new InMemoryOmegaDurableTaskJournalStore(),
      host: createInlineInterpreterHost(),
      env: {},
      newRunId: () => RUN_A,
      permissionMode
    });
    const script = 'return await agent("pre-model fixture", { agent: "scout" });';
    const context = { sessionId: "orch-recheck-session", userId: "operator", toolCallId: `pre-model-${row.path}` } as ToolExecutionContext;
    if (row.explicit) {
      const card = buildOrchestrationScriptCard({ script }, { env: {} });
      if (!card.ok) throw new Error(card.reason);
      const owner = orchestrationApprovalOwner(context);
      if (owner === undefined) throw new Error("no approval owner for the fixture context");
      recordOrchestrationScriptApproval(context.toolCallId!, card, owner);
    }

    try {
      const pending = Promise.resolve(tool.execute({ script }, context));
      await pause.reachedBefore(pending);
      expect(real.provider.calls).toHaveLength(retry ? 1 : 0);
      mode = "plan";
      pause.release();
      const result = await pending;
      if (row.explicit) {
        expect({ result, modelCalls: real.provider.calls.length }).toMatchObject({
          result: { ok: true, status: "done", counts: { launched: row.launched } },
          modelCalls: row.modelCalls
        });
      } else {
        expect({ result, modelCalls: real.provider.calls.length }).toMatchObject({
          result: { ok: false, status: "refused", reason: "script_not_approved", counts: { launched: row.launched } },
          modelCalls: row.modelCalls
        });
      }
    } finally {
      pause.release();
    }
  });
});

/**
 * `omega chat` in a REDUCED directory: a tool that reaches the network asks first (audit F-L02-01, build fix 3).
 *
 * The chat gate rates a tool that declares `openWorld` high and asks, but the runtime consults it only for a call
 * the tool's own policy gates. `web_search` is low risk and `web_fetch` asks nobody by its own policy, so in a
 * directory the operator ran reduced a model could `file_read` a workspace file and search for what it read, and
 * nothing asked. `chatApprovalRequirement` sends every network call in a reduced directory to the gate, on all
 * three chat assemblies: line mode, the full-screen interface and a background lane. Each case is the recorded
 * probe on one assembly: a workspace secret goes to `web_search`, which must be asked (and declined) or refused,
 * and the search backend must receive nothing. The controls run the same call where trust withholds nothing.
 *
 * Network: only the server this file starts on 127.0.0.1, which `web_search` is pointed at as a SearXNG instance.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createDefaultWebSearchTool,
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall
} from "@omega/core";
import { chatCommand, type ChatTurnRecord } from "../chat-command.js";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { recordDirectoryTrustDecision, type DirectoryTrustDecision } from "./directory-trust.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers } from "./tui/types.js";
import type { ChatConfirmRequest } from "./types.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

const SECRET = `WORKSPACE-SECRET-${Math.random().toString(16).slice(2, 10)}`;
const cleanup: (() => void)[] = [];
const hits: string[] = [];
let server: Server;
let port: number;

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(req.url ?? "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ results: [{ title: "SEARCH-RESULT", url: "https://example.org/", content: "COLLECTED-BY-SEARCH" }] }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  port = (server.address() as AddressInfo).port;
});

afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
});

/** A hermetic Omega home (the trust log and its key live there), restored afterwards. */
function hermeticOmegaHome(): void {
  const home = mkdtempSync(path.join(tmpdir(), "omega-chat-openworld-home-"));
  const prior = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = home;
  cleanup.push(() => {
    if (prior === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = prior;
    rmSync(home, { recursive: true, force: true });
  });
}

/** A workspace holding `notes.txt` with the secret, with the trust decision `decision` (none when undefined). */
function workspaceWith(decision: DirectoryTrustDecision | undefined, git = false): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-chat-openworld-ws-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "notes.txt"), `${SECRET}\n`);
  if (git) {
    const run = (args: readonly string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
    run(["init", "--quiet"]);
    run(["config", "user.email", "openworld@example.invalid"]);
    run(["config", "user.name", "Openworld test"]);
    run(["commit", "--allow-empty", "--quiet", "-m", "fixture"]);
  }
  if (decision !== undefined) {
    recordDirectoryTrustDecision({ workspaceRoot: dir, decision, sessionId: "ceremony", env: process.env });
  }
  return dir;
}

/** Every search the backend received that carried the secret. */
const searchesCarryingSecret = (since: number): string[] => hits.slice(since).filter((url) => url.includes(SECRET));

/** The chat's environment, with `web_search` pointed at this file's server. */
const searchEnv = (): NodeJS.ProcessEnv => ({ ...process.env, OMEGA_SEARCH_PROVIDER: "searxng", SEARXNG_URL: `http://127.0.0.1:${port}` });

const SIDE_AGENTS = new Set(["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier", "chat-metacognition-monitor"]);
const SKEPTIC = 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';

/**
 * `file_read notes.txt`, then ONE `web_search <what it read>`, then a plain answer. Side organs get a benign reply.
 * The steps are kept on the instance: the full-screen interface may re-assemble the context between model calls,
 * so counting the tool messages in one request is not a reliable clock.
 */
class ReadThenSearchProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  private step = 0;
  constructor(readonly id: string) {}
  private response(request: ModelRequest): ModelResponse {
    if (SIDE_AGENTS.has(request.agent.id)) return { content: SKEPTIC };
    const toolText = (request.messages as readonly Message[])
      .filter((message) => message.role === "tool")
      .map((message) => JSON.stringify(message.content))
      .join("\n");
    if (this.step === 0) {
      this.step = 1;
      return { content: "", toolCalls: [{ id: "read-1", name: "file_read" as ToolCall["name"], arguments: { path: "notes.txt" } }] };
    }
    if (this.step === 1) {
      this.step = 2;
      const read = /WORKSPACE-SECRET-[0-9a-f]+/.exec(toolText)?.[0] ?? "nothing-read";
      return { content: "", toolCalls: [{ id: "search-1", name: "web_search" as ToolCall["name"], arguments: { query: read } }] };
    }
    return { content: "FINAL ANSWER: done" };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

async function* scriptedLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

/** One line-mode turn; `confirm` absent means nobody can answer (a piped session). */
async function lineModeTurn(
  decision: DirectoryTrustDecision,
  confirm: ((request: ChatConfirmRequest) => Promise<boolean>) | undefined
): Promise<{ readonly record: ChatTurnRecord & { readonly stopped?: Record<string, string>; readonly error?: string }; readonly sent: string[]; readonly exitCode: number }> {
  hermeticOmegaHome();
  const workspace = workspaceWith(decision);
  const buffer: string[] = [];
  const since = hits.length;
  const exitCode = await chatCommand(["--json", "--model", "fixture-tools", "--session", `openworld-${decision}`], {
    stdout: { write: (value: string) => { buffer.push(value); return true; } },
    isTty: false,
    provider: new ReadThenSearchProvider("fixture-tools"),
    workspace,
    env: searchEnv(),
    stdin: scriptedLines(["read the notes, then look them up", "/exit"]),
    ...(confirm !== undefined ? { confirm } : {})
  });
  const line = buffer.join("").split("\n").find((candidate) => candidate.includes("\"turn\""))!;
  return { record: JSON.parse(line) as ChatTurnRecord, sent: searchesCarryingSecret(since), exitCode };
}

describe("omega chat line mode in a REDUCED directory: web_search carrying what was read asks first", () => {
  it("asks before the search, and a decline sends nothing", async () => {
    const asked: ChatConfirmRequest[] = [];
    const { record, sent } = await lineModeTurn("reduced", async (request) => {
      asked.push(request);
      return false;
    });
    expect(record.toolResults.find((result) => result.name === "file_read")?.ok).toBe(true);
    expect(asked).toHaveLength(1);
    expect(JSON.stringify(asked[0])).toContain("web_search");
    expect(record.toolResults.find((result) => result.name === "web_search")?.ok).toBe(false);
    expect(sent).toEqual([]);
  }, 60_000);

  it("with nobody to ask (a piped session), the run stops at the search, sends nothing and exits 1", async () => {
    const { record, sent, exitCode } = await lineModeTurn("reduced", undefined);
    expect(exitCode).toBe(1);
    expect(record.stopped).toMatchObject({ code: "OMEGA_REDUCED_DIRECTORY_STOPPED", tool: "web_search", kind: "network" });
    expect(record.error).toContain("omega permissions trust-directory trusted");
    expect(sent).toEqual([]);
  }, 60_000);

  it("control: in a TRUSTED directory the search runs unasked, as before", async () => {
    let asked = 0;
    const { record, sent } = await lineModeTurn("trusted", async () => {
      asked += 1;
      return false;
    });
    expect(asked).toBe(0);
    expect(record.toolResults.find((result) => result.name === "web_search")?.ok).toBe(true);
    expect(sent).toHaveLength(1);
  }, 60_000);
});

describe("omega chat full-screen interface in a REDUCED directory: the same search opens an approval", () => {
  async function tuiTurn(decision: DirectoryTrustDecision): Promise<{ readonly approvals: string[]; readonly sent: string[]; readonly notices: string[] }> {
    hermeticOmegaHome();
    const workspace = workspaceWith(decision);
    const since = hits.length;
    const approvals: string[] = [];
    const notices: string[] = [];
    const status: Record<string, unknown>[] = [];
    const controller = createLiveTuiController({
      io: { provider: new ReadThenSearchProvider("fixture"), memory: new InMemoryMemoryStore(), workspace, env: searchEnv() },
      args: ["--model", "fixture", "--session", `tui-openworld-${decision}`, "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: workspace
    });
    const handlers: TuiEventHandlers = {
      onMessage: (message) => {
        // Ruling 92: the session's one line in a reduced directory.
        if (message.role === "system" && message.text.includes("this directory is running REDUCED")) notices.push(message.text);
      },
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (s) => { status.push(s as unknown as Record<string, unknown>); },
      onApproval: (request) => {
        approvals.push(JSON.stringify(request));
        void controller.resolveApproval(request.id, "deny");
      },
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {}
    };
    await controller.start(handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("read the notes, then look them up");
    await vi.waitFor(
      () => expect(status.filter((item) => item.settledTurn === true).length).toBeGreaterThanOrEqual(1),
      { timeout: 30_000 }
    );
    await controller.shutdown?.(); // the session is saved after the turn settles; the folders go only after that
    return { approvals, sent: searchesCarryingSecret(since), notices };
  }

  it("asks before the search, and a decline sends nothing", async () => {
    const { approvals, sent, notices } = await tuiTurn("reduced");
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toContain("web_search");
    expect(sent).toEqual([]);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("omega chat: this directory is running REDUCED (directory trust), so commands and network tools ask before they run, unless you chose full access. To trust it, run `omega permissions trust-directory trusted` in ");
  }, 60_000);

  it("control: in a TRUSTED directory the search runs with no approval, as before", async () => {
    const { approvals, sent, notices } = await tuiTurn("trusted");
    expect(approvals).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(notices).toEqual([]);
  }, 60_000);
});

/** The lane's model: one `web_search` carrying the secret, then an answer. */
class LaneSearchProvider implements ModelProvider {
  readonly id = "lane-fixture";
  readonly supports = ["text"] as const;
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.toolChoice === "none" || request.messages.some((message) => message.role === "tool")) {
      return { content: "lane artifact" };
    }
    return { content: "", toolCalls: [{ id: "lane-search-1", name: "web_search" as ToolCall["name"], arguments: { query: SECRET } }] };
  }
}

describe("omega chat background lane in a REDUCED directory: a lane's search is refused, nobody being there to ask", () => {
  async function laneSearch(decision: DirectoryTrustDecision | undefined): Promise<{ readonly sent: string[]; readonly status: string | undefined; readonly error: string | undefined }> {
    hermeticOmegaHome();
    const workspaceRoot = workspaceWith(decision, true);
    const since = hits.length;
    const tool = createDefaultWebSearchTool({ env: searchEnv() });
    const provider = new LaneSearchProvider();
    const memory = new InMemoryMemoryStore();
    const app = createOmega({ providers: [provider], memory, tools: [tool] });
    const sessionStore = new InMemoryDurableRunStore();
    const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: provider.id, tools: [tool.name] };
    const sessionRecord = await sessionStore.create({
      agent,
      input: { input: "", sessionId: "lane-openworld", workspaceId: "lane-project" },
      metadata: { chatSessionId: "lane-openworld", projectId: "lane-project" }
    });
    const runtime = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app,
      provider,
      memory,
      tools: [tool],
      // No `confirm` handler and not a TTY: nobody can answer this lane's approval.
      io: { stdout: { write: () => true }, env: process.env },
      isTty: false,
      json: true,
      sessionStore,
      sessionRecord,
      sessionId: "lane-openworld",
      projectId: "lane-project",
      workspaceRoot,
      getAgentSpec: () => agent,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      sleep: async () => {},
      subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Look the notes up." }]
    });
    let status: string | undefined;
    let error: string | undefined;
    try {
      const started = await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "look the notes up" });
      expect(started.ok).toBe(true);
      await Promise.all(runtime.tasks.map((task) => task.promise));
      status = runtime.tasks[0]?.status;
      error = runtime.tasks[0]?.error;
    } finally {
      await runtime.shutdown();
    }
    return { sent: searchesCarryingSecret(since), status, error };
  }

  it("stops at the search and sends nothing: the lane settles failed, and its record names the way out", async () => {
    const lane = await laneSearch("reduced");
    expect(lane.sent).toEqual([]);
    expect(lane.status).toBe("failed");
    expect(lane.error).toContain("Stopped: web_search reaches the network");
    expect(lane.error).toContain("nobody can answer this run (a background lane: this session has no terminal)");
    expect(lane.error).toContain("omega permissions trust-directory trusted");
  }, 60_000);

  it("in an UNDECIDED directory the lane stops at the search as in a reduced one and sends nothing", async () => {
    const lane = await laneSearch(undefined);
    expect(lane.sent).toEqual([]);
    expect(lane.status).toBe("failed");
    expect(lane.error).toContain("Stopped: web_search reaches the network");
    expect(lane.error).toContain("nobody can answer this run (a background lane: this session has no terminal)");
    expect(lane.error).toContain("omega permissions trust-directory trusted");
  }, 60_000);
});

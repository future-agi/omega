import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  SANDBOX_TEMP_DIRECTORY_PREFIX,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

// Lead ruling 420 (3), N-1 (R1-CORE-SANDBOX-RECONCILE): through the REAL full-screen terminal controller, the agent's
// commands and the operator's `!` commands run on chat's ONE session sandbox (tool-runtime.ts: `sandboxFactory`
// returns `mentionSandbox`), each through its own governed wrapper (live-controller.ts: `governedSandboxWrappers`, one
// cache per role), and `/browser close` closes the browser but keeps that sandbox's temp directory
// (`dispose({ keepSessionSandbox: true })`). Outcome-only: files on disk and the transcript.
//
// The row is red against N7 (`/browser close` disposes the session sandbox) only. N6 (one wrapper cache for both roles,
// so the first wrap wins) is an equivalent mutant at the controller boundary: the wrapper's role is
// read only at live-controller.ts:3325, in release mode only (`releaseRequiresHardIsolatedAgentCommands`, :2846, the
// release gate tool-runtime also reads, since release mode refuses an injected env, :2847-2855); release mode refuses
// to build the tool runtime unless Docker hard isolation is preflighted (tool-runtime.ts:1221-1223); with it each run
// gets its own BenchmarkIsolationSandbox (tool-runtime.ts:1457, built at :1445-1447), never the session sandbox, and
// hardIsolationProven is true (:1479), so hardIsolatedAgentCommands is true (live-controller.ts:5198) and :3325 never
// refuses. Outside release mode the role changes nothing.
//
// The host's TMPDIR, where the session's private directory is made, is a scratch directory of this file's own. The
// browser package is replaced by a provider that never starts a browser, so the session owns one and `/browser close`
// exists; its `close` only counts calls. On Linux the private directory applies only when the user has a runtime
// directory (core's rootless-podman rule; chat passes no XDG_RUNTIME_DIR), so the case is skipped elsewhere.

const browser = vi.hoisted(() => ({ closes: 0 }));
vi.mock("@omega/browser-tools-provider", () => ({
  chromiumExecutableAvailable: () => true,
  createOmegaPlaywrightBrowserToolsProvider: () => ({
    close: async () => { browser.closes += 1; },
    lockAgentInput: () => {},
    unlockAgentInput: () => {},
    isAgentInputLocked: () => false
  }),
  createBrowserToolsForProvider: () => [],
  createOmegaBrowserTools: () => []
}));

const AGENT_TEXT = "written-by-the-agent-turn";
const SKEPTIC_AGENT_IDS = new Set([
  "harness-skeptic",
  "omega-executed-spec-verifier",
  "chat-model-skeptic-verifier",
  "chat-metacognition-monitor"
]);
const SKEPTIC_RESPONSE: ModelResponse = {
  content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}'
};

/** Whether the turn's tool call already has its result: everything after the last user message. */
function toolCallAnswered(messages: readonly Message[], id: string): boolean {
  let last = -1;
  messages.forEach((message, index) => { if (message.role === "user") last = index; });
  return messages.slice(last + 1).some((message) => message.role === "tool" && message.toolCallId === id);
}

/** One agent turn: a `shell` call that writes `$TMPDIR/agent.txt`, then an answer. */
class AgentWritesTempFileProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;

  private respond(request: ModelRequest): ModelResponse {
    if (SKEPTIC_AGENT_IDS.has(request.agent.id)) return SKEPTIC_RESPONSE;
    if (toolCallAnswered(request.messages, "agent-write")) return { content: "agent turn answered." };
    return {
      content: "",
      toolCalls: [{ id: "agent-write", name: "shell", arguments: { command: `printf ${AGENT_TEXT} > "$TMPDIR/agent.txt"` } }]
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

/** Core's rule (sandbox-temp-directory.ts): without XDG_RUNTIME_DIR, Linux keeps the host's temp variables unless the
 *  user has a usable /run/user/<euid>. */
function privateTempDirectoryApplies(): boolean {
  if (process.platform !== "linux") return true;
  const uid = process.geteuid?.();
  if (uid === undefined || uid === 0) return true;
  try {
    const stat = statSync(path.join("/run/user", String(uid)));
    return stat.isDirectory() && stat.uid === uid && (stat.mode & 0o700) === 0o700;
  } catch {
    return false;
  }
}

const saved: Record<string, string | undefined> = {};
const created: string[] = [];
let controller: ChatTuiController | undefined;
let host = "";

beforeEach(async () => {
  browser.closes = 0;
  host = await mkdtemp(path.join(tmpdir(), "omega-tui-session-host-"));
  const home = await mkdtemp(path.join(tmpdir(), "omega-tui-session-home-"));
  created.push(host, home);
  for (const [key, value] of Object.entries({ TMPDIR: host, OMEGA_HOME: home, OMEGA_BRAIN_DIR: path.join(home, "brain") })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
});

afterEach(async () => {
  if (controller !== undefined) {
    await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
    controller = undefined;
  }
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** The private temp directories made in the host's TMPDIR. */
const sessionDirectories = (): string[] =>
  readdirSync(host).filter((name) => name.startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).sort();

describe.skipIf(process.platform === "win32" || !privateTempDirectoryApplies())(
  "live controller: one session sandbox for agent and operator commands (lead ruling 420 (3), N-1)",
  () => {
    it("runs the agent's command and the operator's `!` command in the session's one temp directory, and keeps it through /browser close", async () => {
      const workspace = await mkdtemp(path.join(host, "workspace-"));
      execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
      const messages: TuiMessage[] = [];
      let settledTurns = 0;
      const live = createLiveTuiController({
        io: { provider: new AgentWritesTempFileProvider(), memory: new InMemoryMemoryStore(), workspace },
        args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0", "--no-society-auto"],
        workspaceRoot: workspace
      });
      controller = live;
      const handlers: TuiEventHandlers = {
        onMessage: (message) => messages.push(message),
        onStreamDelta: () => {},
        onStreamEnd: () => {},
        onTool: () => {},
        onThinking: () => {},
        onStatus: (next: Partial<TuiStatus>) => { if (next.busy === false && next.settledTurn === true) settledTurns += 1; },
        onApproval: (request) => { void live.resolveApproval(request.id, "once"); },
        onModelOptions: () => {},
        onSocietyTree: () => {},
        onExit: () => {}
      };
      await live.start(handlers);
      live.setWorkflowMode?.("direct");
      const transcript = (): string => messages.map((message) => message.text.slice(0, 120)).join(" | ");
      const operatorSaw = (text: string): number => messages.filter((message) => message.role === "system" && message.text.includes(text)).length;

      // The agent's command: a model tool call, run through the runtime's sandboxFactory (the agent-terminal wrapper).
      live.submit("write the agent file");
      await vi.waitFor(() => expect(settledTurns, transcript()).toBeGreaterThanOrEqual(1), { timeout: 20_000 });
      const directories = sessionDirectories();
      expect(directories, transcript()).toHaveLength(1);
      const directory = path.join(host, directories[0]!);
      expect(readFileSync(path.join(directory, "agent.txt"), "utf8")).toBe(AGENT_TEXT);

      // The operator's `!` command (the operator-terminal wrapper) runs on the same sandbox: the same $TMPDIR. It prints
      // the directory's own name, which the transcript shows as is (a path under HOME is shown with `~`).
      live.runShell!(`printf '%s|' "\${TMPDIR##*/}"; cat "$TMPDIR/agent.txt"`);
      await vi.waitFor(() => expect(operatorSaw(`${directories[0]!}|${AGENT_TEXT}`), transcript()).toBe(1), { timeout: 10_000 });

      // `/browser close` closes the browser and keeps the session's sandbox and its temp directory.
      live.dispatchSlash!("/browser close");
      await vi.waitFor(() => expect(browser.closes, transcript()).toBe(1), { timeout: 10_000 });
      await vi.waitFor(() => expect(operatorSaw("Closing the browser."), transcript()).toBe(1), { timeout: 10_000 });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(existsSync(path.join(directory, "agent.txt")), "the session's temp file after /browser close").toBe(true);
      expect(sessionDirectories()).toEqual(directories);
      live.runShell!(`printf '%s|' "\${TMPDIR##*/}"; cat "$TMPDIR/agent.txt"`);
      await vi.waitFor(() => expect(operatorSaw(`${directories[0]!}|${AGENT_TEXT}`), transcript()).toBe(2), { timeout: 10_000 });
    }, 60_000);
  }
);

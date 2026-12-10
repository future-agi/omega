import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type McpClient } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./types.js";

// Keep the real controller, slash composition, tool runtime and MCP bridge. Only the
// browser driver and MCP transports are fixtures: no browser or server is started.
const browser = vi.hoisted(() => ({ close: vi.fn(async () => {}), held: false }));
vi.mock("@omega/browser-tools-provider", () => ({
  chromiumExecutableAvailable: () => true,
  createOmegaPlaywrightBrowserToolsProvider: () => ({
    close: browser.close,
    lockAgentInput: () => { browser.held = true; },
    unlockAgentInput: () => { browser.held = false; },
    isAgentInputLocked: () => browser.held,
  }),
  createBrowserToolsForProvider: () => [],
  createOmegaBrowserTools: () => [],
}));

function connector(name: string) {
  let closed = false;
  const close = vi.fn(async () => { closed = true; });
  const callTool = vi.fn(async (_tool: string, args: unknown) => {
    if (closed) throw new Error(`${name}: transport is closed`);
    return { content: [{ type: "text" as const, text: `${name}-reply:${JSON.stringify(args)}` }] };
  });
  const client: McpClient = {
    async listTools() {
      return [{ name: "echo", description: "Echo a probe.", inputSchema: { type: "object" as const } }];
    },
    callTool,
    close,
  };
  return { client, close, callTool };
}

const SKEPTIC_IDS = new Set([
  "harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier", "chat-metacognition-monitor",
]);
let home: string;
let workspace: string;
let controller: ChatTuiController | undefined;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-browser-close-home-"));
  workspace = await mkdtemp(path.join(tmpdir(), "omega-browser-close-workspace-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, "brain"));
  browser.close.mockReset().mockResolvedValue(undefined);
  browser.held = false;
  await writeFile(path.join(home, "config.json"), JSON.stringify({
    chat: { mcpServers: ["dx9one", "dx9two"].map((name) => ({ name, command: "fixture-only" })) },
  }));
});

afterEach(async () => {
  try {
    if (controller !== undefined) await controller.shutdown!();
  } finally {
    controller = undefined;
    vi.unstubAllEnvs();
    await Promise.all([home, workspace].map((root) => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 })));
  }
});

describe("live controller: browser close preserves MCP transports until session shutdown", () => {
  it.each([false, true])("closes only the browser, including when browser close rejects (%s)", async (rejectClose) => {
    const connectors = { dx9one: connector("dx9one"), dx9two: connector("dx9two") };
    let probeTurn = 0;
    const provider = functionModel({
      id: "fixture",
      stream: true,
      respond: (request) => {
        if (SKEPTIC_IDS.has(request.agent.id)) {
          return 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';
        }
        if (request.agent.id !== "omega-chat") return "ok";
        let lastUser = -1;
        request.messages.forEach((message, index) => { if (message.role === "user") lastUser = index; });
        const answered = new Set(request.messages.slice(lastUser + 1)
          .filter((message) => message.role === "tool").map((message) => message.toolCallId));
        // Turn-unique ids and arguments: an exact repeat of turn 1's call is a repeated full-call identity
        // that the runtime need not dispatch again, which would hide whether the transport is still open.
        // The probe number is set by probe() itself: the chat request carries only the current user turn.
        const turn = probeTurn;
        const toolCalls = Object.keys(connectors).filter((name) => !answered.has(`${name}-${turn}`)).map((name) => ({
          id: `${name}-${turn}`, name: `${name}_echo`, arguments: { probe: `connected-${turn}` },
        }));
        return toolCalls.length > 0 ? { toolCalls } : "Both connector probes returned.";
      },
    });
    const messages: TuiMessage[] = [];
    // Each connector's reply for this probe reached the model, so the call went through an open transport.
    const replied = (turn: number) => turn > 0 && Object.keys(connectors).every((name) => provider.requests.some((request) =>
      request.messages.some((message) => message.role === "tool"
        && String(message.content).includes(`${name}-reply:`) && String(message.content).includes(`connected-${turn}`))));
    // The settle that ends a probe's own turn. A /browser command also ends its busy period with a settle
    // frame, so only a settle seen after this probe's replies reached the model counts.
    let settledProbe = 0;
    const live = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        workspace,
        env: { HOME: home, OMEGA_HOME: home, OMEGA_BRAIN_DIR: path.join(home, "brain"), PATH: process.env.PATH },
        mcpClientFactory: (server) => {
          const entry = connectors[server.name as keyof typeof connectors];
          if (entry === undefined) throw new Error(`Unexpected connector: ${server.name}`);
          return entry.client;
        },
      },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: workspace,
    });
    controller = live;
    const handlers: TuiEventHandlers = {
      onMessage: (message) => messages.push(message),
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (status) => { if (status.busy === false && status.settledTurn === true && replied(probeTurn)) settledProbe = probeTurn; },
      onApproval: (request) => { void live.resolveApproval(request.id, "once"); },
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    };
    await live.start(handlers);
    live.setWorkflowMode!("direct");
    const transcript = () => messages.map((message) => message.text).join("\n");
    const probe = async (turn: number) => {
      probeTurn = turn;
      live.submit("Use dx9one_echo and dx9two_echo to echo the connected probe.");
      await vi.waitFor(() => expect(settledProbe, transcript()).toBe(turn), { timeout: 20_000 });
      for (const entry of Object.values(connectors)) expect(entry.callTool).toHaveBeenCalledTimes(turn);
    };

    // Both clients have actually served a tool call through the real mounted bridge.
    await probe(1);
    for (const [name, entry] of Object.entries(connectors)) {
      expect(entry.close).not.toHaveBeenCalled();
      expect(provider.requests.some((request) => request.messages.some((message) =>
        message.role === "tool" && String(message.content).includes(`${name}-reply:`)))).toBe(true);
    }

    live.dispatchSlash!("/browser take");
    await vi.waitFor(() => expect(browser.held, transcript()).toBe(true));
    live.dispatchSlash!("/browser give");
    await vi.waitFor(() => expect(browser.held, transcript()).toBe(false));
    if (rejectClose) browser.close.mockRejectedValue(new Error("fixture browser close failed"));
    live.dispatchSlash!("/browser close");
    await vi.waitFor(() => {
      expect(browser.close, transcript()).toHaveBeenCalledTimes(1);
      expect(transcript()).toContain("Closing the browser.");
    });
    // Red at the original callback: dispose() closes both MCP transports first.
    for (const entry of Object.values(connectors)) {
      expect(entry.close, "/browser close must not close an MCP transport").not.toHaveBeenCalled();
    }
    await probe(2);

    // Whole-session teardown must still release both transports and the browser.
    await live.shutdown!();
    controller = undefined;
    for (const entry of Object.values(connectors)) expect(entry.close).toHaveBeenCalledTimes(1);
    expect(browser.close).toHaveBeenCalledTimes(2);
  }, 60_000);
});

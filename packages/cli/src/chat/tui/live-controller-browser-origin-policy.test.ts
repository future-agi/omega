import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatBackgroundRuntime } from "../background-runtime.js";
import { createChatToolRuntime } from "../tool-runtime.js";
import { createLiveTuiController } from "./live-controller.js";
import { assembleTuiTurnSurface } from "./tui-surface-binding.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./types.js";

// The real controller, tool runtime, background runtime and surface binding run; only the browser driver is a
// fixture (no browser starts). The three construction seams are passthrough spies so the test can read the
// policy object each real consumer received.
vi.mock("@omega/browser-tools-provider", () => ({
  chromiumExecutableAvailable: () => true,
  createOmegaPlaywrightBrowserToolsProvider: () => ({
    close: async () => {},
    lockAgentInput: () => {},
    unlockAgentInput: () => {},
    isAgentInputLocked: () => false,
  }),
  // One mounted browser-named tool: the surface attests the origin policy only when a browser tool is in the inventory.
  createBrowserToolsForProvider: () => [{
    name: "browser_navigate",
    description: "Fixture browser tool; never invoked.",
    inputSchema: { type: "object", properties: {} },
    async execute() { return { content: "fixture" }; },
  }],
  createOmegaBrowserTools: () => [],
}));
vi.mock("../tool-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tool-runtime.js")>();
  return { ...actual, createChatToolRuntime: vi.fn(actual.createChatToolRuntime) };
});
vi.mock("../background-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../background-runtime.js")>();
  return { ...actual, createChatBackgroundRuntime: vi.fn(actual.createChatBackgroundRuntime) };
});
vi.mock("./tui-surface-binding.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tui-surface-binding.js")>();
  return { ...actual, assembleTuiTurnSurface: vi.fn(actual.assembleTuiTurnSurface) };
});

const EXPECTED_POLICY = { allowedOrigins: null, deniedOrigins: ["https://ads.example.test"], blockIpLiterals: true };
const SKEPTIC_IDS = new Set([
  "harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier", "chat-metacognition-monitor",
]);

let home: string;
let workspace: string;
let controller: ChatTuiController | undefined;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-browser-policy-home-"));
  workspace = await mkdtemp(path.join(tmpdir(), "omega-browser-policy-workspace-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, "brain"));
  vi.mocked(createChatToolRuntime).mockClear();
  vi.mocked(createChatBackgroundRuntime).mockClear();
  vi.mocked(assembleTuiTurnSurface).mockClear();
  await writeFile(path.join(home, "config.json"), JSON.stringify({
    chat: { browser: { deniedOrigins: ["https://ads.example.test"], blockIpLiterals: true } },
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

async function startController() {
  const provider = functionModel({
    id: "fixture",
    stream: true,
    respond: (request) => {
      if (SKEPTIC_IDS.has(request.agent.id)) {
        return 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';
      }
      return "foreground answer";
    },
  });
  const messages: TuiMessage[] = [];
  let settled = 0;
  const live = createLiveTuiController({
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      workspace,
      env: { HOME: home, OMEGA_HOME: home, OMEGA_BRAIN_DIR: path.join(home, "brain"), PATH: process.env.PATH },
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
    onStatus: (status) => { if (status.busy === false && status.settledTurn === true) settled += 1; },
    onApproval: (request) => { void live.resolveApproval(request.id, "once"); },
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  await live.start(handlers);
  live.setWorkflowMode!("direct");
  const transcript = () => messages.map((message) => message.text).join("\n");
  return { live, transcript, settledCount: () => settled };
}

async function resolvedToolRuntimePolicy() {
  const results = vi.mocked(createChatToolRuntime).mock.results;
  expect(results).toHaveLength(1);
  const runtime = await results[results.length - 1]!.value;
  return runtime.browserOriginPolicy;
}

describe("live controller: the configured browser origin policy reaches every real consumer", () => {
  it("hands the background lane runtime the very policy object the tool runtime built", async () => {
    await startController();
    await vi.waitFor(() => expect(vi.mocked(createChatBackgroundRuntime).mock.calls.length).toBeGreaterThan(0), { timeout: 20_000 });
    const toolPolicy = await resolvedToolRuntimePolicy();
    expect(toolPolicy).toEqual(EXPECTED_POLICY);
    for (const [input] of vi.mocked(createChatBackgroundRuntime).mock.calls) {
      expect(input.browserOriginPolicy).toBe(toolPolicy);
      expect(input.browserOriginPolicy).toEqual(EXPECTED_POLICY);
    }
  }, 60_000);

  it("binds the same policy into each turn's surface attestation without naming an origin", async () => {
    const { live, transcript, settledCount } = await startController();
    const toolPolicy = await resolvedToolRuntimePolicy();
    live.submit("Say hello.");
    await vi.waitFor(() => expect(settledCount(), transcript()).toBeGreaterThan(0), { timeout: 20_000 });
    const spy = vi.mocked(assembleTuiTurnSurface);
    expect(spy.mock.calls.length).toBeGreaterThan(0);
    for (const [input] of spy.mock.calls) expect(input.browserOriginPolicy).toBe(toolPolicy);
    for (const result of spy.mock.results) {
      expect(result.type).toBe("return");
      const attestation = (result.value as ReturnType<typeof assembleTuiTurnSurface>).surfaceParity;
      const policy = attestation.facts.browserOriginPolicy;
      expect(policy.known).toBe(true);
      expect(policy.known && policy.value).toMatchObject({ kind: "restricted", deniedOriginCount: 1, ipLiteralsBlocked: true });
      expect(JSON.stringify(attestation)).not.toContain("ads.example.test");
    }
  }, 60_000);

  it("/browser reports the runtime's denied origins and IP-literal block", async () => {
    const { live, transcript } = await startController();
    live.dispatchSlash!("/browser");
    await vi.waitFor(() => {
      expect(transcript()).toContain("Denied origins: https://ads.example.test");
      expect(transcript()).toContain("IP literals: blocked");
    }, { timeout: 10_000 });
  }, 60_000);
});

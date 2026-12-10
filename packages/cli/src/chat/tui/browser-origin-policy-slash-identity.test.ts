import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatToolRuntime } from "../tool-runtime.js";
import { createChatSlashComposition } from "../slash-command-composition.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

// The full-screen controller builds the `/browser` surface once at startup. The real controller, tool runtime and
// slash composition run; both seams are passthrough spies, so the test reads the object the composition received and
// the object the tool runtime built, and requires them to be the same object.
vi.mock("@omega/browser-tools-provider", () => ({
  chromiumExecutableAvailable: () => true,
  createOmegaPlaywrightBrowserToolsProvider: () => ({
    close: async () => {},
    lockAgentInput: () => {},
    unlockAgentInput: () => {},
    isAgentInputLocked: () => false,
  }),
  createBrowserToolsForProvider: () => [],
  createOmegaBrowserTools: () => [],
}));
vi.mock("../tool-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tool-runtime.js")>();
  return { ...actual, createChatToolRuntime: vi.fn(actual.createChatToolRuntime) };
});
vi.mock("../slash-command-composition.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../slash-command-composition.js")>();
  return { ...actual, createChatSlashComposition: vi.fn(actual.createChatSlashComposition) };
});

let home: string;
let workspace: string;
let controller: ChatTuiController | undefined;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-policy-identity-home-"));
  workspace = await mkdtemp(path.join(tmpdir(), "omega-policy-identity-workspace-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, "brain"));
  vi.mocked(createChatToolRuntime).mockClear();
  vi.mocked(createChatSlashComposition).mockClear();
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

describe("full-screen controller: the startup slash composition's browser origin policy", () => {
  it("is the tool runtime's own object, not a copy or a re-read of the config", async () => {
    const live = createLiveTuiController({
      io: {
        provider: functionModel({ id: "fixture", stream: true, respond: () => "unused" }),
        memory: new InMemoryMemoryStore(),
        workspace,
        env: { HOME: home, OMEGA_HOME: home, OMEGA_BRAIN_DIR: path.join(home, "brain"), PATH: process.env.PATH },
      },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: workspace,
    });
    controller = live;
    const handlers: TuiEventHandlers = {
      onMessage: () => {}, onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {}, onThinking: () => {},
      onStatus: () => {}, onApproval: () => {}, onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {},
    };
    await live.start(handlers);

    const runtimeResults = vi.mocked(createChatToolRuntime).mock.results;
    expect(runtimeResults).toHaveLength(1);
    const toolPolicy = (await runtimeResults[0]!.value).browserOriginPolicy;
    expect(toolPolicy).toEqual({ allowedOrigins: null, deniedOrigins: ["https://ads.example.test"], blockIpLiterals: true });

    const compositions = vi.mocked(createChatSlashComposition).mock.calls;
    expect(compositions.length).toBeGreaterThan(0);
    for (const [input] of compositions) expect(input.browserOriginPolicy).toBe(toolPolicy);
  }, 60_000);
});

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type MemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_AGENT_ID } from "../agent-runtime.js";
import { rememberVerifiedUserFact } from "../memory-operator.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const WORKSPACE = "typed-turn";
const SKEPTIC = {
  content:
    'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
};

class ScriptedProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  private answer(request: ModelRequest): ModelResponse {
    if (request.agent.id !== CHAT_AGENT_ID) return SKEPTIC;
    this.requests.push(request);
    return { content: "Noted." };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.answer(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.answer(request);
    yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

function collector() {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStatus: (s) => status.push(s),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  return { messages, status, handlers };
}

const settledTurns = (status: Partial<TuiStatus>[]) =>
  status.filter((s) => s.settledTurn === true).length;
const memoryNotices = (messages: TuiMessage[]) =>
  messages.filter((m) => m.id.startsWith("memory-notice-")).map((m) => m.text);

describe("TUI chat memory", () => {
  let root: string;
  let workspaceRoot: string;
  let controllers: ChatTuiController[];
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "omega-typed-turn-"));
    workspaceRoot = path.join(root, "workspace");
    await mkdir(workspaceRoot);
    await mkdir(path.join(root, "home"));
    execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
    vi.stubEnv("HOME", path.join(root, "home"));
    vi.stubEnv("OMEGA_HOME", path.join(root, "omega-home"));
    vi.stubEnv("OMEGA_BRAIN_DIR", path.join(root, "brain"));
    controllers = [];
  });
  afterEach(async () => {
    for (const controller of controllers) {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  async function start(memory: MemoryStore, headless = false) {
    const c = collector();
    const provider = new ScriptedProvider();
    const controller = createLiveTuiController({
      io: {
        provider,
        memory,
        sessionStore: new InMemoryDurableRunStore(),
        workspace: workspaceRoot,
      },
      args: [
        "--model",
        "fixture",
        "--brain-dir",
        path.join(root, "brain"),
        "--session",
        `typed-${controllers.length}`,
        "--project",
        WORKSPACE,
      ],
      workspaceRoot,
      ...(headless ? { headless: true } : {}),
    });
    controllers.push(controller);
    await controller.start(c.handlers);
    return { ...c, controller, provider };
  }

  async function turn(c: Awaited<ReturnType<typeof start>>, text: string) {
    const before = settledTurns(c.status);
    c.controller.submit(text);
    await vi.waitFor(() => expect(settledTurns(c.status)).toBeGreaterThan(before), {
      timeout: 15_000,
    });
  }

  it("stores the typed line while the model reads the recalled facts with it", async () => {
    const memory = new InMemoryMemoryStore();
    await rememberVerifiedUserFact(
      memory,
      "I drive a green tractor",
      { projectId: WORKSPACE, sessionId: "earlier", agentId: CHAT_AGENT_ID },
      "user",
    );
    const c = await start(memory);
    await turn(c, "What tractor do I drive?");

    const sent = c.provider.requests[0]!.messages.filter((m) => m.role === "user").at(-1)!.content;
    expect(sent).toMatch(
      /^Known facts about the user[^\n]*\n- I drive a green tractor\n\nWhat tractor do I drive\?$/u,
    );
    await vi.waitFor(
      async () => {
        const userTurns = (await memory.list(undefined, { allTenants: true })).filter(
          (r) => r.scope === "session" && r.metadata?.turnRole === "user",
        );
        expect(userTurns.map((r) => r.content)).toEqual(["What tractor do I drive?"]);
      },
      { timeout: 10_000 },
    );
  }, 60_000);

  it("says once per session that a turn was not saved when the memory store refuses writes", async () => {
    const memory = new InMemoryMemoryStore();
    vi.spyOn(memory, "put").mockRejectedValue(new Error("EACCES: permission denied"));
    const c = await start(memory);
    await turn(c, "first question");
    await turn(c, "second question");
    expect(memoryNotices(c.messages)).toHaveLength(1);
    expect(memoryNotices(c.messages)[0]).toContain("not saved to session memory: write failed");
  }, 60_000);

  it("shows a memory store warning as a notice instead of printing it", async () => {
    const printed = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const c = await start(new InMemoryMemoryStore());
    process.emitWarning("A sealed memory store file is empty although its key file exists.", {
      type: "OmegaMemoryWarning",
      code: "OMEGA_MEMORY_EMPTY_SEALED_STORE",
    });
    expect(memoryNotices(c.messages)).toEqual([
      "⚠ memory: A sealed memory store file is empty although its key file exists.",
    ]);
    expect(printed).not.toHaveBeenCalledWith(
      expect.stringContaining("sealed memory store"),
      expect.anything(),
    );
  }, 60_000);

  it("leaves memory store warnings printing in a headless run and after the chat stops", async () => {
    const printed = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const warn = () =>
      process.emitWarning("A sealed memory store file is empty.", { type: "OmegaMemoryWarning" });
    const headless = await start(new InMemoryMemoryStore(), true);
    warn();
    expect(memoryNotices(headless.messages)).toEqual([]);
    expect(printed).toHaveBeenCalledTimes(1);

    const c = await start(new InMemoryMemoryStore());
    c.controller.stop();
    warn();
    expect(memoryNotices(c.messages)).toEqual([]);
    expect(printed).toHaveBeenCalledTimes(2);
  }, 60_000);
});

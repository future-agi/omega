import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { CHAT_AGENT_ID } from "./agent-runtime.js";
import { createLiveTuiController } from "./tui/live-controller.js";

const QUESTION = "how much does this cost me";
const HEADING = "# What this chat costs";

/** Answers every turn and counts 1,200 tokens in and 30 out for it, as a provider reports them. */
class CountedProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  private answer(request: ModelRequest): ModelResponse {
    if (request.agent.id === CHAT_AGENT_ID) this.requests.push(request);
    return {
      content: "Noted.",
      usage: { inputTokens: 1_200, outputTokens: 30, totalTokens: 1_230 },
    };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.answer(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.answer(request);
    yield { kind: "model.stream.delta", content: "Noted." };
    yield { kind: "model.stream.completed", response };
  }
}

const systemOf = (request: ModelRequest | undefined): string =>
  (request?.messages ?? [])
    .filter(({ role }) => role === "system")
    .map(({ content }) => (typeof content === "string" ? content : ""))
    .join("\n");
const spoken = (request: ModelRequest | undefined): unknown[] =>
  (request?.messages ?? []).filter(({ role }) => role === "user").map(({ content }) => content);
/** The first request of the turn that sent `text`. */
const turnOf = (provider: CountedProvider, text: string): ModelRequest | undefined =>
  provider.requests.find((request) => spoken(request).at(-1) === text);

describe("a question about the cost, as it reaches the model", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-cost-question-"));
    for (const dir of ["home", "brain", "ws"]) mkdirSync(path.join(root, dir));
    vi.stubEnv("HOME", path.join(root, "home"));
    vi.stubEnv("OMEGA_HOME", path.join(root, "omega-home"));
    vi.stubEnv("OMEGA_BRAIN_DIR", path.join(root, "brain"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  function expectFacts(provider: CountedProvider): void {
    const asked = turnOf(provider, QUESTION);
    expect(asked, "the question itself goes out as it was typed").toBeDefined();
    expect(systemOf(asked)).toContain(HEADING);
    expect(systemOf(asked)).toMatch(/- Used: 1,200 tokens in and 30 tokens out so far/u);
    expect(systemOf(asked)).toContain("Omega does not know the price of that model");
    for (const other of ["hello there", "thanks, what is a mutex?"]) {
      expect(systemOf(turnOf(provider, other)), other).not.toContain(HEADING);
    }
  }

  it("carries what the full screen counted, for that message only", async () => {
    const provider = new CountedProvider();
    let settled = 0;
    const ignore = (): void => {};
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: path.join(root, "ws"),
      },
      args: ["--model", "fixture", "--brain-dir", path.join(root, "brain")],
      workspaceRoot: path.join(root, "ws"),
    });
    await controller.start({
      onMessage: ignore,
      onStreamDelta: ignore,
      onStreamEnd: ignore,
      onTool: ignore,
      onThinking: ignore,
      onApproval: ignore,
      onModelOptions: ignore,
      onSocietyTree: ignore,
      onExit: ignore,
      onStatus: (status) => {
        if (status.settledTurn === true) settled += 1;
      },
    });
    try {
      for (const [index, text] of ["hello there", QUESTION, "thanks, what is a mutex?"].entries()) {
        controller.submit(text);
        await vi.waitFor(() => expect(settled).toBe(index + 1), { timeout: 20_000 });
      }
      expectFacts(provider);
    } finally {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    }
  }, 90_000);

  it("carries what the line chat counted, and nothing for a script", async () => {
    const run = async (isTty: boolean): Promise<CountedProvider> => {
      const provider = new CountedProvider();
      const lines = async function* (): AsyncIterable<string> {
        for (const text of ["hello there", QUESTION, "thanks, what is a mutex?", "/exit"])
          yield `${text}\n`;
      };
      await chatCommand([], {
        stdout: { write: () => true },
        stdin: lines(),
        isTty,
        color: false,
        workspace: path.join(root, "ws"),
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        env: { ...process.env, OMEGA_TELEMETRY: "0" },
      });
      return provider;
    };
    expectFacts(await run(true));
    const script = await run(false);
    expect(turnOf(script, QUESTION)).toBeDefined();
    for (const request of script.requests) expect(systemOf(request)).not.toContain(HEADING);
  }, 90_000);
});

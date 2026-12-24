import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  RuntimeContextManager,
  ToolRegistry,
  defineTool,
  type AgentSpec,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type MonitorThresholds
} from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { buildAutomaticContinuationContext } from "./tui/live-controller.js";

const COMPACT_TRANSCRIPT_HEADER = "Older turns (reference material):";
const FIRST_REAL_REQUEST = "Change my flight to the 5th";
const LONG_ANSWER = `I found your booking. ${"Flight OM12 details and fare rules. ".repeat(1_000)}`;
const TURNS = ["cobalt one", "cobalt two", "cobalt three", "cobalt four"].map(
  (turn) => `${turn} ${"synthetic cobalt survey note ".repeat(12)}`
);

const textOf = (message: Message | undefined): string => {
  if (message === undefined) return "";
  return typeof message.content === "string"
    ? message.content
    : message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
};

class CompactCaptureProvider implements ModelProvider {
  readonly id = "fixture-synthetic-meta";
  readonly supports = ["text"] as const;
  readonly limits = { inputTokens: { value: 64_000, source: "catalog" as const } };
  readonly turnRequests: ModelRequest[] = [];

  private reply(request: ModelRequest): string {
    if (request.agent.id === "chat-model-skeptic-verifier") return "VERDICT: CORRECT";
    if (request.messages.some((message) => textOf(message).startsWith(COMPACT_TRANSCRIPT_HEADER))) {
      return "Synthetic summary of the cobalt turns.";
    }
    if (request.agent.id.startsWith("chat-") || request.agent.id.startsWith("harness-")) return "ok";
    this.turnRequests.push(request);
    return "ok";
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return { content: this.reply(request), usage: { inputTokens: 16, outputTokens: 2 } };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const content = this.reply(request);
    yield { kind: "model.stream.delta", content };
    yield { kind: "model.stream.completed", response: { content, usage: { inputTokens: 16, outputTokens: 2 } } };
  }
}

async function* scripted(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

const spinTool = defineTool({
  name: "spin",
  description: "No-op tool for triggering a fresh start.",
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
  async execute() {
    return { ok: true, value: "constant" };
  }
});

const stuckOnly: MonitorThresholds = {
  compactAtTokenFraction: 0.99,
  consolidateAtEpisodicPressure: 1_000_000,
  stuckRepeatCount: 2,
  stallTurns: 1_000_000,
  maxFreshStarts: 1
};

describe("CLI synthetic user rows carry omegaSyntheticTurn metadata", () => {
  let parent: string;
  let workspace: string;

  beforeEach(() => {
    parent = mkdtempSync(path.join(tmpdir(), "omega-synthetic-turn-meta-"));
    workspace = path.join(parent, "ws");
    mkdirSync(workspace);
  });

  afterEach(() => {
    rmSync(parent, { recursive: true, force: true });
  });

  it("tags the /compact summary row with compact-summary metadata so the anchor uses the first real request", async () => {
    const provider = new CompactCaptureProvider();
    const buffer: string[] = [];
    await chatCommand(["--no-tui", "--no-auto-compact", "--model", provider.id, "--session", "synthetic-compact"], {
      stdout: { write(value: string) { buffer.push(value); return true; } },
      provider,
      isTty: false,
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      env: { OMEGA_HOME: workspace },
      stdin: scripted([...TURNS, "/compact --keep-recent 2", "cobalt after", "/exit"])
    });

    const summaryRow = provider.turnRequests.at(-1)?.messages.find((message) =>
      textOf(message).startsWith("[Earlier conversation summary")
    );
    expect(summaryRow, buffer.join("")).toBeDefined();
    expect(summaryRow!.metadata?.omegaSyntheticTurn).toBe("compact-summary");

    // Passing the tagged summary row ahead of a real request into OmegaRuntime keeps the real request as the anchor's context.
    const seen: ModelRequest[] = [];
    const anchorProvider: ModelProvider = {
      id: "anchor-probe",
      supports: ["text"] as const,
      async generate(request: ModelRequest): Promise<ModelResponse> {
        seen.push(request);
        return { content: "Done." };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(anchorProvider),
      contextManager: new RuntimeContextManager({ thresholds: stuckOnly, windowMax: 100_000, engageMinTokens: 8_000 })
    });
    const agent: AgentSpec = {
      id: "anchor-agent",
      name: "Anchor Agent",
      instructions: "Help the user.",
      model: anchorProvider.id,
      tools: [],
      sandbox: { mode: "none" }
    };
    await runtime.run(agent, {
      input: "Yes, proceed",
      sessionId: "compact-anchor-check",
      history: [
        summaryRow!,
        { role: "user", content: FIRST_REAL_REQUEST },
        { role: "assistant", content: LONG_ANSWER }
      ]
    });
    expect(textOf(seen[0]?.messages[1])).toBe(
      `[ANCHOR:GOAL] Yes, proceed\n[CONVERSATION CONTEXT] This conversation began with the request: ${FIRST_REAL_REQUEST}`
    );
  }, 60_000);

  it("preserves steering metadata through continuation history so a fresh start drops steering rows", async () => {
    const steeringRow: Message = {
      role: "user",
      content: "[tool convergence guard]\nStop repeating the same tool call.",
      metadata: { omegaSyntheticTurn: "steering" }
    };
    const continuation = buildAutomaticContinuationContext({
      originalTask: FIRST_REAL_REQUEST,
      candidateAnswer: "Draft.",
      continuationInstruction: "Finish cleanly.",
      settledHistory: [
        { role: "user", content: FIRST_REAL_REQUEST },
        { role: "assistant", content: "Checking." },
        steeringRow,
        { role: "assistant", content: "Which flight?" }
      ],
      toolResults: []
    });
    const keptSteering = continuation.history.find((message) => textOf(message).includes("[tool convergence guard]"));
    expect(keptSteering?.metadata?.omegaSyntheticTurn).toBe("steering");

    const seen: ModelRequest[] = [];
    let turn = 0;
    const spinningProvider: ModelProvider = {
      id: "steering-spin-probe",
      supports: ["text"] as const,
      async generate(request: ModelRequest): Promise<ModelResponse> {
        seen.push(request);
        turn += 1;
        if (turn <= 2) {
          return { content: "Spinning.", toolCalls: [{ id: `s_${turn}`, name: "spin", arguments: { q: "same" } }] };
        }
        return { content: "Done." };
      }
    };
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(spinningProvider),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8,
      contextManager: new RuntimeContextManager({ thresholds: stuckOnly, windowMax: 100_000 })
    });
    const agent: AgentSpec = {
      id: "steering-agent",
      name: "Steering Agent",
      instructions: "Help the user.",
      model: spinningProvider.id,
      tools: ["spin"],
      sandbox: { mode: "none" }
    };
    await runtime.run(agent, {
      input: "Yes, proceed",
      sessionId: "steering-fresh-check",
      history: continuation.history
    });
    expect(trace.events.filter((event) => event.kind === "context.fresh_start")).toHaveLength(1);
    const reseededTexts = seen.at(-1)!.messages.map(textOf);
    expect(reseededTexts).toContain(FIRST_REAL_REQUEST);
    expect(reseededTexts).toContain("Yes, proceed");
    expect(reseededTexts.join("\n")).not.toContain("[tool convergence guard]");
  });
});

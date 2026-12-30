import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DurableRunController,
  InMemoryDurableRunStore,
  InMemoryTraceSink,
  LocalSandbox,
  OmegaRuntime,
  ProviderRegistry,
  RuntimeContextManager,
  ToolRegistry,
  createAgentTool,
  defineTool,
  type AgentSpec,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type MonitorThresholds,
  type RuntimePendingToolTurn
} from "./index.js";

// A multi-turn conversation past the context manager's engage threshold: once the conversation's first request is out of
// view it is quoted, at the user's rank, and a fresh start keeps the user's earlier turns in the transcript. A request
// that still holds the first request carries no second copy of it.

const FIRST_REQUEST = "Change my flight to the 5th";
const ENGAGE_MIN_TOKENS = 8_000;
// Roughly 9K estimated tokens (chars / 4), so the transcript crosses the engage threshold.
const LONG_ANSWER = `I found your booking. ${"Flight OM12 details and fare rules. ".repeat(1_000)}`;

/** The first request once it is out of view: a message of the user's that quotes it. */
const quoted = (request: string): string =>
  "[ANCHOR:GOAL] What the user asked earlier in this conversation, quoted as history because that message is no longer shown here in full. " +
  `Later messages of the user may change or lift any of it.\n${JSON.stringify(request)}`;
/** A window that holds the newest messages only, so the long answer pushes the first request out of view. */
const NARROW = { windowMax: 4_000, keepRecent: 1 } as const;

/** Records every request and answers with plain text. */
class RecordingProvider implements ModelProvider {
  readonly id = "goal-recording-model";
  readonly supports = ["text"] as const;
  readonly seen: ModelRequest[] = [];

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.seen.push(request);
    return { content: "Done." };
  }
}

/** Calls the same tool with the same arguments for `spinTurns` turns, then answers. */
class SpinningProvider implements ModelProvider {
  readonly id = "goal-spin-model";
  readonly supports = ["text"] as const;
  private turn = 0;
  constructor(private readonly spinTurns: number) {}

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn <= this.spinTurns) {
      return { content: "Spinning.", toolCalls: [{ id: `spin_${this.turn}`, name: "spin", arguments: { q: "same" } }] };
    }
    return { content: "Done." };
  }
}

const spinTool = defineTool({
  name: "spin",
  description: "A no-op tool the model fixates on.",
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
  async execute() {
    return { ok: true, value: "constant" };
  }
});

/** The same tool, declared to have no effect: a fresh start has no finished step to list in its brief. */
const readOnlySpinTool = defineTool({ ...spinTool, annotations: { readOnly: true } });

const chatAgent: AgentSpec = {
  id: "goal-chat-agent",
  name: "Goal Chat Agent",
  instructions: "Help the customer with their booking.",
  model: "goal-recording-model",
  tools: [],
  sandbox: { mode: "none" }
};

const spinAgent: AgentSpec = { ...chatAgent, id: "goal-spin-agent", model: "goal-spin-model", tools: ["spin"] };

/** Only the stuck rule can fire: the budget, consolidate and stall rules are out of range. */
const stuckOnly: MonitorThresholds = {
  compactAtTokenFraction: 0.99,
  consolidateAtEpisodicPressure: 1_000_000,
  stuckRepeatCount: 2,
  stallTurns: 1_000_000,
  maxFreshStarts: 1
};

function textOf(message: Message | undefined): string {
  if (message === undefined) return "";
  return typeof message.content === "string"
    ? message.content
    : message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

async function firstRequest(history: Message[] | undefined, input: string, sessionId: string, view: { windowMax: number; keepRecent?: number } = NARROW): Promise<ModelRequest> {
  const provider = new RecordingProvider();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    contextManager: new RuntimeContextManager({ ...view, engageMinTokens: ENGAGE_MIN_TOKENS })
  });
  await runtime.run(chatAgent, { input, sessionId, ...(history === undefined ? {} : { history }) });
  const request = provider.seen[0];
  if (request === undefined) throw new Error("the provider saw no request");
  return request;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

describe("multi-turn goal anchor past the engage threshold", () => {
  it("anchors the goal on the conversation's first request, not the latest turn", async () => {
    const history: Message[] = [
      { role: "user", content: FIRST_REQUEST },
      { role: "assistant", content: LONG_ANSWER }
    ];
    const request = await firstRequest(history, "Yes, proceed", "goal-anchor-1");
    expect(request.messages[1]?.role).toBe("user");
    expect(textOf(request.messages[1])).toBe(quoted(FIRST_REQUEST));
    expect(request.messages.some((message) => message.role === "developer")).toBe(false);
    // The latest turn stays the last user message of the request.
    expect(textOf(request.messages.filter((message) => message.role === "user").at(-1))).toBe("Yes, proceed");
  });

  it("sends the first request once, as the user wrote it, while it is in view", async () => {
    const history: Message[] = [
      { role: "user", content: FIRST_REQUEST },
      { role: "assistant", content: LONG_ANSWER }
    ];
    const request = await firstRequest(history, "Yes, proceed", "goal-in-view", { windowMax: 100_000 });
    expect(request.messages.map((message) => message.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(textOf(request.messages[1])).toBe(FIRST_REQUEST);
    expect(request.messages.map(textOf).join("\n")).not.toContain("[ANCHOR:GOAL]");
  });

  it("keeps the same goal anchor across two later user turns", async () => {
    const turn2: Message[] = [
      { role: "user", content: FIRST_REQUEST },
      { role: "assistant", content: LONG_ANSWER },
      { role: "user", content: "Yes, proceed" },
      { role: "assistant", content: "Your flight is moved to the 5th." }
    ];
    const turn3: Message[] = [
      ...turn2,
      { role: "user", content: "Add a checked bag too" },
      { role: "assistant", content: "One checked bag is added." }
    ];
    const second = await firstRequest(turn2, "Add a checked bag too", "goal-anchor-2");
    const third = await firstRequest(turn3, "Thanks, that is all", "goal-anchor-3");
    expect(textOf(second.messages[1])).toBe(quoted(FIRST_REQUEST));
    expect(textOf(third.messages[1])).toBe(quoted(FIRST_REQUEST));
  });

  it("skips the runtime's own user messages in history when it picks the first request", async () => {
    const history: Message[] = [
      { role: "user", content: "[ANCHOR:GOAL] an earlier brief\n\n[FRESH-START attempt 1, sandbox s1]" },
      { role: "user", content: "Continue.", metadata: { runtimeContinuation: "adversarial_verify" } },
      { role: "user", content: FIRST_REQUEST },
      { role: "assistant", content: LONG_ANSWER }
    ];
    const request = await firstRequest(history, "Yes, proceed", "goal-anchor-4");
    expect(textOf(request.messages[1])).toBe(quoted(FIRST_REQUEST));
  });

  it("guard: a single-shot run past the engage threshold sends a golden request", async () => {
    // No history: the run's own input is in view, so nothing repeats it, and the request bytes match the golden digest.
    const request = await firstRequest(undefined, `Rebook me. ${LONG_ANSWER}`, "goal-golden-1");
    expect(request.messages.map((message) => message.role)).toEqual(["system", "user"]);
    expect(textOf(request.messages[1]).startsWith("Rebook me. I found your booking.")).toBe(true);
    expect(digest(request)).toBe(GOLDEN_SINGLE_SHOT_REQUEST);
  });

  it("guard: a history with no prior user turn sends the latest input once", async () => {
    const history: Message[] = [{ role: "assistant", content: LONG_ANSWER }];
    const request = await firstRequest(history, "Yes, proceed", "goal-golden-2");
    expect(request.messages.map(textOf).join("\n")).not.toContain("[ANCHOR:GOAL]");
    expect(textOf(request.messages.at(-1))).toBe("Yes, proceed");
  });
});

describe("multi-turn fresh start keeps the current turn", () => {
  it("keeps the current turn when the first turn alone fills the reseed budget", async () => {
    const provider = new RecordingSpinningProvider(2);
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8,
      contextManager: new RuntimeContextManager({ thresholds: stuckOnly, windowMax: 100_000 })
    });
    await runtime.run(recSpinAgent, {
      input: "CURRENT-TURN read the config",
      sessionId: "goal-current-budget",
      history: [
        { role: "user", content: `HUGE-FIRST ${"x".repeat(40_000)}` },
        { role: "assistant", content: "Got it." }
      ]
    });
    const keptUsers = provider.seen.at(-1)!.messages
      .filter((message) => message.role === "user" && !textOf(message).startsWith("[ANCHOR:GOAL]"))
      .map(textOf);
    expect(keptUsers.reduce((sum, text) => sum + text.length, 0)).toBeLessThanOrEqual(32_000);
    expect(keptUsers.at(-1)).toBe("CURRENT-TURN read the config");
    expect(keptUsers[0]).toContain("HUGE-FIRST");
  });
});

describe("multi-turn contract verifier specification", () => {
  it("gives the verifier of a confirmation follow-up the task it confirms", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "omega-goal-verifier-"));
    try {
      let solverTurn = 0;
      const solver: ModelProvider = {
        id: "goal-verifier-solver",
        supports: ["text"],
        async generate() {
          solverTurn += 1;
          return solverTurn === 1
            ? { content: "", toolCalls: [{ id: "w1", name: "write_booking", arguments: { date: "5th" } }] }
            : { content: "Your flight is now on the 5th." };
        }
      };
      const specifications: string[] = [];
      const verifier: ModelProvider = {
        id: "goal-verifier-checker",
        supports: ["text"],
        async generate(request) {
          if (specifications.length === 0) specifications.push(request.messages.filter((m) => m.role === "user").map(textOf).join("\n"));
          return { content: "CONTRACT_VERDICT: PASS\nVERIFIED: booking written" };
        }
      };
      const writeBooking = defineTool({
        name: "write_booking",
        mutating: true,
        description: "Write the booking.",
        inputSchema: { type: "object", properties: { date: { type: "string" } }, required: ["date"] },
        async execute(input, ctx) {
          await ctx.sandbox.writeFile("booking.txt", String(input.date));
          return { ok: true };
        }
      });
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(solver),
        tools: new ToolRegistry().register(writeBooking),
        sandboxFactory: () => new LocalSandbox(ws)
      });
      await runtime.run(
        { ...chatAgent, id: "goal-verifier-agent", model: solver.id, tools: ["write_booking"], sandbox: undefined },
        {
          input: "Yes, proceed",
          sessionId: "goal-verifier",
          history: [
            { role: "user", content: FIRST_REQUEST },
            { role: "assistant", content: "Moving your flight to the 5th costs $40. Shall I proceed?" }
          ]
        },
        { contractVerifier: { provider: verifier, workspaceRoot: ws, maxTurns: 2 } }
      );
      expect(specifications).toHaveLength(1);
      expect(specifications[0]).toContain("Yes, proceed");
      expect(specifications[0]).toContain(FIRST_REQUEST);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe("multi-turn fresh start keeps the user's earlier turns", () => {
  async function freshStartRun(history: Message[] | undefined, sessionId: string) {
    const trace = new InMemoryTraceSink();
    const contextManager = new RuntimeContextManager({ thresholds: stuckOnly, windowMax: 100_000 });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SpinningProvider(2)),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8,
      contextManager
    });
    const output = await runtime.run(spinAgent, { input: "Move it to the morning flight", sessionId, ...(history === undefined ? {} : { history }) });
    expect(trace.events.filter((event) => event.kind === "context.fresh_start")).toHaveLength(1);
    return output;
  }

  it("keeps the turn-1 user text in the transcript after a forced fresh start", async () => {
    const history: Message[] = [
      { role: "user", content: FIRST_REQUEST },
      { role: "assistant", content: "Which booking should I change?" }
    ];
    const output = await freshStartRun(history, "goal-fresh-1");
    const userTexts = output.messages.filter((message) => message.role === "user").map(textOf);
    expect(userTexts).toContain(FIRST_REQUEST);
    expect(userTexts).toContain("Move it to the morning flight");
    // In conversation order, after the system prompt and before the brief.
    expect(output.messages[0]?.role).toBe("system");
    expect(textOf(output.messages[1])).toBe(FIRST_REQUEST);
    expect(textOf(output.messages[3]).startsWith("[ANCHOR:GOAL]")).toBe(true);
    expect(userTexts.indexOf(FIRST_REQUEST)).toBeLessThan(userTexts.indexOf("Move it to the morning flight"));
  });

  it("keeps the transcribed text of a spoken latest turn after a forced fresh start", async () => {
    const spoken = "Move it to the morning flight, spoken";
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SpinningProvider(2)),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8,
      speechProvider: {
        id: "goal-anchor-speech",
        supports: ["audio", "text"],
        async transcribe() {
          return { text: spoken };
        },
        async synthesize() {
          return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
        }
      },
      contextManager: new RuntimeContextManager({ thresholds: stuckOnly, windowMax: 100_000 })
    });
    const output = await runtime.run(spinAgent, {
      input: [{ type: "audio", mimeType: "audio/wav", data: "UklGRiQAAABXQVZF" }],
      history: [
        { role: "user", content: FIRST_REQUEST },
        { role: "assistant", content: "Which booking should I change?" }
      ],
      sessionId: "goal-fresh-audio"
    });
    expect(trace.events.filter((event) => event.kind === "context.fresh_start")).toHaveLength(1);
    const userTexts = output.messages.filter((message) => message.role === "user").map(textOf);
    expect(userTexts).toContain(FIRST_REQUEST);
    expect(userTexts).toContain(spoken);
  });

  it("guard: a single-shot fresh start reseeds with the system prompt and the brief only", async () => {
    const output = await freshStartRun(undefined, "goal-fresh-2");
    const reseed = output.messages.slice(0, 3).map((message) => message.role);
    expect(reseed).toEqual(["system", "user", "assistant"]);
    expect(textOf(output.messages[1]).startsWith("[ANCHOR:GOAL]")).toBe(true);
    expect(output.messages.filter((message) => message.role === "user").map(textOf)).not.toContain("Move it to the morning flight");
  });
});

const GOLDEN_SINGLE_SHOT_REQUEST = "8726cd7a5ffde0b46abedbf7c722e115157a4b289b096b895faf7fa403fe19ca";

/** Records every request, calls `spin` for `spinTurns` turns, then answers. */
class RecordingSpinningProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly seen: ModelRequest[] = [];
  private turn = 0;
  constructor(private readonly spinTurns: number, readonly id = "goal-rec-spin-model") {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.seen.push(request);
    this.turn += 1;
    if (this.turn <= this.spinTurns) {
      return { content: "Spinning.", toolCalls: [{ id: `spin_${this.turn}`, name: "spin", arguments: { q: "same" } }] };
    }
    return { content: "Done." };
  }
}

const recSpinAgent: AgentSpec = { ...spinAgent, id: "goal-rec-spin-agent", model: "goal-rec-spin-model" };

function normalizedRequestDigest(request: ModelRequest, runId: string): string {
  return createHash("sha256")
    .update(JSON.stringify(request).split(runId).join("<runId>"))
    .digest("hex");
}

describe("multi-turn anchor and fresh-start edge cases", () => {
  it("thread-mode delegations anchor each call on its own task and reseed without prior delegations", async () => {
    const seenByCall: ModelRequest[] = [];
    let callCount = 0;
    let secondSpin = 0;
    const childProvider: ModelProvider = {
      id: "delegate-thread-model",
      supports: ["text"] as const,
      async generate(request: ModelRequest): Promise<ModelResponse> {
        seenByCall.push(request);
        callCount += 1;
        if (callCount === 1) return { content: LONG_ANSWER };
        secondSpin += 1;
        if (secondSpin <= 2) {
          return { content: "Spinning.", toolCalls: [{ id: `dspin_${secondSpin}`, name: "spin", arguments: { q: "same" } }] };
        }
        return { content: "Ledger verified." };
      }
    };
    const childSpec: AgentSpec = {
      id: "delegate-child",
      name: "Delegate Child",
      instructions: "Complete the delegated task.",
      model: childProvider.id,
      tools: ["spin"],
      sandbox: { mode: "none" }
    };
    const childTools = new ToolRegistry().register(spinTool);
    const trace = new InMemoryTraceSink();
    const delegate = createAgentTool({
      name: "specialist",
      description: "Run a specialist task.",
      agent: childSpec,
      options: {
        providers: [childProvider],
        tools: childTools,
        trace,
        maxTurns: 8,
        autoTracing: false,
        contextManager: new RuntimeContextManager({
          windowMax: 100_000,
          engageMinTokens: ENGAGE_MIN_TOKENS,
          thresholds: stuckOnly
        })
      },
      inputSchema: { type: "object", properties: { task: { type: "string" } }, required: ["task"] },
      mapInput: (args: { task: string }) => args.task,
      selectOutput: (output) => textOf({ role: "assistant", content: output.content })
    });
    const ctx = {
      agentId: "parent",
      runId: "parent-run",
      traceId: "parent-trace",
      sessionId: "delegate-thread-session"
    };

    await delegate.execute({ task: FIRST_REQUEST }, ctx);
    const secondStart = seenByCall.length;
    await delegate.execute({ task: "Audit the invoice ledger" }, ctx);

    const secondCallRequests = seenByCall.slice(secondStart);
    expect(secondCallRequests.length).toBeGreaterThanOrEqual(3);
    expect(textOf(secondCallRequests[0]!.messages.at(-1))).toBe("Audit the invoice ledger");
    expect(secondCallRequests[0]!.messages.map(textOf).join("\n")).not.toContain("[ANCHOR:GOAL]");
    const postReseed = secondCallRequests.at(-1)!;
    expect(postReseed.messages.map((message) => message.role)).toEqual(["system", "user"]);
    expect(textOf(postReseed.messages[1]).startsWith("[ANCHOR:GOAL] Audit the invoice ledger")).toBe(true);
    expect(postReseed.messages.map(textOf).join("\n")).not.toContain(FIRST_REQUEST);
  });

  it("uses the conversation's first request as the fresh-start brief goal", async () => {
    const provider = new RecordingSpinningProvider(2);
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8,
      contextManager: new RuntimeContextManager({ thresholds: stuckOnly, windowMax: 100_000 })
    });
    await runtime.run(recSpinAgent, {
      input: "Yes, proceed",
      sessionId: "goal-brief-first",
      history: [
        { role: "user", content: FIRST_REQUEST },
        { role: "assistant", content: "Which booking should I change?" }
      ]
    });
    expect(trace.events.filter((event) => event.kind === "context.fresh_start")).toHaveLength(1);
    const postReseed = provider.seen.at(-1)!;
    const brief = postReseed.messages.find((message) => message.role === "user" && textOf(message).includes("[FRESH-START"));
    expect(brief).toBeDefined();
    expect(textOf(brief).startsWith(`[ANCHOR:GOAL] ${FIRST_REQUEST}`)).toBe(true);
    expect(textOf(brief)).not.toContain("[ANCHOR:GOAL] Yes, proceed");
  });

  it("anchors a compacted session on the first real user request, skipping compact-summary rows", async () => {
    const history: Message[] = [
      {
        role: "user",
        content: "[Earlier conversation summary] Folded turns about prior bookings.",
        metadata: { omegaSyntheticTurn: "compact-summary" }
      },
      { role: "user", content: FIRST_REQUEST },
      { role: "assistant", content: LONG_ANSWER }
    ];
    const request = await firstRequest(history, "Yes, proceed", "goal-compact-synthetic");
    expect(request.messages[1]).toEqual(history[0]); // the summary itself, still marked as one
    expect(textOf(request.messages[2])).toBe(quoted(FIRST_REQUEST));
  });

  it("omits steering rows from the fresh-start reseed", async () => {
    const provider = new RecordingSpinningProvider(2);
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8,
      contextManager: new RuntimeContextManager({ thresholds: stuckOnly, windowMax: 100_000 })
    });
    await runtime.run(recSpinAgent, {
      input: "Yes, proceed",
      sessionId: "goal-steering-synthetic",
      history: [
        { role: "user", content: FIRST_REQUEST },
        { role: "assistant", content: "Checking the schedule." },
        {
          role: "user",
          content: "[tool convergence guard]\nStop repeating the same tool call.",
          metadata: { omegaSyntheticTurn: "steering" }
        },
        { role: "assistant", content: "Which flight time works?" }
      ]
    });
    expect(trace.events.filter((event) => event.kind === "context.fresh_start")).toHaveLength(1);
    const postReseed = provider.seen.at(-1)!;
    const texts = postReseed.messages.map(textOf);
    expect(texts).toContain(FIRST_REQUEST);
    expect(texts).toContain("Yes, proceed");
    expect(texts.join("\n")).not.toContain("[tool convergence guard]");
  });

  it("a fresh start keeps the summary of the conversation before it, and so does the next one", async () => {
    const provider = new RecordingSpinningProvider(4);
    const trace = new InMemoryTraceSink();
    const summary: Message = {
      role: "user",
      content: "[Earlier conversation summary]\nAsked about bags.",
      metadata: { omegaSyntheticTurn: "compact-summary" }
    };
    await new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 12,
      contextManager: new RuntimeContextManager({ thresholds: { ...stuckOnly, maxFreshStarts: 2 }, windowMax: 100_000 })
    }).run(recSpinAgent, {
      input: "Move it to the morning flight",
      sessionId: "fresh-summary",
      history: [summary, { role: "user", content: FIRST_REQUEST }, { role: "assistant", content: "Which flight?" }]
    });
    expect(trace.events.filter((event) => event.kind === "context.fresh_start")).toHaveLength(2);
    for (const { messages } of provider.seen) {
      expect(messages.filter((message) => textOf(message) === textOf(summary)).map(({ role }) => role)).toEqual(["user"]);
    }
    expect(provider.seen.at(-1)!.messages.slice(1, 4).map(textOf)).toEqual([
      textOf(summary),
      FIRST_REQUEST,
      "Move it to the morning flight"
    ]);
  });

  it("a fresh start keeps the run's own input when the program wrote it, and names the first request as the goal", async () => {
    const provider = new RecordingSpinningProvider(2);
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8,
      contextManager: new RuntimeContextManager({ thresholds: stuckOnly, windowMax: 100_000 })
    });
    await runtime.run(recSpinAgent, {
      input: "Review the other agent's result.",
      sessionId: "fresh-program-input",
      history: [{ role: "user", content: FIRST_REQUEST }, { role: "assistant", content: "Which flight?" }],
      metadata: { omegaSyntheticTurn: "background-merge" }
    });
    expect(trace.events.filter((event) => event.kind === "context.fresh_start")).toHaveLength(1);
    const texts = provider.seen.at(-1)!.messages.map(textOf);
    expect(texts.slice(1, 3)).toEqual([FIRST_REQUEST, "Review the other agent's result."]);
    // Their rows are written anew, and still say who wrote them.
    const marks = provider.seen.at(-1)!.messages.slice(1, 3).map((message) => message.metadata?.omegaSyntheticTurn);
    expect(marks).toEqual([undefined, "background-merge"]);
    expect(texts.at(-1)).toContain(`[ANCHOR:GOAL] ${FIRST_REQUEST}`);
  });

  it("reseeds a multi-turn fresh start as system, kept user turns in order, then brief last", async () => {
    const provider = new RecordingSpinningProvider(2);
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8,
      contextManager: new RuntimeContextManager({ thresholds: stuckOnly, windowMax: 100_000 })
    });
    await runtime.run(recSpinAgent, {
      input: "Move it to the morning flight",
      sessionId: "goal-reseed-order",
      history: [
        { role: "user", content: FIRST_REQUEST },
        { role: "assistant", content: "Which booking should I change?" }
      ]
    });
    expect(trace.events.filter((event) => event.kind === "context.fresh_start")).toHaveLength(1);
    const postReseed = provider.seen.at(-1)!;
    expect(postReseed.messages[0]?.role).toBe("system");
    const userMessages = postReseed.messages.filter((message) => message.role === "user");
    expect(userMessages).toHaveLength(3);
    expect(textOf(userMessages[0])).toBe(FIRST_REQUEST);
    expect(textOf(userMessages[1])).toBe("Move it to the morning flight");
    expect(textOf(userMessages[2]).startsWith(`[ANCHOR:GOAL] ${FIRST_REQUEST}`)).toBe(true);
    expect(postReseed.messages.at(-1)).toBe(userMessages[2]);
  });

  it.each([
    ["declared read-only", readOnlySpinTool, []],
    ["not declared read-only", spinTool, ['- "spin(q: same)" (2 times)']]
  ] as const)("a fresh start's request with a tool %s: the brief is last and names its finished calls once", async (_, spin, listed) => {
    const provider = new RecordingSpinningProvider(2);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(spin),
      maxTurns: 8,
      contextManager: new RuntimeContextManager({ thresholds: stuckOnly, windowMax: 100_000 })
    });
    await runtime.run(recSpinAgent, {
      input: "Move it to the morning flight",
      sessionId: "goal-reseed-finished-steps",
      history: [
        { role: "user", content: FIRST_REQUEST },
        { role: "assistant", content: "Which booking should I change?" }
      ]
    });
    const { messages } = provider.seen.at(-1)!;
    expect(messages.map(({ role }) => role)).toEqual(["system", "user", "user", "user"]);
    expect(messages.slice(1, 3).map(textOf)).toEqual([FIRST_REQUEST, "Move it to the morning flight"]);
    const brief = textOf(messages.at(-1));
    expect(brief.startsWith(`[ANCHOR:GOAL] ${FIRST_REQUEST}`)).toBe(true);
    expect(brief.includes("[STEPS ALREADY DONE]")).toBe(listed.length > 0);
    expect(messages.map(textOf).join("\n").split("\n").filter((line) => line.includes("spin("))).toEqual(listed);
  });

  it("preserves the multi-turn goal anchor and kept turns across a pending-tool-turn resume", async () => {
    const seen: ModelRequest[] = [];
    let call = 0;
    const provider: ModelProvider = {
      id: "goal-resume-model",
      supports: ["text"] as const,
      async generate(request: ModelRequest): Promise<ModelResponse> {
        seen.push(request);
        call += 1;
        if (call <= 3) {
          return { content: "Spinning.", toolCalls: [{ id: `rspin_${call}`, name: "spin", arguments: { q: "same" } }] };
        }
        return { content: "Resumed and done." };
      }
    };
    const approvedSpinTool = defineTool({
      ...spinTool,
      annotations: { approval: { mode: "always" } }
    });
    const resumeAgent: AgentSpec = { ...spinAgent, id: "goal-resume-agent", model: provider.id };
    const makeRuntime = (resuming: boolean, trace: InMemoryTraceSink) => new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(approvedSpinTool),
      trace,
      maxTurns: 8,
      contextManager: new RuntimeContextManager({
        windowMax: 100_000,
        engageMinTokens: ENGAGE_MIN_TOKENS,
        thresholds: stuckOnly
      }),
      approveTool: () => {
        if (!resuming) throw new Error("WAIT_FOR_APPROVAL");
        return { approved: true };
      }
    });
    const history: Message[] = [
      { role: "user", content: FIRST_REQUEST },
      { role: "assistant", content: LONG_ANSWER }
    ];
    let saved: RuntimePendingToolTurn | undefined;
    await expect(
      makeRuntime(false, new InMemoryTraceSink()).run(
        resumeAgent,
        { input: "Yes, proceed", sessionId: "goal-resume-session", history },
        { onToolApprovalPending: (pending) => { saved = structuredClone(pending); } }
      )
    ).rejects.toThrow("WAIT_FOR_APPROVAL");
    expect(saved).toBeDefined();

    const resumeTrace = new InMemoryTraceSink();
    const resumeStart = seen.length;
    await makeRuntime(true, resumeTrace).run(
      resumeAgent,
      { input: "Yes, proceed", sessionId: "goal-resume-session" },
      { pendingToolTurn: saved! }
    );
    expect(resumeTrace.events.filter((event) => event.kind === "context.fresh_start")).toHaveLength(1);
    const resumedRequests = seen.slice(resumeStart);
    expect(textOf(resumedRequests[0]!.messages[1])).toBe(FIRST_REQUEST);
    expect(resumedRequests[0]!.messages.map(textOf).join("\n")).not.toContain("[ANCHOR:GOAL]");
    const postReseed = resumedRequests.at(-1)!;
    const userTexts = postReseed.messages.filter((message) => message.role === "user").map(textOf);
    expect(userTexts[0]).toBe(FIRST_REQUEST);
    expect(userTexts[1]).toBe("Yes, proceed");
    expect(userTexts[2]?.startsWith(`[ANCHOR:GOAL] ${FIRST_REQUEST}`)).toBe(true);
  });

  it("reseeds a recovered single-shot durable run with system and brief only", async () => {
    const store = new InMemoryDurableRunStore();
    let attemptOneCalls = 0;
    const firstAttemptProvider: ModelProvider = {
      id: "goal-durable-model",
      supports: ["text"] as const,
      async generate(): Promise<ModelResponse> {
        attemptOneCalls += 1;
        if (attemptOneCalls === 1) {
          return { content: "Checking.", toolCalls: [{ id: "d1", name: "spin", arguments: { q: "init" } }] };
        }
        throw new Error("worker crash");
      }
    };
    const durableAgent: AgentSpec = { ...spinAgent, id: "goal-durable-agent", model: firstAttemptProvider.id };
    const firstRuntime = new OmegaRuntime({
      providers: new ProviderRegistry().register(firstAttemptProvider),
      tools: new ToolRegistry().register(readOnlySpinTool),
      maxTurns: 8
    });
    const firstController = new DurableRunController({ runtime: firstRuntime, store });
    const queued = await firstController.submit(durableAgent, {
      input: "Move it to the morning flight",
      sessionId: "goal-durable-session"
    });
    const failed = await firstController.dispatch(queued.id, { workerId: "worker-1" });
    expect(failed.status).toBe("failed");

    // Reset the run to queued while keeping its committed turn checkpoint so the second worker recovers via runs.ts.
    await store.update(queued.id, { status: "queued" });

    const recoveryProvider = new RecordingSpinningProvider(2, durableAgent.model);
    const recoveryTrace = new InMemoryTraceSink();
    const recoveryRuntime = new OmegaRuntime({
      providers: new ProviderRegistry().register(recoveryProvider),
      tools: new ToolRegistry().register(readOnlySpinTool),
      trace: recoveryTrace,
      maxTurns: 8,
      contextManager: new RuntimeContextManager({ thresholds: stuckOnly, windowMax: 100_000 })
    });
    const recoveryController = new DurableRunController({ runtime: recoveryRuntime, store });
    const completed = await recoveryController.dispatch(queued.id, { workerId: "worker-2" });
    expect(completed.status).toBe("succeeded");
    expect(recoveryTrace.events.filter((event) => event.kind === "context.fresh_start")).toHaveLength(1);

    const postReseed = recoveryProvider.seen.at(-1)!;
    const userMessages = postReseed.messages.filter((message) => message.role === "user");
    expect(userMessages).toHaveLength(1);
    expect(textOf(userMessages[0]).startsWith("[ANCHOR:GOAL] Move it to the morning flight")).toBe(true);
    expect(postReseed.messages.map((message) => message.role)).toEqual(["system", "user"]);
    const runId = recoveryTrace.events.find((event) => event.kind === "context.fresh_start")!.runId;

    // Compare reseed messages byte-for-byte against a fresh single-shot run with the same input.
    const baselineProvider = new RecordingSpinningProvider(2, durableAgent.model);
    const baselineRuntime = new OmegaRuntime({
      providers: new ProviderRegistry().register(baselineProvider),
      tools: new ToolRegistry().register(readOnlySpinTool),
      maxTurns: 8,
      contextManager: new RuntimeContextManager({ thresholds: stuckOnly, windowMax: 100_000 })
    });
    const baselineOutput = await baselineRuntime.run(durableAgent, {
      input: "Move it to the morning flight",
      sessionId: "goal-durable-baseline"
    });
    const normalize = (messages: readonly Message[], id: string) =>
      createHash("sha256").update(JSON.stringify(messages).split(id).join("<runId>")).digest("hex");
    expect(normalize(postReseed.messages, runId)).toBe(
      normalize(baselineProvider.seen.at(-1)!.messages, baselineOutput.id)
    );
  });

  it("caps kept fresh-start user turns at 32,000 chars, keeping the first turn and dropping the oldest of the rest", async () => {
    const provider = new RecordingSpinningProvider(2);
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8,
      contextManager: new RuntimeContextManager({ thresholds: stuckOnly, windowMax: 100_000 })
    });
    const turn2 = `OLD-TURN-2 ${"a".repeat(15_000)}`;
    const turn3 = `MID-TURN-3 ${"b".repeat(15_000)}`;
    const turn4 = `NEW-TURN-4 ${"c".repeat(15_000)}`;
    await runtime.run(recSpinAgent, {
      input: turn4,
      sessionId: "goal-cap-drop-oldest",
      history: [
        { role: "user", content: FIRST_REQUEST },
        { role: "assistant", content: "Noted 1." },
        { role: "user", content: turn2 },
        { role: "assistant", content: "Noted 2." },
        { role: "user", content: turn3 },
        { role: "assistant", content: "Noted 3." }
      ]
    });
    expect(trace.events.filter((event) => event.kind === "context.fresh_start")).toHaveLength(1);
    const postReseed = provider.seen.at(-1)!;
    const keptUsers = postReseed.messages
      .filter((message) => message.role === "user" && !textOf(message).startsWith("[ANCHOR:GOAL]"))
      .map(textOf);
    const totalChars = keptUsers.reduce((sum, text) => sum + text.length, 0);
    expect(totalChars).toBeLessThanOrEqual(32_000);
    expect(keptUsers[0]).toBe(FIRST_REQUEST);
    expect(keptUsers).toContain(turn3);
    expect(keptUsers).toContain(turn4);
    expect(keptUsers.join("\n")).not.toContain("OLD-TURN-2");
  });

  it("clips a single oversized kept turn head and tail within the 32,000 char cap", async () => {
    const provider = new RecordingSpinningProvider(2);
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8,
      contextManager: new RuntimeContextManager({ thresholds: stuckOnly, windowMax: 100_000 })
    });
    const oversizedFirst = `HEAD-MARKER ${"x".repeat(40_000)} TAIL-MARKER`;
    await runtime.run(recSpinAgent, {
      input: "Yes, proceed",
      sessionId: "goal-cap-clip-first",
      history: [
        { role: "user", content: oversizedFirst },
        { role: "assistant", content: "Got it." }
      ]
    });
    expect(trace.events.filter((event) => event.kind === "context.fresh_start")).toHaveLength(1);
    const postReseed = provider.seen.at(-1)!;
    const keptUsers = postReseed.messages
      .filter((message) => message.role === "user" && !textOf(message).startsWith("[ANCHOR:GOAL]"))
      .map(textOf);
    const totalChars = keptUsers.reduce((sum, text) => sum + text.length, 0);
    expect(totalChars).toBeLessThanOrEqual(32_000);
    expect(keptUsers[0]).toContain("HEAD-MARKER");
    expect(keptUsers[0]).toContain("[…semantic goal truncated…]");
    expect(keptUsers[0]).toContain("TAIL-MARKER");
  });

  it("quotes the first user turn that holds text when the first one is image-only or parts-only", async () => {
    const multimodalRequest = async (history: Message[], input: string, sessionId: string): Promise<ModelRequest> => {
      const seen: ModelRequest[] = [];
      const provider: ModelProvider = {
        id: "goal-multimodal-model",
        supports: ["text", "image", "file"] as const,
        async generate(request: ModelRequest): Promise<ModelResponse> {
          seen.push(request);
          return { content: "Done." };
        }
      };
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        contextManager: new RuntimeContextManager({ ...NARROW, engageMinTokens: ENGAGE_MIN_TOKENS })
      });
      await runtime.run({ ...chatAgent, id: "goal-multimodal-agent", model: provider.id }, { input, sessionId, history });
      return seen[0]!;
    };

    const imageHistory: Message[] = [
      { role: "user", content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }] },
      { role: "assistant", content: "What about it?" },
      { role: "user", content: "Explain the receipt totals" },
      { role: "assistant", content: LONG_ANSWER }
    ];
    const imageRequest = await multimodalRequest(imageHistory, "Yes, proceed", "goal-image-first");
    expect(textOf(imageRequest.messages[1])).toBe(quoted("Explain the receipt totals"));

    const fileHistory: Message[] = [
      { role: "user", content: [{ type: "file", mimeType: "application/pdf", data: "JVBERi0xLjQ=" }] },
      { role: "assistant", content: "What about it?" },
      { role: "user", content: "Summarize the invoice" },
      { role: "assistant", content: LONG_ANSWER }
    ];
    const fileRequest = await multimodalRequest(fileHistory, "Yes, proceed", "goal-file-first");
    expect(textOf(fileRequest.messages[1])).toBe(quoted("Summarize the invoice"));
  });

  it("guard: a single-shot fresh start sends a golden reseed request", async () => {
    const provider = new RecordingSpinningProvider(2);
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(readOnlySpinTool),
      trace,
      maxTurns: 8,
      contextManager: new RuntimeContextManager({ thresholds: stuckOnly, windowMax: 100_000 })
    });
    const output = await runtime.run(recSpinAgent, {
      input: "Move it to the morning flight",
      sessionId: "goal-golden-reseed"
    });
    expect(trace.events.filter((event) => event.kind === "context.fresh_start")).toHaveLength(1);
    const postReseed = provider.seen.at(-1)!;
    expect(postReseed.messages.map((message) => message.role)).toEqual(["system", "user"]);
    const tools = postReseed.tools.map(({ metadata: _declaredReadOnly, ...tool }) => tool); // the digest has no annotations
    expect(normalizedRequestDigest({ ...postReseed, tools }, output.id)).toBe(GOLDEN_SINGLE_SHOT_RESEED);
  });
});

const GOLDEN_SINGLE_SHOT_RESEED = "7d67fb88d42bad2ab79161dcf36153b2e0ee01e918aa2498fadcd658baa62021";

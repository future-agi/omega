import { describe, expect, it } from "vitest";
import {
  ContextAdmissionGate,
  GoalStack,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  RuntimeContextManager,
  RuntimeCuriosity,
  RuntimeForaging,
  RuntimeToolSkill,
  SkillRegistry,
  ToolRegistry,
  createEmbodiedToolLoop,
  defineSkill,
  defineTool,
  type WebSearchPort,
  type AgentSpec,
  type ContentPart,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type MonitorThresholds
} from "./index.js";
import { createEmbodimentProfile } from "./embodiment-profile.js";

/**
 * Proves the OmegaRuntime <-> RuntimeContextManager wiring ACTUATES (not just compiles):
 *   - `context.assembled` / `context.reviewed` fire every turn when a manager is supplied;
 *   - the metacognitive monitor's stuck/fixation rule fires a real `context.fresh_start` that
 *     RESEEDS the transcript mid-run;
 *   - the `maxFreshStarts` cap flips a further stuck signal to a run-halting `context.escalated`;
 *   - with NO manager configured, ZERO context.* events fire (default-OFF byte-identical).
 *
 * These are the "named-not-called" guard: a dormant organ would leave the trace empty.
 */

/** Calls the SAME tool with the SAME args for `spinTurns` turns, then finishes (no tool). */
class SpinningProvider implements ModelProvider {
  readonly id = "spin-model";
  readonly supports = ["text"] as const;
  private turn = 0;
  constructor(private readonly spinTurns: number) {}

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn <= this.spinTurns) {
      return {
        content: "Spinning.",
        // Same name + same args every turn → the stuck/fixation signature is stable.
        // Unique id per call so a journal (if any) would not replay.
        toolCalls: [{ id: `spin_${this.turn}`, name: "spin", arguments: { q: "same" } }]
      };
    }
    return { content: "Done." };
  }
}

/** Always spins — never voluntarily finishes; the run only ends via escalate or maxTurns. */
class AlwaysSpinningProvider implements ModelProvider {
  readonly id = "always-spin-model";
  readonly supports = ["text"] as const;
  private turn = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.toolChoice === "none") {
      return { content: "Done." };
    }
    this.turn += 1;
    return {
      content: "Spinning.",
      toolCalls: [{ id: `spin_${this.turn}`, name: "spin", arguments: { q: "same" } }]
    };
  }
}

/** Records every request's `messages` (to inspect the SENT context) while spinning N turns. */
class RecordingSpinningProvider implements ModelProvider {
  readonly id = "recording-spin-model";
  readonly supports = ["text"] as const;
  readonly seen: Message[][] = [];
  private turn = 0;
  // `pad` grows each turn's assistant content so a transcript is realistically large — needed for
  // the compaction-adoption test, since compaction is adopted only when it actually shrinks TOKENS
  // (folding a few tiny messages into a summary + pointer block would grow, not shrink). Default ""
  // keeps every other spin test byte-identical.
  constructor(private readonly spinTurns: number, private readonly pad = "") {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.seen.push(request.messages);
    this.turn += 1;
    if (this.turn <= this.spinTurns) {
      return {
        content: "Spinning." + this.pad,
        toolCalls: [{ id: `spin_${this.turn}`, name: "spin", arguments: { q: "same" } }]
      };
    }
    return { content: "Done." };
  }
}

/** Records a multimodal request so goal projection and provider transport can be asserted together. */
class RecordingVisionProvider implements ModelProvider {
  readonly id = "recording-vision-model";
  readonly supports = ["text", "image"] as const;
  readonly seen: Message[][] = [];

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.seen.push(request.messages);
    return { content: "Done." };
  }
}

const spinTool = defineTool({
  name: "spin",
  description: "A no-op tool the model fixates on.",
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
  async execute() {
    // Identical result every call → no NEW progress (isolates the stuck rule from the stall rule).
    return { ok: true, value: "constant" };
  }
});

const spinAgent: AgentSpec = {
  id: "spin-agent",
  name: "Spin Agent",
  instructions: "Solve the task.",
  model: "spin-model",
  tools: ["spin"],
  sandbox: { mode: "none" }
};

/** Thresholds that ISOLATE the stuck rule: budget/consolidate/stall are pushed out of range. */
function stuckOnlyThresholds(maxFreshStarts: number): MonitorThresholds {
  return {
    compactAtTokenFraction: 0.99, // budget rule effectively off
    consolidateAtEpisodicPressure: 1_000_000, // consolidate off
    stuckRepeatCount: 2, // fire after the 2nd identical turn
    stallTurns: 1_000_000, // stall off
    maxFreshStarts
  };
}

describe("runtime <-> context-manager wiring (actuation)", () => {
  it("keeps provider media intact while projecting a bounded semantic goal anchor", async () => {
    const provider = new RecordingVisionProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      // The long answer pushes the first message out of view, so the request quotes it.
      contextManager: new RuntimeContextManager({ windowMax: 4_000, keepRecent: 1 })
    });
    const binarySentinel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    const urlSentinel = "https://media.example.test/private-diagram.png";
    const metadataSentinel = "private-image-metadata";
    const goalText = "Explain the relationship shown in this diagram.";
    const multimodalInput: ContentPart[] = [
      { type: "text", text: goalText },
      {
        type: "image",
        mimeType: "image/png",
        data: binarySentinel,
        url: urlSentinel,
        metadata: { note: metadataSentinel }
      }
    ];

    await runtime.run(
      {
        ...spinAgent,
        model: provider.id,
        tools: [],
        modalities: ["text", "image"]
      },
      { input: multimodalInput, sessionId: "multimodal-goal-1" }
    );
    await runtime.run(
      { ...spinAgent, model: provider.id, tools: [], modalities: ["text", "image"] },
      {
        input: "Go on.",
        sessionId: "multimodal-goal-2",
        history: [{ role: "user", content: multimodalInput }, { role: "assistant", content: "It shows a flow. ".repeat(2_000) }]
      }
    );

    const requestMessages = provider.seen[0]!;
    const userMessage = requestMessages.find((message) => message.role === "user");
    expect(userMessage?.content).toEqual(multimodalInput);

    const goalAnchor = provider.seen[1]!.find(
      (message) =>
        message.role === "user" &&
        typeof message.content === "string" &&
        message.content.startsWith("[ANCHOR:GOAL]")
    );
    expect(goalAnchor?.content).toContain(goalText);
    expect(goalAnchor?.content).toContain(JSON.stringify('[image mime="image/png" source=embedded+url]').slice(1, -1));
    for (const secret of [binarySentinel, urlSentinel, metadataSentinel]) {
      expect(goalAnchor?.content).not.toContain(secret);
    }
  });

  it("uses transcribed audio text for the semantic goal anchor", async () => {
    const provider = new RecordingSpinningProvider(0);
    const transcript = "Summarize the spoken request and identify its main constraint.";
    const binarySentinel = "UklGRiQAAABXQVZFZm10IBAAAAABAAEA";
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      speechProvider: {
        id: "goal-transcription-speech",
        supports: ["audio", "text"],
        async transcribe() {
          return { text: transcript };
        },
        async synthesize() {
          return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
        }
      },
      contextManager: new RuntimeContextManager({ windowMax: 1_000, keepRecent: 1 })
    });

    await runtime.run(
      { ...spinAgent, model: provider.id, tools: [] },
      {
        input: [{ type: "audio", mimeType: "audio/wav", data: binarySentinel }],
        sessionId: "transcribed-goal-1"
      }
    );

    const requestMessages = provider.seen[0]!;
    const userMessage = requestMessages.find((message) => message.role === "user");
    expect(userMessage?.content).toEqual([{ type: "text", text: transcript }]);
    // The next answer pushes the spoken request out of view, so the request after it quotes the transcript.
    await runtime.run(
      { ...spinAgent, model: provider.id, tools: [] },
      { input: "Go on.", sessionId: "transcribed-goal-2", history: [userMessage!, { role: "assistant", content: "Noted. ".repeat(2_000) }] }
    );
    const goalAnchor = provider.seen[1]!.find(
      (message) =>
        message.role === "user" &&
        typeof message.content === "string" &&
        message.content.startsWith("[ANCHOR:GOAL]")
    );
    expect(goalAnchor?.content).toContain(transcript);
    expect(goalAnchor?.content).not.toContain("[audio");
    expect(goalAnchor?.content).not.toContain(binarySentinel);
  });

  it("keeps automatically recalled memory in the provider request with the default context manager", async () => {
    const memory = new InMemoryMemoryStore();
    const key = "continuity-key-a1b2c3d4e5"; // gitleaks:allow - memory recall fixture
    const nonce = "context-manager-nonce-9182736450";
    await memory.put({
      scope: "workspace",
      workspaceId: "memory-project",
      agentId: "spin-agent",
      content: `${key} maps to ${nonce}`,
      tags: ["continuity"],
      importance: 0.95
    });
    const provider = new RecordingSpinningProvider(0);
    const skillInstruction = "Apply the continuity skill before answering.";
    const skills = new SkillRegistry().register(defineSkill({
      name: "continuity",
      version: "1.0.0",
      description: "Use recalled continuity facts.",
      instructions: skillInstruction,
    }));
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      memory,
      skills,
      contextManager: new RuntimeContextManager({ windowMax: 100_000 })
    });

    await runtime.run(
      {
        ...spinAgent,
        model: "recording-spin-model",
        tools: [],
        skills: ["continuity"],
        memory: { enabled: true, scopes: ["workspace"], topK: 4 }
      },
      { input: key, sessionId: "memory-session", workspaceId: "memory-project" }
    );

    const systemMessages = provider.seen[0]!.filter((message) => message.role === "system");
    expect(systemMessages).toHaveLength(1);
    expect(systemMessages[0]?.content).toContain(spinAgent.instructions);
    expect(systemMessages[0]?.content).toContain(skillInstruction);
    expect(systemMessages[0]?.content).toContain("Relevant memory");
    expect(systemMessages[0]?.content).toContain(nonce);
  });

  it("fires a real fresh-start that reseeds the run when the agent fixates on one tool", async () => {
    const trace = new InMemoryTraceSink();
    const contextManager = new RuntimeContextManager({
      thresholds: stuckOnlyThresholds(3),
      windowMax: 100_000
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SpinningProvider(2)),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8,
      contextManager
    });

    const output = await runtime.run(spinAgent, { input: "do the thing", sessionId: "spin-1" });

    const kinds = trace.events.map((e) => e.kind);
    // Assembly + review ran on multiple turns (not a single dormant call).
    expect(kinds.filter((k) => k === "context.assembled").length).toBeGreaterThanOrEqual(2);
    expect(kinds.filter((k) => k === "context.reviewed").length).toBeGreaterThanOrEqual(2);
    // The stuck rule fired exactly one fresh-start, recorded as attempt 1.
    const freshStarts = trace.events.filter((e) => e.kind === "context.fresh_start");
    expect(freshStarts.length).toBe(1);
    expect(freshStarts[0]?.data?.["attempt"]).toBe(1);
    // The manager's own counter agrees (the reseed actually happened).
    expect(contextManager.freshStartsUsed).toBe(1);
    // The run terminated normally (did not hang or escalate).
    expect(output.content).toBeTypeOf("string");
    expect(kinds).not.toContain("context.escalated");
  });

  it("escalates (and halts the run) once maxFreshStarts is exhausted", async () => {
    const trace = new InMemoryTraceSink();
    const contextManager = new RuntimeContextManager({
      thresholds: stuckOnlyThresholds(1), // allow exactly ONE fresh-start
      windowMax: 100_000
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new AlwaysSpinningProvider()),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 12, // safety bound; the run should END via escalate well before this
      contextManager
    });

    await runtime.run({ ...spinAgent, model: "always-spin-model" }, { input: "do the thing", sessionId: "spin-2" });

    const kinds = trace.events.map((e) => e.kind);
    expect(trace.events.filter((e) => e.kind === "context.fresh_start").length).toBe(1);
    expect(trace.events.filter((e) => e.kind === "context.escalated").length).toBe(1);
    expect(contextManager.freshStartsUsed).toBe(1);
    // The escalate broke the loop BEFORE exhausting maxTurns (no 12th assembled event).
    expect(kinds.filter((k) => k === "context.assembled").length).toBeLessThan(12);
  });

  it("compacts the persistent transcript mid-run when a transcriptSummarizer is configured (organized compaction)", async () => {
    // Thresholds that ISOLATE the budget rule: tiny compact fraction fires Rule 1; stuck/stall/consolidate off.
    const compactOnly: MonitorThresholds = {
      compactAtTokenFraction: 0.0001, // budget rule fires as soon as there is any transcript
      consolidateAtEpisodicPressure: 1_000_000,
      stuckRepeatCount: 1_000_000,
      stallTurns: 1_000_000,
      maxFreshStarts: 0
    };
    const trace = new InMemoryTraceSink();
    let summarizeCalls = 0;
    const contextManager = new RuntimeContextManager({
      thresholds: compactOnly,
      windowMax: 100_000,
      compactionKeepRecent: 2,
      transcriptSummarizer: async () => {
        summarizeCalls += 1;
        return "PROGRESS: spun the spin tool repeatedly; result constant; next try a different approach.";
      }
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SpinningProvider(5)),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8,
      contextManager
    });

    // Earlier turns large enough that the first fold pays for the summary's untrusted-data fence header.
    const history: Message[] = [{ role: "user", content: `earlier request ${"e".repeat(400)}` }, { role: "assistant", content: `earlier answer ${"f".repeat(400)}` }];
    await runtime.run(spinAgent, { input: "do the thing", history, sessionId: "compact-1" });

    const compactions = trace.events.filter((e) => e.kind === "context.compacted");
    // The consumer branch in runtime.ts actually rewrote the persistent transcript.
    expect(compactions.length).toBeGreaterThanOrEqual(1);
    // Every recorded compaction SHRANK the transcript (organized, not unbounded growth) —
    // in messages AND in estimated tokens (size telemetry unified onto the runtime trace).
    for (const c of compactions) {
      expect(Number(c.data?.["messagesAfter"])).toBeLessThan(Number(c.data?.["messagesBefore"]));
      expect(Number(c.data?.["estTokensAfter"])).toBeLessThan(Number(c.data?.["estTokensBefore"]));
      expect(Number(c.data?.["estTokensBefore"])).toBeGreaterThan(0);
    }
    // The injected summarizer actually drove the progress summary.
    expect(summarizeCalls).toBeGreaterThanOrEqual(1);
    // Budget rule wins the ladder → no fresh-start / escalate fired.
    expect(trace.events.map((e) => e.kind)).not.toContain("context.fresh_start");
  });

  it("Stage-1 episodic wiring: buffers real tool outcomes and fires consolidate THROUGH the runtime", async () => {
    // Thresholds that ISOLATE Rule 2: consolidate fires once 3 episodes are buffered.
    const consolidateOnly: MonitorThresholds = {
      compactAtTokenFraction: 0.99,
      consolidateAtEpisodicPressure: 3,
      stuckRepeatCount: 1_000_000,
      stallTurns: 1_000_000,
      maxFreshStarts: 0
    };
    const trace = new InMemoryTraceSink();
    const seenEpisodes: { id: string; content: string }[][] = [];
    const contextManager = new RuntimeContextManager({
      thresholds: consolidateOnly,
      windowMax: 100_000,
      episodicConsolidation: {}, // the Stage-1 opt-in (defaults: 64 episodes, 2000 chars each)
      executorHandles: {
        embodiment: {
          consolidateIfDue: async () => ({
            snapshotId: "snap-wiring",
            promotedSemanticCount: 1,
            demotedEpisodicCount: 0
          })
        },
        distiller: {
          id: "wiring-spy-distiller",
          distill: async (episodes: { id: string; content: string }[]) => {
            seenEpisodes.push(episodes);
            return [{ lesson: "distilled", sourceIds: episodes.map((e) => e.id), importance: 0.5 }];
          }
        }
      }
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SpinningProvider(5)),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8,
      contextManager
    });

    await runtime.run(spinAgent, { input: "do the thing", sessionId: "consolidate-wiring-1" });

    // The runtime fed its live episodic buffer into reviewTurn and Rule 2 actually fired.
    const consolidations = trace.events.filter((e) => e.kind === "context.consolidated");
    expect(consolidations.length).toBeGreaterThanOrEqual(1);
    expect(consolidations[0]?.data?.["consolidated"]).toBe(true);
    expect(Number(consolidations[0]?.data?.["lessons"])).toBeGreaterThanOrEqual(1);
    // The distiller received REAL buffered episodes (this run's tool outcomes), not [].
    expect(seenEpisodes.length).toBeGreaterThanOrEqual(1);
    expect(seenEpisodes[0]!.length).toBeGreaterThanOrEqual(3);
    expect(seenEpisodes[0]![0]!.content).toContain("constant"); // the spin tool's actual result
    // The buffer clears after consolidation: the trace's episode count never exceeds the cap
    // (drop-oldest) and consolidation is not refiring on every subsequent turn with stale pressure.
    const perEvent = consolidations.map((c) => Number(c.data?.["episodes"]));
    for (const n of perEvent) expect(n).toBeLessThanOrEqual(64);
  });

  it("Stage-1 DEFAULT-OFF: without episodicConsolidation the consolidate rule stays unreachable", async () => {
    const consolidateOnly: MonitorThresholds = {
      compactAtTokenFraction: 0.99,
      consolidateAtEpisodicPressure: 3, // WOULD fire if pressure were wired
      stuckRepeatCount: 1_000_000,
      stallTurns: 1_000_000,
      maxFreshStarts: 0
    };
    const trace = new InMemoryTraceSink();
    const contextManager = new RuntimeContextManager({
      thresholds: consolidateOnly,
      windowMax: 100_000
      // NO episodicConsolidation → the runtime must pass neither pressure nor episodes.
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SpinningProvider(5)),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8,
      contextManager
    });

    await runtime.run(spinAgent, { input: "do the thing", sessionId: "consolidate-wiring-2" });

    expect(trace.events.filter((e) => e.kind === "context.consolidated").length).toBe(0);
  });

  it("transient hints are measured into the review-side budget (transientTokens traced > 0)", async () => {
    // maxTurns 3 ⇒ the deterministic [BUDGET] warning appends from turn 1 on — a transient
    // system message invisible to the persistent transcript. The review trace must carry it.
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SpinningProvider(2)),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 3,
      contextManager: new RuntimeContextManager({
        thresholds: stuckOnlyThresholds(3),
        windowMax: 100_000
      })
    });

    await runtime.run(spinAgent, { input: "do the thing", sessionId: "transient-1" });

    const reviewed = trace.events.filter((e) => e.kind === "context.reviewed");
    expect(reviewed.length).toBeGreaterThanOrEqual(2);
    // Static overhead (tool schemas only — instructions already live in the counted
    // transcript) is nonzero on every reviewed turn because the agent registers a tool.
    for (const r of reviewed) {
      expect(Number(r.data?.["overheadTokens"])).toBeGreaterThan(0);
    }
    // At least one turn carried the [BUDGET] warning as a measured transient.
    expect(reviewed.some((r) => Number(r.data?.["transientTokens"]) > 0)).toBe(true);
  });

  it("Stage-2 goal stack: the model pushes/pops via omega_subgoal and the [GOAL STACK] block tracks it", async () => {
    // Scripted model: t1 pushes a subgoal, t2 records progress, t3 pops it, t4 finishes.
    class SubgoalDrivenProvider implements ModelProvider {
      readonly id = "subgoal-model";
      readonly supports = ["text"] as const;
      readonly seen: Message[][] = [];
      readonly offeredSubgoalTool: boolean[] = [];
      private turn = 0;
      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.seen.push(request.messages);
        this.offeredSubgoalTool.push((request.tools ?? []).some((t) => t.name === "omega_subgoal"));
        this.turn += 1;
        if (this.turn === 1) {
          return { content: "Committing.", toolCalls: [{ id: "sg1", name: "omega_subgoal", arguments: { action: "push", goal: "Reproduce the failing test" } }] };
        }
        if (this.turn === 2) {
          return { content: "Progress.", toolCalls: [{ id: "sg2", name: "omega_subgoal", arguments: { action: "progress", note: "repro established" } }] };
        }
        if (this.turn === 3) {
          return { content: "Closing.", toolCalls: [{ id: "sg3", name: "omega_subgoal", arguments: { action: "pop", status: "done", note: "verified" } }] };
        }
        return { content: "Done." };
      }
    }
    const provider = new SubgoalDrivenProvider();
    const goalStack = new GoalStack();
    const contextManager = new RuntimeContextManager({
      thresholds: stuckOnlyThresholds(3),
      windowMax: 100_000,
      goalStack
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(spinTool),
      trace: new InMemoryTraceSink(),
      maxTurns: 6,
      contextManager
    });

    await runtime.run(
      { ...spinAgent, model: "subgoal-model" },
      { input: "fix the bug", sessionId: "goal-stack-1" }
    );

    // The reserved tool was offered every turn (manager carries a stack).
    expect(provider.offeredSubgoalTool.every(Boolean)).toBe(true);
    // Turn 2's request (after the push) carries the rendered [GOAL STACK] block with the subgoal.
    const turn2Text = provider.seen[1]!.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    expect(turn2Text).toContain("[GOAL STACK — 1 open]");
    expect(turn2Text).toContain("Reproduce the failing test");
    // Turn 4's request (after the pop) carries NO goal-stack block (stack empty again).
    const turn4Text = provider.seen[3]!.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    expect(turn4Text).not.toContain("[GOAL STACK");
    // The stack itself closed the frame as done with the note recorded.
    expect(goalStack.depth()).toBe(0);
    const closed = goalStack.closedFrames();
    expect(closed.length).toBe(1);
    expect(closed[0]?.status).toBe("done");
    expect(closed[0]?.note).toBe("verified");
    expect(closed[0]?.lastProgressTurn).toBeGreaterThanOrEqual(closed[0]!.openedTurn);
  });

  it("Stage-2 DEFAULT-OFF: without a goalStack the omega_subgoal tool is never offered", async () => {
    class ToolListRecordingProvider implements ModelProvider {
      readonly id = "toollist-model";
      readonly supports = ["text"] as const;
      readonly offered: string[][] = [];
      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.offered.push((request.tools ?? []).map((t) => t.name));
        return { content: "Done." };
      }
    }
    const provider = new ToolListRecordingProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(spinTool),
      trace: new InMemoryTraceSink(),
      maxTurns: 2,
      contextManager: new RuntimeContextManager({
        thresholds: stuckOnlyThresholds(3),
        windowMax: 100_000
        // no goalStack
      })
    });
    await runtime.run(
      { ...spinAgent, model: "toollist-model" },
      { input: "fix the bug", sessionId: "goal-stack-2" }
    );
    expect(provider.offered.flat()).not.toContain("omega_subgoal");
    expect(provider.offered.flat()).not.toContain("omega_expand");
  });

  it("Stage-2.5 admission gate: large tool output is pointered in the transcript and omega_expand recalls the stored body", async () => {
    const bigBody = "HEAD_MARKER " + "b".repeat(30_000) + " TAIL_MARKER";
    const bigTool = defineTool({
      name: "big_dump",
      description: "Returns a very large output.",
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
      async execute() {
        return bigBody;
      }
    });
    // Scripted model: t1 calls the big tool, t2 expands the pointer, t3 finishes.
    class ExpandDrivenProvider implements ModelProvider {
      readonly id = "admit-model";
      readonly supports = ["text"] as const;
      readonly seen: Message[][] = [];
      readonly offeredExpandTool: boolean[] = [];
      private turn = 0;
      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.seen.push(request.messages);
        this.offeredExpandTool.push((request.tools ?? []).some((t) => t.name === "omega_expand"));
        this.turn += 1;
        if (this.turn === 1) {
          return { content: "Dumping.", toolCalls: [{ id: "bd1", name: "big_dump", arguments: { q: "all" } }] };
        }
        if (this.turn === 2) {
          // The pointer id is deterministic: first stored output of the gate instance.
          return { content: "Need the middle.", toolCalls: [{ id: "ex1", name: "omega_expand", arguments: { id: "x1" } }] };
        }
        return { content: "Done." };
      }
    }
    const provider = new ExpandDrivenProvider();
    const gate = new ContextAdmissionGate({ admitFullMaxChars: 4_000, headChars: 400, tailChars: 200 });
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(bigTool),
      trace,
      maxTurns: 5,
      contextManager: new RuntimeContextManager({
        thresholds: stuckOnlyThresholds(3),
        windowMax: 1_000_000,
        admissionGate: gate
      })
    });

    const untouchedResults: number[] = [];
    const observedToolResults: string[] = [];
    await runtime.run(
      { ...spinAgent, name: "Admit Agent", tools: ["big_dump"], model: "admit-model" },
      { input: "dump it", sessionId: "admission-1" },
      {
        onToolResult: (result) => {
          observedToolResults.push(result.name);
          // The STRUCTURED ToolResult stays un-rewritten — only the transcript message is gated.
          if (result.name === "big_dump") untouchedResults.push(String(result.content).length);
        }
      }
    );

    // The reserved recall tool was offered every turn (manager carries a gate).
    expect(provider.offeredExpandTool.every(Boolean)).toBe(true);
    // Turn 2's request carries the POINTER, not the full body: marker + head + tail, far smaller.
    const turn2ToolMsg = provider.seen[1]!.find((m) => m.role === "tool" && m.name === "big_dump");
    expect(turn2ToolMsg).toBeDefined();
    const turn2Content = String(turn2ToolMsg!.content);
    expect(turn2Content).toContain("[STORED OUTPUT x1");
    expect(turn2Content).toContain("HEAD_MARKER");
    expect(turn2Content).toContain("TAIL_MARKER");
    expect(turn2Content).toContain("chars elided");
    expect(turn2Content.length).toBeLessThan(bigBody.length / 10);
    // Turn 3's request carries the EXPANDED full body as the omega_expand tool result.
    const turn3ExpandMsg = provider.seen[2]!.find((m) => m.role === "tool" && m.name === "omega_expand");
    expect(turn3ExpandMsg).toBeDefined();
    expect(String(turn3ExpandMsg!.content)).toContain("b".repeat(1_000));
    expect(String(turn3ExpandMsg!.content).length).toBeGreaterThan(30_000);
    // The structured result the adapters consume was never rewritten.
    expect(untouchedResults).toEqual([bigBody.length]);
    expect(observedToolResults).toEqual(["big_dump", "omega_expand"]);
    // The trace records the admission honestly.
    const admittedEvents = trace.events.filter((e) => e.kind === "context.admitted");
    expect(admittedEvents.length).toBe(1);
    expect(admittedEvents[0]?.data["mode"]).toBe("pointer");
    expect(admittedEvents[0]?.data["id"]).toBe("x1");
    expect(Number(admittedEvents[0]?.data["rawChars"])).toBeGreaterThan(30_000);
  });

  it("Stage-2.5 keeps browser controls and visible table rows through media delivery and omega_expand", async () => {
    const selector = "#publish-changes";
    const tableNeedle = "ORDER-1001-GROUNDED";
    const screenshotTextNeedle = "SCREENSHOT_BASE64_MUST_NOT_ENTER_TEXT";
    const browserResult = {
      protocol: "omega-browser-tool-result/v0",
      providerId: "playwright",
      action: "snapshot",
      url: "https://fixture.test/settings",
      title: "Settings",
      textPreview: "t".repeat(27_000),
      interactiveControls: {
        items: [{ selector, label: "Publish changes", role: "button", visible: true, disabled: false }],
        total: 75,
        truncated: true
      },
      visibleTables: {
        items: [{
          kind: "table",
          label: "Orders report",
          headers: [["Order", "Customer", "Status"]],
          rows: [[tableNeedle, "Ada", "Paid"], ["1002", "Grace", "Pending"]],
          totalHeaderRows: 1,
          totalRows: 2,
          totalColumns: 3,
          headersTruncated: false,
          rowsTruncated: false,
          columnsTruncated: false,
          cellTextTruncated: false
        }],
        total: 1,
        truncated: false
      },
      htmlPreview: `<html>${"h".repeat(45_000)}</html>`,
      screenshot: `${screenshotTextNeedle}:${"s".repeat(4_000)}`,
      screenshotMimeType: "image/png",
      screenshotBytes: 3_000,
      evidence: {
        textBytes: 27_000,
        htmlBytes: 45_013,
        interactiveControlCount: 75,
        interactiveControlsTruncated: true,
        visibleTableCount: 1,
        visibleTablesTruncated: false
      }
    };
    const browserTool = defineTool({
      name: "browser_snapshot",
      description: "Returns a large browser snapshot with separate screenshot media.",
      inputSchema: { type: "object", properties: {} },
      async execute(_input, context) {
        context.emitMedia?.([{ type: "image", mimeType: "image/png", data: "SEPARATE_IMAGE_BYTES" }]);
        return browserResult;
      }
    });
    class BrowserRecordingProvider implements ModelProvider {
      readonly id = "browser-admission-model";
      readonly supports = ["text", "image"] as const;
      readonly toolResultMedia = ["image"] as const;
      readonly seen: Message[][] = [];
      private turn = 0;
      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.seen.push(request.messages);
        this.turn += 1;
        if (this.turn === 1) {
          return { content: "Inspecting.", toolCalls: [{ id: "bs1", name: "browser_snapshot", arguments: {} }] };
        }
        if (this.turn === 2) {
          return { content: "Expanding.", toolCalls: [{ id: "be1", name: "omega_expand", arguments: { id: "x1" } }] };
        }
        return { content: "Done." };
      }
    }

    const provider = new BrowserRecordingProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(browserTool),
      maxTurns: 4,
      contextManager: new RuntimeContextManager({
        thresholds: stuckOnlyThresholds(3),
        windowMax: 1_000_000,
        admissionGate: new ContextAdmissionGate()
      })
    });
    await runtime.run(
      { ...spinAgent, name: "Browser Admit Agent", tools: ["browser_snapshot"], model: provider.id },
      { input: "inspect settings", sessionId: "browser-admission-1" }
    );

    const toolMessage = provider.seen[1]!.find((message) => message.role === "tool" && message.name === "browser_snapshot");
    expect(toolMessage).toBeDefined();
    expect(Array.isArray(toolMessage!.content)).toBe(true);
    if (!Array.isArray(toolMessage!.content)) throw new Error("expected a media-bearing browser tool message");
    const textPart = toolMessage!.content.find((part) => part.type === "text");
    const imagePart = toolMessage!.content.find((part) => part.type === "image");
    expect(textPart?.type).toBe("text");
    if (textPart?.type !== "text") throw new Error("expected browser text descriptor");
    expect(textPart.text).toContain("[BROWSER GROUNDING]");
    expect(textPart.text).toContain(selector);
    expect(textPart.text).toContain("Publish changes");
    expect(textPart.text).toContain(tableNeedle);
    expect(textPart.text.indexOf(tableNeedle)).toBeLessThan(textPart.text.indexOf("[BROWSER BODY]"));
    expect(textPart.text).not.toContain(screenshotTextNeedle);
    expect(textPart.text.length).toBeLessThan(12_000);
    expect(imagePart).toMatchObject({ type: "image", mimeType: "image/png", data: "SEPARATE_IMAGE_BYTES" });

    const expandMessage = provider.seen[2]!.find((message) => message.role === "tool" && message.name === "omega_expand");
    expect(expandMessage).toBeDefined();
    const expandContent = String(expandMessage!.content);
    expect(expandContent).toContain("[BROWSER GROUNDING]");
    expect(expandContent).toContain(selector);
    expect(expandContent).toContain(tableNeedle);
    expect(expandContent).not.toContain(screenshotTextNeedle);
  });

  it("Stage-2.5 DEFAULT-OFF: without an admissionGate large output stays verbatim and omega_expand is never offered", async () => {
    const bigBody = "y".repeat(20_000);
    const bigTool = defineTool({
      name: "big_dump",
      description: "Returns a very large output.",
      inputSchema: { type: "object", properties: {} },
      async execute() {
        return bigBody;
      }
    });
    class OneDumpProvider implements ModelProvider {
      readonly id = "nogate-model";
      readonly supports = ["text"] as const;
      readonly seen: Message[][] = [];
      readonly offered: string[][] = [];
      private turn = 0;
      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.seen.push(request.messages);
        this.offered.push((request.tools ?? []).map((t) => t.name));
        this.turn += 1;
        if (this.turn === 1) {
          return { content: "Dumping.", toolCalls: [{ id: "bd1", name: "big_dump", arguments: {} }] };
        }
        return { content: "Done." };
      }
    }
    const provider = new OneDumpProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(bigTool),
      trace: new InMemoryTraceSink(),
      maxTurns: 3,
      contextManager: new RuntimeContextManager({
        thresholds: stuckOnlyThresholds(3),
        windowMax: 1_000_000
        // no admissionGate
      })
    });
    await runtime.run(
      { ...spinAgent, name: "No Gate Agent", tools: ["big_dump"], model: "nogate-model" },
      { input: "dump it", sessionId: "admission-off-1" }
    );
    expect(provider.offered.flat()).not.toContain("omega_expand");
    const toolMsg = provider.seen[1]!.find((m) => m.role === "tool" && m.name === "big_dump");
    expect(String(toolMsg!.content)).not.toContain("[STORED OUTPUT");
    expect(String(toolMsg!.content).length).toBeGreaterThan(20_000);
  });

  it("does NOT compact the transcript when no transcriptSummarizer is configured (compact stays a no-op)", async () => {
    const compactOnly: MonitorThresholds = {
      compactAtTokenFraction: 0.0001,
      consolidateAtEpisodicPressure: 1_000_000,
      stuckRepeatCount: 1_000_000,
      stallTurns: 1_000_000,
      maxFreshStarts: 0
    };
    const trace = new InMemoryTraceSink();
    const contextManager = new RuntimeContextManager({
      thresholds: compactOnly,
      windowMax: 100_000
      // no transcriptSummarizer → "compact" decision is decided but never rewrites messages
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SpinningProvider(5)),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8,
      contextManager
    });

    await runtime.run(spinAgent, { input: "do the thing", sessionId: "compact-off" });

    const kinds = trace.events.map((e) => e.kind);
    // The monitor still REVIEWED (and decided compact), but no rewrite event ever fired.
    expect(kinds).toContain("context.reviewed");
    expect(kinds).not.toContain("context.compacted");
  });

  it("threads recalled durable-memory pointers from the context pack into the compacted PROGRESS SUMMARY (caveat a, end-to-end)", async () => {
    // Proves the PRODUCTION wiring: runtime.ts builds `recalledMemoryPointers` from the run's
    // initial context pack and supplies them to reviewTurn → buildCompactedMessages → the summary.
    const memory = new InMemoryMemoryStore();
    await memory.put({
      scope: "agent",
      agentId: "spin-agent",
      kind: "semantic",
      content: "the thing lives in /etc/widget.conf and is verified by reading it",
      tags: ["thing"],
      importance: 0.95
    });
    const compactOnly: MonitorThresholds = {
      compactAtTokenFraction: 0.0001, // budget rule fires as soon as there is any transcript
      consolidateAtEpisodicPressure: 1_000_000,
      stuckRepeatCount: 1_000_000,
      stallTurns: 1_000_000,
      maxFreshStarts: 0
    };
    const trace = new InMemoryTraceSink();
    // Large per-turn content so the accumulated transcript genuinely SHRINKS when folded into the
    // short summary + pointer block (compaction now adopts on token-shrink, not message-count-drop).
    const provider = new RecordingSpinningProvider(5, " ".padEnd(4000, "detail "));
    const contextManager = new RuntimeContextManager({
      thresholds: compactOnly,
      windowMax: 100_000,
      compactionKeepRecent: 2,
      transcriptSummarizer: async () => "PROGRESS: explored; result constant; try a new approach."
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(spinTool),
      memory,
      trace,
      maxTurns: 8,
      contextManager
    });

    const memAgent: AgentSpec = {
      ...spinAgent,
      model: "recording-spin-model",
      memory: { enabled: true, scopes: ["agent"], topK: 5 }
    };
    const output = await runtime.run(memAgent, { input: "do the thing", sessionId: "ptr-1" });

    // Precondition: the durable memory was actually recalled for this run.
    expect(output.memoriesRecalled?.length ?? 0).toBeGreaterThan(0);
    // A compaction actually rewrote the persistent transcript.
    expect(trace.events.some((e) => e.kind === "context.compacted")).toBe(true);
    // The compacted transcript SENT to the model carries the DURABLE MEMORY pointer block with a
    // `mem:` citation — i.e. runtime.ts supplied the recalled pointers all the way through.
    const sawPointer = provider.seen.some((msgs) =>
      msgs.some(
        (m) => typeof m.content === "string" && m.content.includes("DURABLE MEMORY") && m.content.includes("mem:")
      )
    );
    expect(sawPointer).toBe(true);
  });

  it("composes with the embodiment + tool-forge organs in one run (full deep stack, no interference)", async () => {
    // All three optional organs active simultaneously. The turn loop order is
    // CM.assemble → embodiment.beforeTurn → model → tools → embodiment.afterTurn → toolForge → CM.reviewTurn.
    // Proves they layer without clobbering each other (the assembled base is what embodiment appends to).
    const trace = new InMemoryTraceSink();
    const contextManager = new RuntimeContextManager({
      thresholds: stuckOnlyThresholds(3),
      windowMax: 100_000
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SpinningProvider(2)),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8,
      embodiment: createEmbodimentProfile({ enabled: true }),
      toolForge: createEmbodiedToolLoop([]),
      contextManager
    });

    const output = await runtime.run(spinAgent, { input: "do the thing", sessionId: "combined-1" });

    const kinds = trace.events.map((e) => e.kind);
    // Each organ fired in the SAME run.
    expect(kinds).toContain("context.assembled"); // context-manager assemble
    expect(kinds).toContain("embodiment.recalled"); // embodiment beforeTurn
    expect(kinds).toContain("context.fresh_start"); // CM stuck rule still fires alongside the others
    expect(contextManager.freshStartsUsed).toBe(1);
    expect(output.content).toBeTypeOf("string"); // run completed cleanly
  });

  it("emits NO context.* events when no manager is configured (default-OFF byte-identical)", async () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SpinningProvider(2)),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8
      // no contextManager
    });

    await runtime.run(spinAgent, { input: "do the thing", sessionId: "spin-3" });

    const contextKinds = trace.events.map((e) => e.kind).filter((k) => k.startsWith("context."));
    // The ONLY context.* events the base runtime emits are rot signals (none here); never the
    // manager's assembled/reviewed/fresh_start/escalated.
    expect(contextKinds).not.toContain("context.assembled");
    expect(contextKinds).not.toContain("context.reviewed");
    expect(contextKinds).not.toContain("context.fresh_start");
  });
});

describe("runtime <-> curiosity wiring (actuation)", () => {
  it("a fixating run drives curiosity.observed every turn and yields an exploration proposal", async () => {
    const trace = new InMemoryTraceSink();
    const curiosity = new RuntimeCuriosity({ baseSeed: 7 });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new AlwaysSpinningProvider()),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8,
      curiosity
    });

    await runtime.run({ ...spinAgent, model: "always-spin-model" }, { input: "do the thing", sessionId: "cur-1" });

    const observed = trace.events.filter((e) => e.kind === "curiosity.observed");
    // Curiosity observed multiple tool-bearing turns (not a single dormant call).
    expect(observed.length).toBeGreaterThanOrEqual(4);
    // The fixation (same tool, no new progress) eventually proposed an exploration + surfaced a hint.
    expect(observed.some((e) => e.data?.["proposed"] === true)).toBe(true);
    expect(observed.some((e) => e.data?.["hadHint"] === true)).toBe(true);
    expect(curiosity.ticks).toBeGreaterThanOrEqual(4);
  });

  it("emits NO curiosity.observed events when no curiosity organ is configured (default-OFF)", async () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SpinningProvider(2)),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8
    });

    await runtime.run(spinAgent, { input: "do the thing", sessionId: "cur-off" });

    expect(trace.events.map((e) => e.kind)).not.toContain("curiosity.observed");
  });
});

describe("runtime <-> foraging wiring (actuation)", () => {
  const mockSearch: WebSearchPort = {
    id: "mock-search",
    async search() {
      return [{ title: "How to do the thing", url: "https://docs.example/thing", snippet: "the exact answer" }];
    }
  };

  it("a stuck run triggers external research (foraging.researched) + injects findings", async () => {
    const trace = new InMemoryTraceSink();
    const foraging = new RuntimeForaging({ searchPort: mockSearch });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new AlwaysSpinningProvider()),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 6,
      foraging
    });

    await runtime.run({ ...spinAgent, model: "always-spin-model" }, { input: "do the thing", sessionId: "for-1" });

    const events = trace.events.filter((e) => e.kind === "foraging.researched");
    expect(events.length).toBeGreaterThanOrEqual(3); // observed on every tool-bearing turn
    // The fixation (repeat without progress) drove the FOK proxy low → real research happened.
    expect(events.some((e) => e.data?.["researched"] === true)).toBe(true);
    expect(foraging.foragesUsed).toBeGreaterThanOrEqual(1);
  });

  it("emits NO foraging.researched events when no foraging organ is configured (default-OFF)", async () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SpinningProvider(2)),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8
    });

    await runtime.run(spinAgent, { input: "do the thing", sessionId: "for-off" });

    expect(trace.events.map((e) => e.kind)).not.toContain("foraging.researched");
  });
});

describe("runtime <-> tool-skill wiring (actuation)", () => {
  it("recalls per-tool mastery every turn and surfaces a learned hint once enough outcomes accrue", async () => {
    const trace = new InMemoryTraceSink();
    const toolSkill = new RuntimeToolSkill(); // default minObservationsForHint=3
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new AlwaysSpinningProvider()),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8,
      toolSkill
    });

    await runtime.run({ ...spinAgent, model: "always-spin-model" }, { input: "do the thing", sessionId: "ts-1" });

    const recalls = trace.events.filter((e) => e.kind === "tool_skill.recalled");
    expect(recalls.length).toBeGreaterThanOrEqual(4); // recall ran before every turn
    // After ≥3 successful observations of "spin", recall surfaces a learned hint.
    expect(recalls.some((e) => e.data?.["hadHint"] === true)).toBe(true);
    expect(toolSkill.observations).toBeGreaterThanOrEqual(3);
  });

  it("emits NO tool_skill.recalled events when no tool-skill organ is configured (default-OFF)", async () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new SpinningProvider(2)),
      tools: new ToolRegistry().register(spinTool),
      trace,
      maxTurns: 8
    });

    await runtime.run(spinAgent, { input: "do the thing", sessionId: "ts-off" });

    expect(trace.events.map((e) => e.kind)).not.toContain("tool_skill.recalled");
  });
});

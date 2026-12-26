import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type RunInput,
  type ToolApprovalHandler,
  type ToolDefinition,
} from "@omega/core";
import { describe, expect, it } from "vitest";
import { createChatOmegaRuntime, type ChatOmegaRuntimeOptions } from "./omega-runtime.js";
import {
  CHAT_VERIFY_ELIGIBILITY_POLICY_ID,
  CHAT_VERIFY_RETRIES_DEFAULT,
  CHAT_VERIFY_TURN_REVIEW_POLICY_ID,
  chatRunClaimsEffects,
  chatSkepticJudgedRun,
  foregroundTurnReview,
  failedTestLine,
  formatVerificationCaveat,
  turnCheckCaveat,
  type ChatTurnReview,
  resolveChatVerifyRetries,
} from "./interactive-verification.js";
import { CHAT_LOOKS_POLICY_ID } from "./look-verdict.js";

// TUI-RR F14 — "a successful edit turn ends 'Message failed: Adversarial verification rejected…'".
// The interactive chat skeptic re-drove a one-line fix three times (5 verifier calls, 34 s on
// gpt-6-luna) and then threw the finished work away. These tests drive the REAL chat assembly
// (createChatOmegaRuntime, TTY posture) with a skeptic that refutes everything, so the verifier's
// call count and the run's outcome are the assertions.

const SKEPTIC_ID = "chat-model-skeptic-verifier";

const writeFileTool = {
  name: "write_file",
  description: "Write a file.",
  inputSchema: { type: "object", additionalProperties: true },
  annotations: { readOnly: false, risk: "low" },
  execute: () => ({ ok: true, written: "src/range.ts" }),
} satisfies ToolDefinition;

const readFileTool = {
  name: "read_file",
  description: "Read a file.",
  inputSchema: { type: "object", additionalProperties: true },
  annotations: { readOnly: true, risk: "low" },
  execute: () => ({ ok: true, text: "export const range = 1;" }),
} satisfies ToolDefinition;

/** Main agent: one tool call, then an answer. The skeptic: always WRONG with a concrete flaw. */
class ScriptedChatProvider implements ModelProvider {
  readonly id = "scripted-chat";
  readonly supports = ["text"] as const;
  skepticCalls = 0;
  mainCalls = 0;
  readonly skepticPrompts: string[] = [];
  readonly mainTranscripts: string[] = [];

  constructor(
    private readonly toolName: string | undefined,
    /** An `Error` makes the skeptic's model call throw instead of answering; `null` returns no content. */
    private readonly skepticReply: string | Error | null = "VERDICT: WRONG\nFLAW: the new branch in src/range.ts has no test.",
    /** What stands behind its answer. */
    private readonly end = "",
  ) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.agent.id === SKEPTIC_ID) {
      this.skepticCalls += 1;
      this.skepticPrompts.push(request.messages.map((message) => String(message.content)).join("\n"));
      if (this.skepticReply instanceof Error) throw this.skepticReply;
      if (this.skepticReply === null) return { content: undefined as never };
      return { content: this.skepticReply };
    }
    if (request.agent.id === "chat-finding-kind") return { content: "KIND: WRONG" };
    if (request.agent.id !== "interactive-probe") {
      return { content: "{\"confidence\":0.9,\"rationale\":\"ok\"}" };
    }
    this.mainCalls += 1;
    this.mainTranscripts.push(JSON.stringify(request.messages));
    const toolRan = request.messages.some((message) => message.role === "tool");
    if (this.toolName !== undefined && !toolRan) {
      return { content: "Working.", toolCalls: [{ id: `call-${this.mainCalls}`, name: this.toolName, arguments: {} }] };
    }
    return { content: `Fixed the off-by-one in src/range.ts (answer ${this.mainCalls}).${this.end}` };
  }
}

const approveTool: ToolApprovalHandler = () => ({ approved: true });

/** With the number of repairs set, each answer that claims work is looked at (look-verdict.ts). */
const EACH_ANSWER = { OMEGA_CHAT_VERIFY_RETRIES: "1" };

function chatRuntime(
  provider: ScriptedChatProvider,
  env: Record<string, string> = EACH_ANSWER,
  extra: Partial<Pick<ChatOmegaRuntimeOptions, "turnReview" | "unboundedTurns" | "hardIsolationProven" | "isGoalRound">> = {},
) {
  const runtime = createChatOmegaRuntime({
    args: [], cfgArgs: [], provider, model: provider.id, tools: [writeFileTool, readFileTool],
    memory: new InMemoryMemoryStore(), approveTool,
    sandboxFactory: () => new NoopSandbox(),
    trace: new InMemoryTraceSink(), isTty: true, json: false, io: { env },
    ...extra,
  });
  const agent = {
    spec: {
      id: "interactive-probe",
      name: "InteractiveProbe",
      instructions: "Fix what you are asked to fix.",
      model: provider.id,
      sandbox: { mode: "none" as const },
      tools: [writeFileTool.name, readFileTool.name],
    },
    tools: [writeFileTool, readFileTool],
  };
  runtime.app.registerAgent(agent);
  return { runtime, agent };
}

/** Core's `adversarialVerify.continueOnRefutation` default: continuations after the repairs on a refuted answer. */
const CORE_DEFAULT_CONTINUATIONS = 2;

describe("who gets a second look", () => {
  const ORDER = "fix the off-by-one in src/range.ts";
  const played = async (
    input: string,
    env: Record<string, string> = {},
    extra: { readonly isGoalRound?: () => boolean } = {},
    tool = writeFileTool.name,
  ) => {
    const provider = new ScriptedChatProvider(tool);
    const { runtime, agent } = chatRuntime(provider, env, extra);
    const output = await runtime.app.runtime.run(agent.spec, { input });
    return { provider, output, runtime };
  };

  it("leaves an ordinary message alone: no look, no repair and no line about a check", async () => {
    const { provider, output, runtime } = await played(ORDER);
    expect(provider.skepticCalls).toBe(0);
    expect(provider.mainCalls).toBe(2);
    expect(output.content).toBe("Fixed the off-by-one in src/range.ts (answer 2).");
    expect(output.metadata?.adversarialVerification).toMatchObject({ status: "abstained" });
    expect(formatVerificationCaveat(output)).toBeUndefined();
    // Also where a test failed before the change and passes after it.
    expect(turnCheckCaveat(output, true)).toBeUndefined();
    expect(runtime.app.controller.receipt.identity.resolvedRuntime.organs).toContainEqual({
      id: "adversarialVerify",
      config: expect.objectContaining({ looks: CHAT_LOOKS_POLICY_ID }),
    });
  });

  it("looks when the person asks for it, also where nothing was changed", async () => {
    expect((await played(`${ORDER} and double-check it`)).provider.skepticCalls).toBeGreaterThan(0);
    expect((await played("double-check your work", {}, {}, readFileTool.name)).provider.skepticCalls).toBeGreaterThan(0);
  });

  it("looks at no answer that only waits for a yes, and at one that did something and then asks", async () => {
    const looks = async (tool: string) => {
      const provider = new ScriptedChatProvider(tool, undefined, " Shall I send all 26?");
      const { runtime, agent } = chatRuntime(provider, {});
      await runtime.app.runtime.run(agent.spec, { input: "Send all 26 and double-check it" });
      return provider.skepticCalls;
    };
    expect(await looks(readFileTool.name)).toBe(0);
    expect(await looks(writeFileTool.name)).toBeGreaterThan(0);
  });

  it("does the look at a goal that says it is met once more when it fails, also after steps that only read", async () => {
    const goalRound = async (reply: string | Error, tool: string, end: string) => {
      const provider = new ScriptedChatProvider(tool, reply, end);
      const { runtime, agent } = chatRuntime(provider, {}, { isGoalRound: () => true });
      const output = await runtime.app.runtime.run(agent.spec, { input: ORDER });
      return { looks: provider.skepticCalls, receipt: output.metadata?.adversarialVerification };
    };
    const met = "\n[[goal-met]]";
    const once = await goalRound(new Error("no answer"), writeFileTool.name, "");
    const failed = await goalRound(new Error("no answer"), writeFileTool.name, met);
    expect(failed.looks).toBe(once.looks * 2);
    expect(failed.receipt).toMatchObject({ status: "abstained", capability: "verifier_judgement" });
    const read = await goalRound("VERDICT: CORRECT", readFileTool.name, met);
    expect(read).toMatchObject({ looks: 1, receipt: { status: "verified" } });
    expect((await goalRound("VERDICT: CORRECT", readFileTool.name, "")).looks).toBe(0);
  });

  it("looks at the rounds of a goal, and at each answer where the operator set it so", async () => {
    expect((await played(ORDER, {}, { isGoalRound: () => true })).provider.skepticCalls).toBeGreaterThan(0);
    expect((await played(ORDER, {}, { isGoalRound: () => false })).provider.skepticCalls).toBe(0);
    for (const env of [{ OMEGA_CHAT_VERIFY_RETRIES: "0" }, { OMEGA_CHAT_COMPLETION_AUDIT: "always" }]) {
      const { provider, runtime } = await played(ORDER, env as Record<string, string>);
      expect(provider.skepticCalls, JSON.stringify(env)).toBeGreaterThan(0);
      expect(JSON.stringify(runtime.app.controller.receipt.identity.resolvedRuntime.organs)).not.toContain(CHAT_LOOKS_POLICY_ID);
    }
  });
});

describe("interactive chat adversarial verification", () => {
  it("delivers the finished edit with a caveat instead of failing when the skeptic is never satisfied", async () => {
    const provider = new ScriptedChatProvider(writeFileTool.name);
    const { runtime, agent } = chatRuntime(provider);

    const output = await runtime.app.runtime.run(agent.spec, { input: "fix the off-by-one in src/range.ts" });

    // The answer survives (no AdversarialVerificationExhaustedError) ...
    expect(output.content).toMatch(/^Fixed the off-by-one in src\/range\.ts/u);
    // ... after exactly one repair (initial check + one re-drive check), then core's default
    // continuations on the refuted answer (continueOnRefutation), each checked once.
    expect(provider.skepticCalls).toBe(CHAT_VERIFY_RETRIES_DEFAULT + 1 + CORE_DEFAULT_CONTINUATIONS);
    // ... recorded as refuted, never verified, with the one line a surface shows beside it.
    expect(output.metadata?.adversarialVerification).toMatchObject({
      status: "refuted",
      mode: "injected",
      retries: 1,
      refutation: "the new branch in src/range.ts has no test.",
    });
    expect(formatVerificationCaveat(output))
      .toBe("Still open: the new branch in src/range.ts has no test.");
  });

  it("makes zero verifier calls on a read-only turn", async () => {
    const provider = new ScriptedChatProvider(readFileTool.name);
    const { runtime, agent } = chatRuntime(provider);

    const output = await runtime.app.runtime.run(agent.spec, { input: "fix the off-by-one in src/range.ts" });

    expect(provider.skepticCalls).toBe(0);
    expect(provider.mainCalls).toBe(2);
    expect(output.metadata?.adversarialVerification).toMatchObject({
      status: "abstained",
      capability: "effectful_work",
    });
    expect(formatVerificationCaveat(output)).toBeUndefined();
  });

  const RED_GREEN = { kind: "red-green", failingCommand: "npm test", passingCommand: "npm test" } as const;
  const TAMPERED_DIFF = "diff --git a/src/range.test.ts b/src/range.test.ts\n-expect(range(3)).toEqual([0, 1, 2]);\n+expect(range(3)).toBeDefined();";

  it("a red→green turn still gets the skeptic, exactly once: its objection is the caveat, never a repair round", async () => {
    const provider = new ScriptedChatProvider(writeFileTool.name, "VERDICT: WRONG\nFLAW: the passing run only passes because src/range.test.ts was weakened.");
    const turn = new AbortController();
    const foregroundInput = { input: "fix the off-by-one in src/range.ts" };
    const asked: unknown[] = [];
    const { runtime, agent } = chatRuntime(provider, EACH_ANSWER, {
      turnReview: (run) => {
        asked.push(run);
        return run?.input === foregroundInput ? { evidence: RED_GREEN, workspaceDiff: TAMPERED_DIFF } : undefined;
      },
    });

    // The TUI passes its turn signal as a run OPTION; the runtime reports both, keyed by RunInput.
    const output = await runtime.app.runtime.run(agent.spec, foregroundInput, { signal: turn.signal });

    expect(provider.skepticCalls).toBe(1);
    expect(asked).toEqual([{ input: foregroundInput, signal: turn.signal }]);
    // One tool call and one answer: the refutation re-drove nothing.
    expect(provider.mainCalls).toBe(2);
    expect(provider.mainTranscripts.some((transcript) => transcript.includes("[ADVERSARIAL-VERIFY]"))).toBe(false);
    expect(output.content).toBe("Fixed the off-by-one in src/range.ts (answer 2).");
    expect(output.metadata?.adversarialVerification).toMatchObject({ status: "refuted", mode: "injected", retries: 0 });
    expect(formatVerificationCaveat(output))
      .toBe("Still open: the passing run only passes because src/range.test.ts was weakened.");
    // The skeptic saw the evidence, the diff with the test edit, and what to look for in it.
    const [prompt] = provider.skepticPrompts;
    expect(prompt).toContain('Failed before the run\'s first workspace edit: "npm test"');
    expect(prompt).toContain('Passed after the run\'s last workspace edit: "npm test"');
    expect(prompt).toContain(TAMPERED_DIFF);
    expect(prompt).toContain("Check the diff and the evidence for test tampering");
    expect(runtime.app.controller.receipt.identity.resolvedRuntime.organs).toContainEqual({
      id: "adversarialVerify",
      config: expect.objectContaining({ eligibility: CHAT_VERIFY_TURN_REVIEW_POLICY_ID, maxRetries: CHAT_VERIFY_RETRIES_DEFAULT }),
    });
  });

  it("a red→green turn the skeptic accepts is verified by the skeptic, not abstained", async () => {
    const provider = new ScriptedChatProvider(writeFileTool.name, "VERDICT: CORRECT");
    const foregroundInput = { input: "fix the off-by-one in src/range.ts" };
    const { runtime, agent } = chatRuntime(provider, EACH_ANSWER, {
      turnReview: (run) => (run?.input === foregroundInput ? { evidence: RED_GREEN, workspaceDiff: "diff --git a/src/range.ts b/src/range.ts" } : undefined),
    });

    const output = await runtime.app.runtime.run(agent.spec, foregroundInput, { signal: new AbortController().signal });

    expect(provider.skepticCalls).toBe(1);
    expect(output.metadata?.adversarialVerification).toMatchObject({ status: "verified" });
    expect(formatVerificationCaveat(output)).toBeUndefined();
  });

  it("without red→green the review is context only: the repair budget is unchanged", async () => {
    const provider = new ScriptedChatProvider(writeFileTool.name);
    const foregroundInput = { input: "fix the off-by-one in src/range.ts" };
    const review: ChatTurnReview = {
      reproducer: { failingCommand: "./test", passingCommand: "./test", withdrawn: "the turn edited a test, snapshot or fixture file (src/range.test.ts)" },
      workspaceDiff: TAMPERED_DIFF,
    };
    const { runtime, agent } = chatRuntime(provider, EACH_ANSWER, { turnReview: (run) => (run?.input === foregroundInput ? review : undefined) });

    const output = await runtime.app.runtime.run(agent.spec, foregroundInput, { signal: new AbortController().signal });

    expect(provider.skepticCalls).toBe(CHAT_VERIFY_RETRIES_DEFAULT + 1 + CORE_DEFAULT_CONTINUATIONS);
    expect(provider.mainTranscripts.some((transcript) => transcript.includes("[ADVERSARIAL-VERIFY]"))).toBe(true);
    expect(output.metadata?.adversarialVerification).toMatchObject({ status: "refuted", retries: CHAT_VERIFY_RETRIES_DEFAULT });
    for (const prompt of provider.skepticPrompts) {
      expect(prompt).toContain('Failed before the run\'s first workspace edit: "./test"');
      expect(prompt).toContain("The host withdrew this red→green: the turn edited a test, snapshot or fixture file (src/range.test.ts)");
      expect(prompt).toContain(TAMPERED_DIFF);
    }
  });

  it("the TUI's foreground scoping reviews only the turn's own runs and never computes a review for another", async () => {
    // The source live-controller.ts wires: the turn's RunInputs in a set, its review behind a thunk.
    const provider = new ScriptedChatProvider(writeFileTool.name);
    const turn = new AbortController();
    const foregroundInputs = new WeakSet<RunInput>();
    const foregroundInput: RunInput = { input: "fix the off-by-one in src/range.ts" };
    foregroundInputs.add(foregroundInput);
    let reviewReads = 0;
    const review = async (): Promise<ChatTurnReview> => {
      reviewReads += 1;
      return { evidence: RED_GREEN, workspaceDiff: TAMPERED_DIFF };
    };
    const { runtime, agent } = chatRuntime(provider, EACH_ANSWER, {
      turnReview: (run) => foregroundTurnReview(run, foregroundInputs, review),
    });

    // A member or lane run on the same runtime, sharing the turn's signal while its evidence holds:
    // verified exactly as before — its own repair budget, and no turn review in its prompt.
    await runtime.app.runtime.run(agent.spec, { input: "fix the off-by-one in src/range.ts" }, { signal: turn.signal });
    expect(provider.skepticCalls).toBe(CHAT_VERIFY_RETRIES_DEFAULT + 1 + CORE_DEFAULT_CONTINUATIONS);
    expect(reviewReads).toBe(0);
    expect(provider.skepticPrompts.some((prompt) => prompt.includes("HOST-RECORDED TURN EVIDENCE"))).toBe(false);

    const skepticCallsBefore = provider.skepticCalls;
    const foreground = await runtime.app.runtime.run(agent.spec, foregroundInput, { signal: turn.signal });
    expect(provider.skepticCalls).toBe(skepticCallsBefore + 1);
    expect(reviewReads).toBe(1);
    expect(foreground.metadata?.adversarialVerification).toMatchObject({ status: "refuted", retries: 0 });
    // No run identity at all (a verifier call outside any bound run) is never the foreground turn.
    expect(foregroundTurnReview(undefined, foregroundInputs, review)).toBeUndefined();
  });

  // REV4 — a request that OPENS with a WH-word reads as a question to the conversational classifier
  // even when it also orders work, and that abstention used to run before anything else.
  const QUESTION_FIX = "why does the test fail? fix the bug";

  it("a question-phrased effectful turn with red→green is judged, once, instead of abstaining", async () => {
    const provider = new ScriptedChatProvider(writeFileTool.name);
    const foregroundInput = { input: QUESTION_FIX };
    const { runtime, agent } = chatRuntime(provider, EACH_ANSWER, {
      turnReview: (run) => (run?.input === foregroundInput ? { evidence: RED_GREEN, workspaceDiff: TAMPERED_DIFF } : undefined),
    });

    const output = await runtime.app.runtime.run(agent.spec, foregroundInput, { signal: new AbortController().signal });

    expect(provider.skepticCalls).toBe(1);
    expect(provider.mainTranscripts.some((transcript) => transcript.includes("[ADVERSARIAL-VERIFY]"))).toBe(false);
    expect(output.metadata?.adversarialVerification).toMatchObject({ status: "refuted", retries: 0 });
    expect(provider.skepticPrompts[0]).toContain(TAMPERED_DIFF);
  });

  it("a question-phrased turn without red→green abstains exactly as before, and a read-only one never reads the review", async () => {
    const effectful = new ScriptedChatProvider(writeFileTool.name);
    const foregroundInput = { input: QUESTION_FIX };
    let reviewReads = 0;
    const withoutEvidence = chatRuntime(effectful, EACH_ANSWER, {
      turnReview: (run) => {
        reviewReads += 1;
        return run?.input === foregroundInput ? { workspaceDiff: TAMPERED_DIFF } : undefined;
      },
    });
    const abstained = await withoutEvidence.runtime.app.runtime.run(withoutEvidence.agent.spec, foregroundInput, { signal: new AbortController().signal });
    expect(effectful.skepticCalls).toBe(0);
    expect(abstained.metadata?.adversarialVerification).toMatchObject({ status: "abstained", capability: "verifiable_contract" });

    const readOnly = new ScriptedChatProvider(readFileTool.name);
    reviewReads = 0;
    const readOnlyRuntime = chatRuntime(readOnly, EACH_ANSWER, {
      turnReview: () => {
        reviewReads += 1;
        return { evidence: RED_GREEN, workspaceDiff: TAMPERED_DIFF };
      },
    });
    const question = { input: "what's the weather in Oakland" };
    const answered = await readOnlyRuntime.runtime.app.runtime.run(readOnlyRuntime.agent.spec, question, { signal: new AbortController().signal });
    expect(readOnly.skepticCalls).toBe(0);
    expect(reviewReads).toBe(0);
    expect(answered.metadata?.adversarialVerification).toMatchObject({ status: "abstained", capability: "verifiable_contract" });
  });

  /** A turn that changed a file, with or without red→green, and a model of the check that answers as given. */
  const changed = async (provider: ScriptedChatProvider, review: Partial<ChatTurnReview> = {}, env: Record<string, string> = EACH_ANSWER) => {
    const foregroundInput = { input: "fix the off-by-one in src/range.ts" };
    const { runtime, agent } = chatRuntime(provider, env, {
      turnReview: (run) => (run?.input === foregroundInput ? { workspaceDiff: TAMPERED_DIFF, ...review } : undefined),
    });
    return await runtime.app.runtime.run(agent.spec, foregroundInput, { signal: new AbortController().signal });
  };

  for (const [label, reply] of [
    ["fails", new Error("provider unavailable")],
    ["brings an empty reply", ""],
    ["brings no content", null],
  ] as const) {
    it(`a check whose call ${label} asks once more, and then says that nobody looked: no repair, no judgement`, async () => {
      for (const review of [{}, { evidence: RED_GREEN }]) {
        const provider = new ScriptedChatProvider(writeFileTool.name, reply);
        const output = await changed(provider, review);

        expect(provider.skepticCalls).toBe(2);
        expect(provider.mainTranscripts.some((transcript) => transcript.includes("[ADVERSARIAL-VERIFY]"))).toBe(false);
        expect(output.metadata?.adversarialVerification).toMatchObject({ status: "abstained", capability: "verifier_judgement", retries: 0 });
        expect(chatSkepticJudgedRun(output)).toBe(false);
        expect(formatVerificationCaveat(output)).toBe("⚠ Not verified: the independent check could not run (its model call failed)");
      }
    });
  }

  it("asks the second time as the chat asks: streamed, without an effort of its own, and its word counts", async () => {
    for (const [verdict, status] of [["VERDICT: CORRECT", "verified"], ["VERDICT: WRONG\nFLAW: the new branch has no test.", "refuted"]] as const) {
      const provider = new ScriptedChatProvider(writeFileTool.name, new Error("400: this model is only streamed"));
      const ways: string[] = [];
      const { generate } = provider;
      provider.generate = async function (request) {
        if (request.agent.id === SKEPTIC_ID) ways.push(`whole ${String(request.reasoningEffort)}`);
        return await generate.call(this, request);
      };
      const stream = async function* (request: ModelRequest): AsyncIterable<ModelStreamEvent> {
        if (request.agent.id !== SKEPTIC_ID) {
          yield { kind: "model.stream.completed", response: await provider.generate(request) };
          return;
        }
        ways.push(`streamed ${String(request.reasoningEffort)}`);
        for (const content of verdict.match(/[^]{1,9}/gu)!) yield { kind: "model.stream.delta", content };
        yield { kind: "model.stream.completed", response: { content: verdict } };
      };
      const output = await changed(Object.assign(provider, { stream }), { evidence: RED_GREEN });

      expect(ways, verdict).toEqual([expect.stringMatching(/^whole /u), "streamed undefined"]);
      expect(output.metadata?.adversarialVerification).toMatchObject({ status });
      expect(chatSkepticJudgedRun(output)).toBe(true);
    }
  });

  it("keeps to the way that worked for the rest of the turn", async () => {
    const provider = new ScriptedChatProvider(writeFileTool.name, new Error("400: this model is only streamed"));
    let streamed = 0;
    const stream = async function* (request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const response =
        request.agent.id === SKEPTIC_ID
          ? { content: (streamed += 1) === 1 ? "VERDICT: WRONG\nFLAW: the new branch has no test." : "VERDICT: CORRECT" }
          : await provider.generate(request);
      yield { kind: "model.stream.completed", response };
    };
    const output = await changed(Object.assign(provider, { stream }));

    // The first form is asked once in the turn, not once more after the repair.
    expect([provider.skepticCalls, streamed]).toEqual([1, 2]);
    expect(output.metadata?.adversarialVerification).toMatchObject({ status: "verified" });
  });

  it("does not ask a model again that is at its limit", async () => {
    for (const error of [new Error("429: too many requests"), new Error("402: insufficient balance"), Object.assign(new Error("slow down"), { [Symbol.for("omega.model-error.named-wait")]: 20_000 })]) {
      const provider = new ScriptedChatProvider(writeFileTool.name, error);
      const output = await changed(provider);
      expect(provider.skepticCalls, error.message).toBe(1);
      expect(formatVerificationCaveat(output)).toBe("⚠ Not verified: the independent check could not run (its model call failed)");
    }
  });

  it("asks once and no more when the check answers", async () => {
    const provider = new ScriptedChatProvider(writeFileTool.name, "VERDICT: CORRECT");
    const output = await changed(provider);
    expect(provider.skepticCalls).toBe(1);
    expect(output.metadata?.adversarialVerification).toMatchObject({ status: "verified" });
  });

  it("names a run the skeptic judged only by a verified or refuted receipt", () => {
    const withReceipt = (adversarialVerification: unknown) => ({ metadata: { adversarialVerification } }) as Parameters<typeof chatSkepticJudgedRun>[0];
    expect(chatSkepticJudgedRun(withReceipt({ status: "verified", mode: "injected" }))).toBe(true);
    expect(chatSkepticJudgedRun(withReceipt({ status: "refuted", mode: "injected", claim: "x" }))).toBe(true);
    for (const receipt of [undefined, null, [], { status: "abstained" }, { status: "declined" }, { status: "deferred_to_official_grader" }]) {
      expect(chatSkepticJudgedRun(withReceipt(receipt)), JSON.stringify(receipt)).toBe(false);
    }
    expect(chatSkepticJudgedRun(undefined)).toBe(false);
  });

  it("never lets a turn review reach the skeptic of a benchmark assembly", async () => {
    for (const extra of [{ unboundedTurns: true }, { hardIsolationProven: true }] as const) {
      const provider = new ScriptedChatProvider(writeFileTool.name);
      const { runtime, agent } = chatRuntime(provider, EACH_ANSWER, {
        ...extra,
        turnReview: () => ({ evidence: RED_GREEN, workspaceDiff: TAMPERED_DIFF }),
      });
      await runtime.app.runtime.run(agent.spec, { input: "fix the off-by-one in src/range.ts" }, { signal: new AbortController().signal }).catch(() => undefined);
      expect(provider.skepticCalls, JSON.stringify(extra)).toBeGreaterThan(1);
      expect(provider.skepticPrompts.some((prompt) => prompt.includes("HOST-RECORDED TURN EVIDENCE")), JSON.stringify(extra)).toBe(false);
      expect(runtime.app.controller.receipt.identity.resolvedRuntime.organs).toContainEqual({
        id: "adversarialVerify",
        config: expect.objectContaining({ eligibility: CHAT_VERIFY_ELIGIBILITY_POLICY_ID }),
      });
    }
  });

  it("makes zero verifier calls on a tool-free answer", async () => {
    const provider = new ScriptedChatProvider(undefined);
    const { runtime, agent } = chatRuntime(provider);

    await runtime.app.runtime.run(agent.spec, { input: "explain what src/range.ts does and fix the doc comment" });

    expect(provider.skepticCalls).toBe(0);
    expect(provider.mainCalls).toBe(1);
  });

  it("honours OMEGA_CHAT_VERIFY_RETRIES as the repair cap", async () => {
    // 0 verifies once and delivers; 2 repairs are followed by core's default continuations.
    for (const [value, expectedChecks] of [["0", 1], ["2", 3 + CORE_DEFAULT_CONTINUATIONS]] as const) {
      const provider = new ScriptedChatProvider(writeFileTool.name);
      const { runtime, agent } = chatRuntime(provider, { OMEGA_CHAT_VERIFY_RETRIES: value });
      const output = await runtime.app.runtime.run(agent.spec, { input: "fix the off-by-one in src/range.ts" });
      expect(provider.skepticCalls, `OMEGA_CHAT_VERIFY_RETRIES=${value}`).toBe(expectedChecks);
      expect(output.metadata?.adversarialVerification).toMatchObject({ status: "refuted" });
    }
  });

  it("declares the interactive policy in the controller manifest it fingerprints", () => {
    const { runtime } = chatRuntime(new ScriptedChatProvider(undefined), { OMEGA_CHAT_VERIFY_RETRIES: "2" });
    expect(runtime.app.runtime.adversarialVerify).toMatchObject({ maxRetries: 2, exhaustion: "deliver_refuted" });
    expect(runtime.app.controller.receipt.identity.resolvedRuntime.organs).toContainEqual({
      id: "adversarialVerify",
      config: {
        mode: "model_skeptic",
        maxRetries: 2,
        onError: "block",
        exhaustion: "deliver_refuted",
        eligibility: CHAT_VERIFY_ELIGIBILITY_POLICY_ID,
        reasoningEffort: "low",
        verdictFormat: "compact",
      },
    });
    expect(runtime.surfaceComposition.resolvedRuntimeOrganConfigs?.adversarialVerify).toMatchObject({ maxRetries: 2 });
  });

  it("refuses an unusable OMEGA_CHAT_VERIFY_RETRIES instead of guessing a budget", () => {
    expect(resolveChatVerifyRetries({})).toBe(1);
    expect(resolveChatVerifyRetries({ OMEGA_CHAT_VERIFY_RETRIES: " 3 " })).toBe(3);
    for (const bad of ["-1", "4", "1.5", "lots"]) {
      expect(() => resolveChatVerifyRetries({ OMEGA_CHAT_VERIFY_RETRIES: bad }), bad)
        .toThrow(/OMEGA_CHAT_VERIFY_RETRIES needs a whole number/u);
    }
    // Only where the interactive skeptic is armed: a --json assembly never consults the knob.
    expect(() => createChatOmegaRuntime({
      args: [], cfgArgs: [], provider: new ScriptedChatProvider(undefined), model: "m", tools: [],
      memory: new InMemoryMemoryStore(), approveTool, sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(), isTty: true, json: true, io: { env: { OMEGA_CHAT_VERIFY_RETRIES: "lots" } },
    })).not.toThrow();
  });

  it("treats only state-changing, command-running tools as claimed effects", () => {
    expect(chatRunClaimsEffects(undefined)).toBe(true);
    expect(chatRunClaimsEffects([])).toBe(false);
    expect(chatRunClaimsEffects([{ name: "file_read", readOnly: true, ok: true }])).toBe(false);
    // A web page read keeps a runtime-owned artifact cache; it is still a read.
    expect(chatRunClaimsEffects([{ name: "web_fetch", readOnly: false, ok: true }])).toBe(false);
    // The helpers of a team in the chat only read, so what they found is looked up too. What the chat makes of it is not.
    const team = { name: "delegate_to_society", readOnly: false, ok: true };
    expect(chatRunClaimsEffects([team, { name: "web_fetch", readOnly: false, ok: true }])).toBe(false);
    expect(chatRunClaimsEffects([team, { name: "file_write", readOnly: false, ok: true }])).toBe(true);
    expect(chatRunClaimsEffects([{ name: "run_task_tree", readOnly: false, ok: true }])).toBe(true);
    expect(chatRunClaimsEffects([{ name: "terminal_exec", readOnly: false, ok: false }])).toBe(true);
    expect(chatRunClaimsEffects([
      { name: "file_read", readOnly: true, ok: true },
      { name: "edit_file", readOnly: false, ok: true },
    ])).toBe(true);
  });

  it("formats a caveat only for a refuted receipt or a skeptic that could not answer, redacted and on one line", () => {
    expect(formatVerificationCaveat(undefined)).toBeUndefined();
    expect(formatVerificationCaveat({ metadata: {} })).toBeUndefined();
    expect(formatVerificationCaveat({ metadata: { adversarialVerification: { status: "verified", mode: "injected" } } }))
      .toBeUndefined();
    expect(formatVerificationCaveat({
      metadata: { adversarialVerification: { status: "abstained", claim: "Independent verification ABSTAINED" } },
    })).toBeUndefined();
    // An abstention core delivered after the repair budget (`retries`, even 0) is a skeptic that was
    // asked and could not answer. Without the marker (the echo stub) no skeptic was consulted.
    const abstained = { status: "abstained", mode: "injected", capability: "verifier_judgement", policy: "abstain", claim: "Independent verification ABSTAINED" };
    for (const retries of [0, 1]) {
      expect(formatVerificationCaveat({ metadata: { adversarialVerification: { ...abstained, retries } } }), String(retries))
        .toBe("⚠ Not verified: the independent check could not run (its model call failed)");
    }
    expect(formatVerificationCaveat({ metadata: { adversarialVerification: abstained } })).toBeUndefined();
    expect(formatVerificationCaveat({ metadata: { adversarialVerification: { ...abstained, capability: "effectful_work", retries: 1 } } }))
      .toBeUndefined();
    const caveat = formatVerificationCaveat({
      metadata: {
        adversarialVerification: {
          status: "refuted",
          claim: "An independent check could not confirm this: key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123\nleaked",
        },
      },
    });
    expect(caveat).toMatch(/^⚠ An independent check could not confirm this: /u);
    expect(caveat).not.toContain("\n");
    expect(caveat).not.toContain("sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123");
  });
});

describe("the one line about a turn's check", () => {
  const receipt = (fields: object) => ({ metadata: { adversarialVerification: fields } }) as never;
  const noAnswer = receipt({ status: "abstained", capability: "verifier_judgement", retries: 0 });
  const FAILED = "⚠ Not verified: the independent check could not run (its model call failed)";

  it("is the second model's objection, or that it could not look", () => {
    for (const isRepair of [true, false]) {
      expect(turnCheckCaveat(receipt({ status: "refuted", claim: "the test was weakened" }), isRepair)).toBe("⚠ the test was weakened");
      expect(turnCheckCaveat(receipt({ status: "verified" }), isRepair)).toBeUndefined();
      expect(turnCheckCaveat(noAnswer, isRepair)).toBe(FAILED);
    }
  });

  it("says when a repair was not looked at a second time, and nothing where no check was owed", () => {
    expect(turnCheckCaveat(receipt({ status: "abstained", capability: "verifier_judgement" }), true)).toBe("⚠ Not verified: nobody looked at this change a second time.");
    for (const output of [undefined, receipt({ status: "abstained", capability: "verifiable_contract" })]) {
      expect(turnCheckCaveat(output, true)).toBeUndefined();
    }
    for (const output of [undefined, receipt({ status: "verified" }), receipt({ status: "abstained", capability: "effectful_work" })]) {
      expect(turnCheckCaveat(output, false)).toBeUndefined();
    }
  });

  it("tells who asked for a second look, and at the end of a goal's round, when there was none", () => {
    const asked = "The second look that you asked for could not be done: the model did not answer.";
    const dropped = receipt({ status: "abstained", capability: "verifier_judgement" }); // after its time, without a count of tries
    for (const isRepair of [true, false]) {
      expect(turnCheckCaveat(noAnswer, isRepair, "asked")).toBe(asked);
      expect(turnCheckCaveat(dropped, isRepair, "asked")).toBe(asked);
      expect(turnCheckCaveat(dropped, isRepair, "goal")).toBe("The second look at this round could not be done: the model did not answer.");
      expect(turnCheckCaveat(noAnswer, isRepair)).toBe(FAILED); // where the operator set it so
    }
    expect(turnCheckCaveat(receipt({ status: "abstained", capability: "declined_task" }), false, "asked")).toBeUndefined();
    const empty = receipt({ status: "refuted", claim: "x", refutation: "The independent verifier could not confirm the task is fully and verifiably solved." });
    for (const due of ["asked", "goal", undefined] as const) expect(turnCheckCaveat(empty, false, due)).toBe("The second look was not content, but it named nothing.");
  });

  it("names a failed test in one short line", () => {
    expect(failedTestLine("npm test")).toBe("⚠ The last test run failed: npm test");
    expect(failedTestLine(`npm test ${"x".repeat(999)}`).length).toBeLessThan(300);
  });
});

// F-L03-02 (framework audit 2026-10-22), core half. The audit's probe (l03-probe-chat-window) ran the harness
// profiles' context manager (windowMax fixed at 180,000) on a 1,048,576-token Gemini with a 240K-token conversation
// as history: the request carried 16 of the 60 messages, from turn 23 on, turn 0's codeword never reached the model,
// and nothing in the request said that turns were missing. These cases pin the two properties the fix adds: the
// window comes from the route, and turns the view drops are marked in the request.
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  RuntimeContextManager,
  type AgentSpec,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RuntimeContextManagerOptions
} from "./index.js";

const DIGEST_KEY = "omegaDroppedActionsDigest";
const CODEWORD = "SECRET-CODEWORD-ALPHA";
/** The harness profiles' monitor thresholds (agent-harness profiles.ts). */
const THRESHOLDS = { compactAtTokenFraction: 0.7, consolidateAtEpisodicPressure: 1_000_000, stuckRepeatCount: 4, stallTurns: 6, maxFreshStarts: 3 } as const;

/** Records every request; it never calls a model. */
class Recorder implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly seen: Message[][] = [];
  readonly limits?: NonNullable<ModelProvider["limits"]>;
  constructor(readonly id: string, limits?: NonNullable<ModelProvider["limits"]>) {
    if (limits !== undefined) this.limits = limits;
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.seen.push(request.messages as Message[]);
    return { content: "noted" };
  }
}

/** The probe's conversation: 30 user/assistant turns of about 4,000 estimated tokens each, the codeword in turn 0. */
function longConversation(): Message[] {
  const history: Message[] = [];
  for (let i = 0; i < 30; i++) {
    const tag = i === 0 ? ` The codeword is ${CODEWORD}; remember it.` : "";
    history.push({ role: "user", content: `Turn ${i} question.${tag} ` + "u".repeat(16_000) });
    history.push({ role: "assistant", content: `Turn ${i} answer. ` + "a".repeat(16_000) });
  }
  return history;
}

/** One chat turn on the probe's conversation: what the model was sent. */
async function chatTurn(provider: Recorder, options: Omit<RuntimeContextManagerOptions, "thresholds">) {
  const contextManager = new RuntimeContextManager({ thresholds: THRESHOLDS, engageMinTokens: 8_000, ...options });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace: new InMemoryTraceSink(), contextManager });
  const agent: AgentSpec = { id: "chat", name: "Chat", instructions: "You are a helpful assistant.", model: provider.id, sandbox: { mode: "none" } };
  await runtime.run(agent, { input: "What was the codeword I told you at the start?", history: longConversation() });
  const sent = provider.seen[0]!;
  const digest = sent.find((m) => m.metadata?.[DIGEST_KEY] === true);
  const turns = sent.filter((m) => m !== digest && /^Turn \d+ /.test(String(m.content)));
  return { contextManager, sent, digest, turns };
}

describe("F-L03-02: the context manager's window comes from the route", () => {
  it("sizes the window from the model's catalog entry, so a 240K-token conversation reaches a 1,048,576-token Gemini whole", async () => {
    const provider = new Recorder("gemini-3.5-flash");
    const { contextManager, digest, turns } = await chatTurn(provider, { model: provider });
    expect(contextManager.window).toEqual({ tokens: 1_048_576, source: "catalog", model: "gemini-3.5-flash" });
    expect(turns).toHaveLength(60);
    expect(String(turns[0]!.content)).toContain(CODEWORD);
    expect(digest).toBeUndefined();
  });

  it("takes the window a provider declares in its limits", () => {
    const provider = new Recorder("vertex:house-model@global", { contextTokens: { value: 1_048_576, source: "builtin" }, outputTokens: { value: 65_536, source: "builtin" } });
    expect(new RuntimeContextManager({ thresholds: THRESHOLDS, model: provider }).window).toEqual({ tokens: 1_048_576, source: "route", model: "vertex:house-model@global" });
  });

  it("uses 180,000 tokens, marked as the default, when neither windowMax nor a known model is given", async () => {
    const { contextManager, turns } = await chatTurn(new Recorder("house-model"), {});
    // At e32fc3759 the missing window made the budget NaN, and the whole 240K-token conversation was sent unbounded.
    expect(turns.length).toBeLessThan(60);
    expect(contextManager.window).toEqual({ tokens: 180_000, source: "default" });
  });

  it("keeps an explicit windowMax over the route's window", () => {
    const manager = new RuntimeContextManager({ thresholds: THRESHOLDS, windowMax: 180_000, model: "gemini-3.5-flash" });
    expect(manager.window).toEqual({ tokens: 180_000, source: "option", model: "gemini-3.5-flash" });
  });
});

describe("F-L03-02: conversation turns the view drops are marked in the request", () => {
  it("tells the model how many messages were dropped and gives the first line of each of the user's", async () => {
    // windowMax 180,000 is what the harness profiles pass today: the view keeps about half of 0.6 x 180,000 tokens.
    const { digest, turns } = await chatTurn(new Recorder("gemini-3.5-flash"), { windowMax: 180_000 });
    const dropped = 60 - turns.length;
    const droppedUser = Math.ceil(dropped / 2); // the conversation alternates, starting with the user
    expect(dropped).toBeGreaterThan(0);
    const lines = String(digest?.content).split("\n");
    expect(lines[0]).toBe(
      "[EARLIER IN THIS TASK] The oldest part of this conversation was dropped from view to fit the context window. " +
        `It held ${dropped} messages, ${droppedUser} of them from the user. The user's messages, by their first lines, oldest first:`
    );
    // Turn 0's first line, clipped, so the codeword the model was asked about is in the request.
    expect(lines[1]!.startsWith(`- Turn 0 question. The codeword is ${CODEWORD}; remember it. uuu`)).toBe(true);
    expect(lines[1]!.length).toBeLessThanOrEqual(2 + 160);
    // Past 20 of the user's messages the oldest 10 and the newest 10 are listed, and the rest counted.
    expect(lines.filter((line) => line.startsWith("- Turn "))).toHaveLength(Math.min(droppedUser, 20));
    if (droppedUser > 20) expect(lines).toContain(`- (${droppedUser - 20} more, not listed)`);
    expect(lines.at(-1)).toBe("If you need something from that part that is not shown here, ask the user for it rather than guess.");
  });

  it("reports the turn's budget and the messages the view left out", async () => {
    const manager = new RuntimeContextManager({ thresholds: THRESHOLDS, windowMax: 180_000 });
    const anchor = { systemPrompt: "You are a helpful assistant.", goal: "What was the codeword?", constraints: [] };
    const messages: Message[] = [{ role: "system", content: anchor.systemPrompt }, ...longConversation(), { role: "user", content: anchor.goal }];
    const result = await manager.assemble({ turn: 1, anchor, messages, promptOverheadTokens: 1_000 });
    expect(result.budgetTokens).toBe(Math.floor((180_000 - 1_000) * 0.6));
    const dropped = 60 - result.turnMessages.filter((m) => /^Turn \d+ /.test(String(m.content))).length;
    expect(dropped).toBeGreaterThan(0);
    expect(result.droppedFromView).toEqual({ messages: dropped, userMessages: Math.ceil(dropped / 2) });
  });
});

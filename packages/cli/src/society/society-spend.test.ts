/**
 * SOC-S2 (SURF-02) — every society, lane and member model call is counted, and the session budget binds a society.
 *
 * The scripted model bills 120 tokens in and 40 out on every call, as the society probe's stub did. Each test
 * compares the turn's or the session's usage with the number of requests the model actually received, so a call
 * the ledger misses (a tool-capable member, a peer reply, an elastic member) shows up as a shortfall of 160 tokens.
 */
import { describe, expect, it } from "vitest";
import { createOmega, SOCIETY_GOAL_PLANNER_AGENT_ID, type AgentSpec, type ModelProvider, type ModelRequest } from "@omega/core";
import { runSocietyChatTurn } from "./society-turn.js";
import { runElasticSocietyChatTurn } from "./elastic-turn.js";
import { createToolCapableElasticMemberRunner, createToolCapableSocietyMemberRunner } from "./tool-member-runner.js";
import { attributeSocietyCall, formatSocietyParticipantUsage, withSocietyUsageRecap } from "./society-usage-ledger.js";
import { createUsageCountingProvider } from "./usage-counter.js";
import { createChatSessionSpend, estimateChatTurnCostUsd, mergeTurnUsage, SESSION_COST_BUDGET_REASON, SESSION_TOKEN_BUDGET_REASON, type ChatSessionCost } from "../chat/turn-cost.js";
import { usageTokenCount } from "../chat/stream-records.js";
import { ChatSentinel, sentinelBudgetExceeded } from "../chat-sentinel.js";
import { summarizeWorkflowTurnReceipt } from "../chat/workflow-receipt-surface.js";
import { buildChatWorkflowSocietyTurnReceipt } from "../chat/workflow-turn-receipt.js";

const IN = 120;
const OUT = 40;
const TASK = "Compare token-bucket and sliding-window rate limiting for our API and recommend one.";

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => (part as { text?: string }).text ?? "").join(" ");
  return "";
}

/** The probe's scripted "capable model": one reply per prompt kind the society paths send. */
function capableModel(options: { readonly delayMs?: number; readonly independent?: boolean; readonly elasticUnits?: readonly string[]; readonly oneSubtask?: boolean } = {}) {
  const requests: ModelRequest[] = [];
  const reply = (request: ModelRequest): string => {
    const system = [request.agent?.instructions ?? "", ...request.messages.filter((m) => m.role === "system").map((m) => textOf(m.content))].join("\n");
    const users = request.messages.filter((m) => m.role === "user");
    const lastUser = users.length > 0 ? textOf(users[users.length - 1]!.content) : "";
    if (/You staff a small specialist team/.test(system)) return "rate-limit-analyst, api-architect, skeptic";
    if (request.agent?.id === SOCIETY_GOAL_PLANNER_AGENT_ID && options.oneSubtask === true) {
      return JSON.stringify({ mode: "society", rationale: "One measured comparison answers it.", subtasks: [
        { id: "subtask-1", objective: "Compare burst handling and boundary accuracy at 100 req/min.", role: "explore", dependsOn: [], successCriterion: "Both algorithms are scored" },
      ] });
    }
    if (request.agent?.id === SOCIETY_GOAL_PLANNER_AGENT_ID) {
      return JSON.stringify({ mode: "society", rationale: "Evidence, critique and a packaged recommendation.", chainReason: "The critique reads the comparison and the package reads both, so each waits for the one before it.", subtasks: [
        { id: "subtask-1", objective: "Compare burst handling and boundary accuracy at 100 req/min.", role: "explore", dependsOn: [], successCriterion: "Both algorithms are scored" },
        { id: "subtask-2", objective: "Critique the comparison: find a failure case.", role: "review", dependsOn: options.independent === true ? [] : ["subtask-1"], successCriterion: "One failure case is named" },
        { id: "subtask-3", objective: "Package the recommendation with parameters.", role: "package", dependsOn: options.independent === true ? [] : ["subtask-1", "subtask-2"], successCriterion: "One algorithm is recommended" },
      ] });
    }
    if (/Respond to peer negotiation/.test(system)) return "Validated: your approach covers burst and boundary accuracy.";
    if (/You merge a team's partial answers/.test(system)) return "Recommendation: a token bucket per API key (capacity 20, refill 100/min).";
    if (request.agent?.id === "elastic-decomposer") return JSON.stringify(options.elasticUnits ?? ["Study token bucket semantics", "Study sliding-window semantics", "Weigh both for bursty clients"]);
    if (request.agent?.id === "elastic-joiner") return "Joined: a token bucket per API key, sliding-window counter for strict caps.";
    const member = /Member id: (\S+)/.exec(lastUser)?.[1];
    if (member !== undefined) return `[${member}] Evidence: a token bucket admits a 20-request burst at 100 req/min.`;
    return `member answer for: ${lastUser.slice(0, 60)}`;
  };
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate(request) {
      requests.push(request);
      if (options.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      return { content: reply(request), usage: { inputTokens: IN, outputTokens: OUT, totalTokens: IN + OUT } };
    },
  };
  return { provider, requests };
}

/** What a request the model received was for: the core names text-only members `worker-<id>`; the chat's tool-capable members run as `chat-society-member` / `chat-elastic-member`. */
function kindOf(request: ModelRequest): "planner" | "member" | "peer" | "synthesizer" {
  if (request.agent?.id === "chat-society-member" || request.agent?.id === "chat-elastic-member") return "member";
  return attributeSocietyCall(request).role;
}

const baseAgent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "You are Omega.", model: "scripted-model", tools: [] };

/** The chat's tool-capable member runners, on a real runtime over the same scripted model (the TUI's wiring). */
function memberRunners(provider: ModelProvider, askPeer = true) {
  const runtime = createOmega({ providers: [provider] }).runtime;
  const common = { runtime, baseAgent, tools: [], sessionId: "soc-s2", workspaceId: "soc-s2" } as const;
  const execute = createToolCapableSocietyMemberRunner(common);
  // B4 made peer review opt-in. This spend fixture explicitly asks through the REAL governed
  // executor context instead of assuming the old automatic post-task review. No response/count is mocked.
  const fixed: typeof execute = async (input) => {
    const answer = await execute(input);
    const peer = input.context.askMemberPeers?.[0];
    if (askPeer && peer !== undefined && input.context.askMember !== undefined) {
      // A budget-refused advisory reply must not discard the member's already finished answer.
      await input.context.askMember(peer.id, "Check the burst and boundary comparison.", answer).catch(() => undefined);
    }
    return answer;
  };
  return { fixed, elastic: createToolCapableElasticMemberRunner(common) };
}

function freshCost(): ChatSessionCost {
  return { inputTokens: 0, outputTokens: 0, usd: 0, priced: false };
}

describe("society spend (SOC-S2): every call of a society turn is counted", () => {
  it.each(["ask", "delegate"] as const)("attributes an actual %s addressee as peer usage", (kind) => {
    // The two actual instruction shapes emitted by core's society-member-ask.ts (not a public export).
    const intro = "You are agent reviewer, the critic of this society. Member author is working on subtask subtask-1: Compare rate limits.";
    const instructions = kind === "ask"
      ? `${intro} author asks you a question. Answer it directly from your expertise and your work in this society; say plainly what you do not know.`
      : `${intro} author hands you a piece of that work. Do it and reply with the result only.`;
    expect(attributeSocietyCall({ agent: { ...baseAgent, name: "worker-reviewer", instructions } })).toEqual({ participant: "reviewer", role: "peer" });
  });

  it("without an explicit peer ask, the current default sends no peer call and admits the next under-budget member", async () => {
    const model = capableModel();
    const result = await runSocietyChatTurn({ text: TASK, provider: model.provider, workerExecutor: memberRunners(model.provider, false).fixed,
      depth: 0, spend: createChatSessionSpend({ cost: freshCost(), getModel: () => "scripted-model", tokenBudget: 500 }).society({ live: true }) });
    expect(model.requests.map(kindOf)).toEqual(["planner", "planner", "member", "member"]);
    expect(result.spendStop).toBe(SESSION_TOKEN_BUDGET_REASON);
    expect(result.usage).toEqual({ inputTokens: 4 * IN, outputTokens: 4 * OUT });
  });
  it("fixed society with tool-capable members (s12): usage equals every request the model received", async () => {
    const model = capableModel();
    const result = await runSocietyChatTurn({ text: TASK, provider: model.provider, workerExecutor: memberRunners(model.provider).fixed, depth: 0 });
    const calls = model.requests.length;
    const memberCalls = model.requests.filter((request) => kindOf(request) === "member").length;
    const peerCalls = model.requests.filter((request) => kindOf(request) === "peer").length;
    expect(memberCalls, "the tool-capable members reached the model").toBeGreaterThanOrEqual(3);
    expect(peerCalls, "peer replies reached the model").toBeGreaterThanOrEqual(1);
    expect(result.usage).toEqual({ inputTokens: calls * IN, outputTokens: calls * OUT });
    const members = result.members ?? [];
    expect(members.reduce((sum, entry) => sum + entry.calls, 0)).toBe(calls);
    expect(members.some((entry) => entry.role === "planner")).toBe(true);
    expect(members.some((entry) => entry.role === "synthesizer")).toBe(true);
    expect(members.filter((entry) => entry.role === "member").map((entry) => entry.participant)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^agent-\d+-/)]),
    );
  });

  it("elastic society with tool-capable members (s13b): the decomposer, every member and the joiner are counted", async () => {
    const model = capableModel();
    const result = await runElasticSocietyChatTurn({ text: TASK, provider: model.provider, memberRunner: memberRunners(model.provider).elastic });
    expect(model.requests.length, "decomposer + 3 members + joiner").toBe(5);
    expect(result.usage).toEqual({ inputTokens: 5 * IN, outputTokens: 5 * OUT });
    expect((result.members ?? []).map((entry) => `${entry.role}:${entry.participant}`)).toEqual(
      expect.arrayContaining(["planner:planner", "member:member 1", "member:member 2", "member:member 3", "synthesizer:synthesizer"]),
    );
  });

  it("elastic society on the text-only member path names each member", async () => {
    const model = capableModel();
    const result = await runElasticSocietyChatTurn({ text: TASK, provider: model.provider });
    expect(result.usage).toEqual({ inputTokens: model.requests.length * IN, outputTokens: model.requests.length * OUT });
    expect((result.members ?? []).filter((entry) => entry.role === "member")).toHaveLength(3);
  });

  it("with live session spend, every call reaches the session cost as it lands (line mode)", async () => {
    const model = capableModel();
    const cost = freshCost();
    const spend = createChatSessionSpend({ cost, getModel: () => "scripted-model" });
    const result = await runSocietyChatTurn({ text: TASK, provider: model.provider, workerExecutor: memberRunners(model.provider).fixed,
      depth: 0, spend: spend.society({ live: true }) });
    expect(cost.inputTokens).toBe(model.requests.length * IN);
    expect(cost.outputTokens).toBe(model.requests.length * OUT);
    expect(result.usage.inputTokens).toBe(cost.inputTokens);
    const settled = spend.settleTurn({ inputTokens: IN, outputTokens: OUT });
    expect(settled.usage).toEqual({ inputTokens: (model.requests.length + 1) * IN, outputTokens: (model.requests.length + 1) * OUT });
    expect(settled.societyStops, "a society that finished did not stop at a budget").toBeUndefined();
  });
});

describe("society spend (SOC-S2): the session budget binds society work", () => {
  it("a fixed society stops at the session token budget before a member call and keeps finished work", async () => {
    const model = capableModel();
    const cost = freshCost();
    // Roster + plan + first member + its peer reply is 640 tokens: past 600, the next member must not start.
    const spend = createChatSessionSpend({ cost, getModel: () => "scripted-model", tokenBudget: 600 });
    const result = await runSocietyChatTurn({ text: TASK, provider: model.provider, workerExecutor: memberRunners(model.provider).fixed,
      depth: 0, spend: spend.society({ live: true }) });
    expect(result.text, "the run's stop reason names the budget").toMatch(/stopped early \([^)]*session token budget\)/);
    expect(result.deliverable).toBe(false);
    expect(result.text, "the finished member's work is kept").toContain("Evidence: a token bucket admits");
    const memberStarts = model.requests.filter((request) => kindOf(request) === "member").length;
    expect(memberStarts, "no member started past the budget").toBe(1);
    expect(model.requests.some((request) => /You merge a team's partial answers/.test(request.agent?.instructions ?? "")), "no synthesis past the budget").toBe(false);
    expect(cost.inputTokens).toBe(model.requests.length * IN);
    expect(spend.settleTurn(undefined).societyStops).toEqual([SESSION_TOKEN_BUDGET_REASON]);
  });

  it("a peer reply past the budget is refused before it reaches the model", async () => {
    const model = capableModel();
    const cost = freshCost();
    // Roster + plan + first member is 480 tokens: past 450, even the first member's peer reply must not be sent.
    const spend = createChatSessionSpend({ cost, getModel: () => "scripted-model", tokenBudget: 450 });
    const result = await runSocietyChatTurn({ text: TASK, provider: model.provider, workerExecutor: memberRunners(model.provider).fixed,
      depth: 0, spend: spend.society({ live: true }) });
    expect(model.requests.map(kindOf)).toEqual(["planner", "planner", "member"]);
    expect(result.text).toContain("Evidence: a token bucket admits");
    expect(result.usage).toEqual({ inputTokens: 3 * IN, outputTokens: 3 * OUT });
  });

  it("an elastic society past the budget starts no further member, makes no join call and returns the finished work", async () => {
    const model = capableModel();
    const cost = freshCost();
    const spend = createChatSessionSpend({ cost, getModel: () => "scripted-model", tokenBudget: 300 });
    const result = await runElasticSocietyChatTurn({ text: TASK, provider: model.provider, maxConcurrent: 1,
      memberRunner: memberRunners(model.provider).elastic, spend: spend.society({ live: true }) });
    expect(model.requests.map((request) => request.agent?.id), "decomposer + one member, then the budget").toHaveLength(2);
    expect(result.deliverable).toBe(false);
    expect(result.text).toContain("elastic society stopped at the session token budget after 1 round");
    expect(result.text).toContain("member answer for");
    expect(result.usage).toEqual({ inputTokens: 2 * IN, outputTokens: 2 * OUT });
    expect(spend.settleTurn(undefined).societyStops).toEqual([SESSION_TOKEN_BUDGET_REASON]);
  });

  it("an elastic society the budget stopped makes no join call over its finished members", async () => {
    const model = capableModel();
    const cost = freshCost();
    // Decomposer + two members is 480 tokens: past 450, the third member is refused and the two parts are not joined.
    const spend = createChatSessionSpend({ cost, getModel: () => "scripted-model", tokenBudget: 450 });
    const result = await runElasticSocietyChatTurn({ text: TASK, provider: model.provider, maxConcurrent: 1,
      memberRunner: memberRunners(model.provider).elastic, spend: spend.society({ live: true }) });
    expect(model.requests.map((request) => request.agent?.id)).toEqual(["elastic-decomposer", "chat-elastic-member", "chat-elastic-member"]);
    expect(result.text).toContain("elastic society stopped at the session token budget");
    expect(result.deliverable).toBe(false);
  });

  it("the TUI form (no live add) counts the society's own usage on top of the session's", async () => {
    const model = capableModel();
    const cost: ChatSessionCost = { inputTokens: 600, outputTokens: 200, usd: 0, priced: false };
    const spend = createChatSessionSpend({ cost, getModel: () => "scripted-model", tokenBudget: 900 });
    const result = await runElasticSocietyChatTurn({ text: TASK, provider: model.provider, maxConcurrent: 1, spend: spend.society() });
    // 800 before the turn; the decomposer makes it 960 > 900: no member starts.
    expect(model.requests).toHaveLength(1);
    expect(result.text).toContain("elastic society stopped at the session token budget");
    expect(cost.inputTokens, "the caller adds the turn's usage itself").toBe(600);
    expect(spend.settleTurn(undefined).societyStops).toEqual([SESSION_TOKEN_BUDGET_REASON]);
  });
});

describe("society spend (SOC-S2 verify H2): members that pass the budget together buy no join or synthesis call", () => {
  const synthesisCalls = (requests: readonly ModelRequest[]): number =>
    requests.filter((request) => /You merge a team's partial answers/.test(request.agent?.instructions ?? "")).length;

  it("an elastic society at the default concurrency: its three members pass the budget together, and no join call follows", async () => {
    const model = capableModel({ delayMs: 20 });
    const cost = freshCost();
    // The decomposer is 160 tokens, under 300, so all three members are admitted together (default concurrency 4)
    // and pass the budget while they run: the join must not be sent past it.
    const spend = createChatSessionSpend({ cost, getModel: () => "scripted-model", tokenBudget: 300 });
    const result = await runElasticSocietyChatTurn({ text: TASK, provider: model.provider,
      memberRunner: memberRunners(model.provider).elastic, spend: spend.society({ live: true }) });
    expect(model.requests.map((request) => request.agent?.id)).toEqual(["elastic-decomposer", "chat-elastic-member", "chat-elastic-member", "chat-elastic-member"]);
    expect(result.deliverable).toBe(false);
    expect(result.text).toContain("elastic society stopped at the session token budget after 1 round");
    expect(result.text, "every finished member's work is kept").toMatch(/\[part 1 — [^\]]+\][\s\S]*\[part 2 — [^\]]+\][\s\S]*\[part 3 — /);
    expect(result.text).not.toContain("Joined:");
    expect(cost.inputTokens).toBe(4 * IN);
    expect(spend.settleTurn(undefined).societyStops).toEqual([SESSION_TOKEN_BUDGET_REASON]);
  });

  it("the same on the text-only member path with the full-screen session form (no live add)", async () => {
    const model = capableModel({ delayMs: 20 });
    const cost = freshCost();
    const spend = createChatSessionSpend({ cost, getModel: () => "scripted-model", tokenBudget: 300 });
    const result = await runElasticSocietyChatTurn({ text: TASK, provider: model.provider, spend: spend.society() });
    expect(model.requests.map((request) => request.agent?.id)).toEqual(["elastic-decomposer", "elastic-member", "elastic-member", "elastic-member"]);
    expect(result.deliverable).toBe(false);
    expect(result.text).toContain("elastic society stopped at the session token budget");
    expect(result.usage).toEqual({ inputTokens: 4 * IN, outputTokens: 4 * OUT });
    expect(spend.settleTurn(undefined).societyStops).toEqual([SESSION_TOKEN_BUDGET_REASON]);
  });

  it("an elastic society under its budget still joins (the check does not stop work the budget allows)", async () => {
    const model = capableModel({ delayMs: 20 });
    const spend = createChatSessionSpend({ cost: freshCost(), getModel: () => "scripted-model", tokenBudget: 100_000 });
    const result = await runElasticSocietyChatTurn({ text: TASK, provider: model.provider,
      memberRunner: memberRunners(model.provider).elastic, spend: spend.society({ live: true }) });
    expect(model.requests.map((request) => request.agent?.id).at(-1)).toBe("elastic-joiner");
    expect(result.deliverable).toBe(true);
    expect(spend.settleTurn(undefined).societyStops).toBeUndefined();
  });

  it("an elastic society whose one member passes the budget needs no join call, so its finished answer is delivered", async () => {
    const model = capableModel({ elasticUnits: ["Study token bucket semantics"] });
    const spend = createChatSessionSpend({ cost: freshCost(), getModel: () => "scripted-model", tokenBudget: 300 });
    const result = await runElasticSocietyChatTurn({ text: TASK, provider: model.provider,
      memberRunner: memberRunners(model.provider).elastic, spend: spend.society({ live: true }) });
    expect(model.requests.map((request) => request.agent?.id)).toEqual(["elastic-decomposer", "chat-elastic-member"]);
    expect(result.deliverable, "nothing was cut: no further call was needed").toBe(true);
    expect(result.text).not.toContain("stopped at the session token budget");
    expect(spend.settleTurn(undefined).societyStops).toBeUndefined();
  });

  it("a fixed society whose independent members pass the budget in one wave makes no synthesis call, and says so", async () => {
    const model = capableModel({ delayMs: 20, independent: true });
    const cost = freshCost();
    // Roster + plan is 320 tokens, under 500, so the three independent members are dispatched in one wave and pass it.
    const spend = createChatSessionSpend({ cost, getModel: () => "scripted-model", tokenBudget: 500 });
    const result = await runSocietyChatTurn({ text: TASK, provider: model.provider, workerExecutor: memberRunners(model.provider).fixed,
      depth: 0, spend: spend.society({ live: true }) });
    expect(model.requests.filter((request) => kindOf(request) === "member"), "the wave's three members ran").toHaveLength(3);
    expect(synthesisCalls(model.requests), "no synthesis past the budget").toBe(0);
    expect(result.deliverable).toBe(false);
    expect(result.text, "the answer names the budget").toMatch(/_Partial result: the team stopped early \(session token budget\)\._/);
    expect(result.text, "the members' finished parts are kept").toContain("Evidence: a token bucket admits");
    expect(cost.inputTokens).toBe(model.requests.length * IN);
    expect(spend.settleTurn(undefined).societyStops).toEqual([SESSION_TOKEN_BUDGET_REASON]);
  });

  it("a fixed society under its budget still synthesizes", async () => {
    const model = capableModel({ delayMs: 20, independent: true });
    const spend = createChatSessionSpend({ cost: freshCost(), getModel: () => "scripted-model", tokenBudget: 100_000 });
    const result = await runSocietyChatTurn({ text: TASK, provider: model.provider, workerExecutor: memberRunners(model.provider).fixed,
      depth: 0, spend: spend.society({ live: true }) });
    expect(synthesisCalls(model.requests)).toBe(1);
    expect(result.text).not.toContain("stopped early");
    expect(spend.settleTurn(undefined).societyStops).toBeUndefined();
  });
});

describe("society spend (SOC-S2 verify M1): the execution diagnostic labels the member runtime's usage", () => {
  it("observed when the tool-capable runner reported its model responses, same-wrapper without a runner", async () => {
    const model = capableModel();
    const result = await runSocietyChatTurn({ text: TASK, provider: model.provider, workerExecutor: memberRunners(model.provider).fixed, depth: 0 });
    expect((result.execution as { usage?: unknown } | undefined)?.usage).toMatchObject({
      inputTokens: model.requests.length * IN, outputTokens: model.requests.length * OUT, nestedRuntime: "observed" });
    const plain = await runSocietyChatTurn({ text: TASK, provider: capableModel().provider, depth: 0 });
    expect((plain.execution as { usage?: unknown } | undefined)?.usage).toMatchObject({ nestedRuntime: "same-wrapper" });
  });
});

describe("society spend (SOC-S2): the session accumulator and the per-member line", () => {
  it("keeps the lead run's reported total (thinking tokens) in the turn's reading, with side calls added (verify H3)", () => {
    const spend = createChatSessionSpend({ cost: freshCost(), getModel: () => "scripted-model" });
    const lead = { inputTokens: 100, outputTokens: 50, totalTokens: 400 };
    const alone = spend.settleTurn(lead).usage;
    expect(alone).toEqual(lead);
    expect(usageTokenCount(alone), "the sentinel reads the lead's own total, as before SOC-S2").toBe(400);
    spend.add({ inputTokens: IN, outputTokens: OUT });
    const withSide = spend.settleTurn(lead).usage;
    expect(withSide).toEqual({ inputTokens: 100 + IN, outputTokens: 50 + OUT, totalTokens: 400 + IN + OUT });
    expect(usageTokenCount(withSide)).toBe(560);
    // The full-screen sentinel merges pending lanes the same way.
    expect(mergeTurnUsage(lead, { inputTokens: IN, outputTokens: OUT })).toEqual(withSide);
    expect(mergeTurnUsage({ inputTokens: 100, outputTokens: 50 }, { inputTokens: IN, outputTokens: OUT }), "no reported total: input plus output")
      .toEqual({ inputTokens: 100 + IN, outputTokens: 50 + OUT });
  });

  it("adds lane usage at once, folds it into the next settled turn and names the budget it passes", () => {
    const cost = freshCost();
    const spend = createChatSessionSpend({ cost, getModel: () => "gemini-3.5-flash", tokenBudget: 400, costBudgetUsd: 1 });
    spend.add({ inputTokens: IN, outputTokens: OUT });
    expect(cost).toMatchObject({ inputTokens: IN, outputTokens: OUT, priced: true });
    expect(spend.blockReason()).toBeUndefined();
    const settled = spend.settleTurn({ inputTokens: IN, outputTokens: OUT });
    expect(settled.usage).toEqual({ inputTokens: 2 * IN, outputTokens: 2 * OUT });
    expect(settled.costUsd).toBeGreaterThan(0);
    expect(spend.takePending()).toBeUndefined();
    expect(spend.blockReason({ inputTokens: IN, outputTokens: OUT })).toBe(SESSION_TOKEN_BUDGET_REASON);
    const usd = createChatSessionSpend({ cost: { inputTokens: 0, outputTokens: 0, usd: 2, priced: true }, getModel: () => "gemini-3.5-flash", costBudgetUsd: 1 });
    expect(usd.blockReason()).toBe("session cost budget");
  });

  it("a counted provider keeps naming the model a dynamic chat provider switched to", () => {
    let id = "model-a";
    const dynamic: ModelProvider = { get id() { return id; }, supports: ["text"], async generate() { return { content: "ok" }; } };
    const counted = createUsageCountingProvider(dynamic);
    id = "model-b";
    expect(counted.id).toBe("model-b");
  });

  it("shows tokens per member in the recap and in the society route receipt ('/society-mode last')", () => {
    const members = [
      { participant: "planner", role: "planner" as const, calls: 2, inputTokens: 240, outputTokens: 80 },
      { participant: "agent-0-analyst", role: "member" as const, calls: 1, inputTokens: 120, outputTokens: 40 },
      { participant: "agent-0-analyst", role: "peer" as const, calls: 1, inputTokens: 120, outputTokens: 40 },
      { participant: "synthesizer", role: "synthesizer" as const, calls: 1, inputTokens: 120, outputTokens: 40 },
    ];
    const line = "tokens in/out 600/200: planner 240/80 · agent-0-analyst 240/80 (incl. 1 peer reply) · synthesizer 120/40";
    expect(formatSocietyParticipantUsage(members)).toBe(line);
    expect(withSocietyUsageRecap("⧉ society recap · 1 agent", members)).toBe(`⧉ society recap · 1 agent\n  ${line}`);
    const receipt = buildChatWorkflowSocietyTurnReceipt({
      choice: { route: "society", reason: "test", signalCount: 0, signals: [] } as never,
      route: { routeMode: "society", source: "override" } as never,
      societyRoute: "fixed",
      tree: { nodes: new Map(), totalAgents: 1, totalTools: 0 },
      text: "answer",
      usage: { inputTokens: 600, outputTokens: 200 },
      members,
    });
    expect(summarizeWorkflowTurnReceipt(receipt)).toContain(`society ${line}`);
  });
});

describe("society spend (S2-spend-b, re-check R4): a fixed society that needs no further call is delivered", () => {
  it("its only part finished past the budget: delivered, with no synthesis call and no stop", async () => {
    const model = capableModel({ oneSubtask: true });
    const cost = freshCost();
    // Roster + plan is 320 tokens, under 400, so the one member starts; it finishes at 480, past the budget. Its
    // answer needs no synthesis call, so nothing is cut and the budget stops nothing.
    const spend = createChatSessionSpend({ cost, getModel: () => "scripted-model", tokenBudget: 400 });
    const result = await runSocietyChatTurn({ text: TASK, provider: model.provider, workerExecutor: memberRunners(model.provider, false).fixed,
      depth: 0, spend: spend.society({ live: true }) });
    expect(model.requests.map(kindOf)).toEqual(["planner", "planner", "member"]);
    expect(cost.inputTokens + cost.outputTokens, "the member finished past the budget").toBeGreaterThan(400);
    expect(result.deliverable).not.toBe(false);
    expect(result.text).toContain("Evidence: a token bucket admits");
    expect(result.text).not.toContain("stopped early");
    expect(result.spendStop).toBeUndefined();
    expect(spend.settleTurn(undefined).societyStops).toBeUndefined();
  });
});

describe("society spend (S2-spend-b, lead ruling 312 (3a)): a fixed society started past the budget sends no roster call", () => {
  it("session 200 of 100 tokens: no roster-planner call, and the answer names the budget as the dispatch block does", async () => {
    const model = capableModel();
    const spend = createChatSessionSpend({ cost: { inputTokens: 150, outputTokens: 50, usd: 0, priced: false }, getModel: () => "scripted-model", tokenBudget: 100 });
    const result = await runSocietyChatTurn({ text: TASK, provider: model.provider, workerExecutor: memberRunners(model.provider).fixed,
      depth: 0, spend: spend.society({ live: true }) });
    expect(model.requests.map((request) => request.agent?.id), "no roster-planner call (or any other)").toEqual([]);
    expect(result.text).toMatch(/the team stopped early \(terminated: session token budget\)/);
    expect(result.deliverable).toBe(false);
    expect(result.spendStop).toBe(SESSION_TOKEN_BUDGET_REASON);
    expect(spend.settleTurn(undefined).societyStops).toEqual([SESSION_TOKEN_BUDGET_REASON]);
  });

  it("the same past --cost-budget-usd: no call, and the answer names the session cost budget", async () => {
    const model = capableModel();
    const spend = createChatSessionSpend({ cost: { inputTokens: 0, outputTokens: 0, usd: 2, priced: true }, getModel: () => "gemini-3.5-flash", costBudgetUsd: 1 });
    const result = await runSocietyChatTurn({ text: TASK, provider: model.provider, depth: 0, spend: spend.society() });
    expect(model.requests).toEqual([]);
    expect(result.text).toMatch(/the team stopped early \(terminated: session cost budget\)/);
    expect(result.spendStop).toBe(SESSION_COST_BUDGET_REASON);
  });

  it("control: the elastic path started past the budget already sends no call (P7)", async () => {
    const model = capableModel();
    const spend = createChatSessionSpend({ cost: { inputTokens: 150, outputTokens: 50, usd: 0, priced: false }, getModel: () => "scripted-model", tokenBudget: 100 });
    const result = await runElasticSocietyChatTurn({ text: TASK, provider: model.provider, spend: spend.society({ live: true }) });
    expect(model.requests).toEqual([]);
    expect(result.text).toContain("elastic society stopped at the session token budget");
    expect(result.spendStop).toBe(SESSION_TOKEN_BUDGET_REASON);
  });

  it("control: a fixed society under its budget still makes its roster call, and a stop for another reason is no spend stop", async () => {
    const model = capableModel();
    const spend = createChatSessionSpend({ cost: freshCost(), getModel: () => "scripted-model", tokenBudget: 100_000 });
    const result = await runSocietyChatTurn({ text: TASK, provider: model.provider, depth: 0, spend: spend.society({ live: true }),
      getWorkBlockReason: () => "tool_budget_exhausted" });
    expect(model.requests[0]?.agent?.id).toBe("society-roster-planner");
    expect(result.text).toMatch(/stopped early \(terminated: tool_budget_exhausted\)/);
    expect(result.spendStop, "another not-deliverable reason is never a spend stop").toBeUndefined();
    expect(spend.settleTurn(undefined).societyStops).toBeUndefined();
  });
});

describe("society spend (S2-spend-b, lead ruling 312 (3b)): the society check counts billed tokens and the sentinel's price", () => {
  /** Line mode's wiring (`chat-command.ts`): the session settles each lead turn into the sentinel, and the spend reads it. */
  function lineSession(options: { readonly tokenBudget?: number; readonly costBudgetUsd?: number; readonly model?: string; readonly cost?: ChatSessionCost } = {}) {
    const sentinel = new ChatSentinel({
      ...(options.tokenBudget !== undefined ? { tokenBudget: options.tokenBudget } : {}),
      ...(options.costBudgetUsd !== undefined ? { costBudgetUsd: options.costBudgetUsd } : {}),
    });
    const cost = options.cost ?? freshCost();
    const model = options.model ?? "scripted-model";
    const spend = createChatSessionSpend({ cost, getModel: () => model, billed: () => sentinel.status,
      ...(options.tokenBudget !== undefined ? { tokenBudget: options.tokenBudget } : {}),
      ...(options.costBudgetUsd !== undefined ? { costBudgetUsd: options.costBudgetUsd } : {}) });
    const leadTurn = (usage: { inputTokens: number; outputTokens: number; totalTokens?: number }, turn = 1) => {
      const settled = spend.settleTurn(usage);
      const tokens = usageTokenCount(settled.usage);
      return sentinel.observe({ turn, actionSignature: "", progressed: true,
        ...(tokens !== undefined ? { tokens } : {}), ...(settled.costUsd !== undefined ? { costUsd: settled.costUsd } : {}) });
    };
    return { sentinel, spend, cost, leadTurn };
  }

  it("a lead run of 120 in / 40 out / 410 total (250 thinking) with --token-budget 300: the sentinel says exceeded, and a later society starts no member", async () => {
    const session = lineSession({ tokenBudget: 300 });
    const status = session.leadTurn({ inputTokens: IN, outputTokens: OUT, totalTokens: 410 });
    expect(sentinelBudgetExceeded(status, { tokenBudget: 300 }), "the sentinel counts the billed 410").toBe(true);
    expect(session.cost.inputTokens + session.cost.outputTokens, "/cost shows input plus output").toBe(160);
    const elastic = capableModel();
    const elasticResult = await runElasticSocietyChatTurn({ text: TASK, provider: elastic.provider,
      memberRunner: memberRunners(elastic.provider).elastic, spend: session.spend.society({ live: true }) });
    expect(elastic.requests, "the elastic society starts nothing").toEqual([]);
    expect(elasticResult.spendStop).toBe(SESSION_TOKEN_BUDGET_REASON);
    const fixed = capableModel();
    const fixedResult = await runSocietyChatTurn({ text: TASK, provider: fixed.provider, workerExecutor: memberRunners(fixed.provider).fixed,
      depth: 0, spend: session.spend.society({ live: true }) });
    expect(fixed.requests, "the fixed society starts nothing").toEqual([]);
    expect(fixedResult.spendStop).toBe(SESSION_TOKEN_BUDGET_REASON);
  });

  it("the full-screen form (no live add) reads the same billed total, with the society's own usage on top", async () => {
    const session = lineSession({ tokenBudget: 600 });
    session.leadTurn({ inputTokens: IN, outputTokens: OUT, totalTokens: 410 });
    const model = capableModel();
    // 410 billed before the turn; the decomposer makes it 570, under 600, and the first member 730: the second stops.
    const result = await runElasticSocietyChatTurn({ text: TASK, provider: model.provider, maxConcurrent: 1, spend: session.spend.society() });
    expect(model.requests.map((request) => request.agent?.id)).toEqual(["elastic-decomposer", "elastic-member"]);
    expect(result.spendStop).toBe(SESSION_TOKEN_BUDGET_REASON);
  });

  it("side calls added since the last settle count on top of the sentinel's total and price", () => {
    const session = lineSession({ tokenBudget: 500 });
    session.leadTurn({ inputTokens: IN, outputTokens: OUT, totalTokens: 410 });
    expect(session.spend.blockReason()).toBeUndefined();
    session.spend.add({ inputTokens: IN, outputTokens: OUT });
    expect(session.spend.blockReason(), "410 + 160 passes 500").toBe(SESSION_TOKEN_BUDGET_REASON);
    // Price the fixture with the shipped rate, not an obsolete $0.15/M assumption: the lead costs one
    // unit, the budget allows 1.25, and the side call adds 0.5. Both sides of the budget stay exercised.
    const leadPrice = estimateChatTurnCostUsd("gemini-3.5-flash", { inputTokens: 1_000_000, outputTokens: 0 })!;
    expect(leadPrice).toBeGreaterThan(0);
    const usd = lineSession({ costBudgetUsd: leadPrice * 1.25, model: "gemini-3.5-flash" });
    usd.leadTurn({ inputTokens: 1_000_000, outputTokens: 0 });
    expect(usd.spend.blockReason()).toBeUndefined();
    usd.spend.add({ inputTokens: 500_000, outputTokens: 0 });
    expect(usd.spend.blockReason(), "the lead plus the side call passes the cost budget").toBe(SESSION_COST_BUDGET_REASON);
  });

  it("the cost budget reads the sentinel's price: a session cost the surface left unpriced still stops the society", async () => {
    // The full-screen surface prices its own cost with the CLI table only, so a claude model's /cost stays unpriced,
    // while the sentinel prices each turn with the union (`estimateChatTurnCostUsd`). The society must follow the sentinel.
    const model = "claude-sonnet-4-6";
    const lead = { inputTokens: 1_000_000, outputTokens: 0 };
    expect(estimateChatTurnCostUsd(model, lead), "the sentinel can price this model").toBeGreaterThan(1);
    const sentinel = new ChatSentinel({ costBudgetUsd: 1 });
    const cost: ChatSessionCost = { inputTokens: lead.inputTokens, outputTokens: 0, usd: 0, priced: false };
    const spend = createChatSessionSpend({ cost, getModel: () => model, costBudgetUsd: 1, billed: () => sentinel.status });
    sentinel.observe({ turn: 1, actionSignature: "", progressed: true, tokens: lead.inputTokens, costUsd: estimateChatTurnCostUsd(model, lead)! });
    expect(sentinelBudgetExceeded(sentinel.status, { costBudgetUsd: 1 })).toBe(true);
    const society = capableModel();
    const result = await runElasticSocietyChatTurn({ text: TASK, provider: society.provider, spend: spend.society() });
    expect(society.requests).toEqual([]);
    expect(result.spendStop).toBe(SESSION_COST_BUDGET_REASON);
  });

  it("control: a lead that reports no totalTokens is counted as input plus output, as before", async () => {
    const session = lineSession({ tokenBudget: 300 });
    const status = session.leadTurn({ inputTokens: IN, outputTokens: OUT });
    expect(sentinelBudgetExceeded(status, { tokenBudget: 300 })).toBe(false);
    expect(session.spend.blockReason()).toBeUndefined();
    const model = capableModel();
    await runElasticSocietyChatTurn({ text: TASK, provider: model.provider, maxConcurrent: 1, spend: session.spend.society({ live: true }) });
    // 160 before the turn; the decomposer makes it 320, past 300: no member starts, as at the parent.
    expect(model.requests.map((request) => request.agent?.id)).toEqual(["elastic-decomposer"]);
  });
});

describe("society spend (S2-spend-b): the result names a spend stop and nothing else", () => {
  it("a fixed or elastic society stopped by the budget carries spendStop; one under the budget does not", async () => {
    const stopped = capableModel();
    const stoppedResult = await runSocietyChatTurn({ text: TASK, provider: stopped.provider, workerExecutor: memberRunners(stopped.provider).fixed,
      depth: 0, spend: createChatSessionSpend({ cost: freshCost(), getModel: () => "scripted-model", tokenBudget: 600 }).society({ live: true }) });
    expect(stoppedResult.spendStop).toBe(SESSION_TOKEN_BUDGET_REASON);
    const elastic = capableModel({ delayMs: 20 });
    const elasticResult = await runElasticSocietyChatTurn({ text: TASK, provider: elastic.provider,
      spend: createChatSessionSpend({ cost: freshCost(), getModel: () => "scripted-model", tokenBudget: 300 }).society() });
    expect(elasticResult.spendStop).toBe(SESSION_TOKEN_BUDGET_REASON);
    const free = capableModel();
    const freeResult = await runSocietyChatTurn({ text: TASK, provider: free.provider, depth: 0,
      spend: createChatSessionSpend({ cost: freshCost(), getModel: () => "scripted-model", tokenBudget: 100_000 }).society({ live: true }) });
    expect(freeResult.spendStop).toBeUndefined();
  });
});

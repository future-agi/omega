/**
 * Spend per part: each `subtaskExecution` row says what that subtask's member runs spent (every attempt and the owner's
 * revision after a peer's review included), and `societySpend` says what the society's own calls spent, by kind (the
 * planner, peer replies, the integrating step, the completion check). Under a shared spend ledger the rows and
 * `societySpend` add up to what the ledger charged: also when two members of one wave run at the same time, each in its
 * own copy of the work directory, when a reply reports no usage (the reservation's charge, marked estimated), and on a
 * planning-timeout result. A subtask's completion event in the trace and its live `member.completed` event carry its
 * spend. Providers that report no usage give no spend fields. Public `@omega/core` surface only; scripted members, a
 * scripted planner and real temporary directories.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  runSociety,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type SocietyRunResult,
  type SocietyRuntimeOptions,
  type SocietySpend,
} from "./index.js";
import { createMockEmergenceProvider } from "./testing.js";

const CANDIDATES = [
  { id: "ana", name: "Ana", capabilities: "research gather information explore planning" },
  { id: "bo", name: "Bo", capabilities: "implement write code build execute" },
];
const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "implementer", description: "implement write code", required: true },
];

/** Two parts and the package subtask that joins them. */
const PARTS_PLAN = [
  { id: "parser", objective: "Write the CSV parser module", role: "implement", dependsOn: [], successCriterion: "a parser module" },
  { id: "formatter", objective: "Write the CSV formatter module", role: "implement", dependsOn: [], successCriterion: "a formatter module" },
  {
    id: "join", objective: "Join the parser and the formatter into one CSV tool", role: "package", dependsOn: ["parser", "formatter"],
    successCriterion: "one tool",
  },
];
/** Two parts that depend on no other: one wave, run one after another at the default width of 1 and at once at a width of 2. */
const TWO_PARTS_PLAN = [
  { id: "one", objective: "Summarize chapter one of the report", role: "explore", dependsOn: [], successCriterion: "chapter one summarized" },
  { id: "two", objective: "Summarize chapter two of the report", role: "implement", dependsOn: [], successCriterion: "chapter two summarized" },
];
/** The plan the peer-review conformance test uses: a pick, then the record written from it. */
const REVIEW_PLAN = [
  { id: "pick", objective: "Pick a message queue for 200 events per second", role: "explore", dependsOn: [], successCriterion: "names one queue" },
  { id: "write", objective: "Write the decision record from the pick", role: "implement", dependsOn: ["pick"], successCriterion: "one record" },
];

// The society planner's system prompt (society-goal-planner.ts) and a peer's instructions (society-peer-review.ts).
const PLANNER = "You are the planner for a society of agents";
const PEER = "Respond to peer negotiation from";
// The instructions of the host's own integrating step and completion check in these tests.
const INTEGRATE = "Join the parts into one answer";
const CHECK = "Check the joined answer";
/** Priced at $1 a token: every charge is a whole number of dollars, so the sums are exact in any order. */
const ONE_DOLLAR_A_TOKEN = { inputPerMillionUsd: 1_000_000, outputPerMillionUsd: 1_000_000 };

type Usage = { readonly inputTokens: number; readonly outputTokens: number; readonly totalTokens: number };
const usage = (inputTokens: number, outputTokens: number): Usage => ({ inputTokens, outputTokens, totalTokens: inputTokens + outputTokens });
/** The spend of calls served `usages`, as a row reports it; `priced` adds the ledger's charge at $1 a token. */
const spendOf = (usages: readonly Usage[], priced: boolean): SocietySpend => {
  const inputTokens = usages.reduce((sum, used) => sum + used.inputTokens, 0);
  const outputTokens = usages.reduce((sum, used) => sum + used.outputTokens, 0);
  return {
    modelCalls: usages.length, inputTokens, outputTokens, totalTokens: inputTokens + outputTokens,
    ...(priced ? { costUsd: inputTokens + outputTokens } : {}),
  };
};

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? String(part.text) : "")).join("");
const systemOf = (req: ModelRequest): string =>
  [req.agent.instructions, ...req.messages.filter((m) => m.role === "system").map((m) => textOf(m.content))].join("\n");

/**
 * Who a request is for: the planner, a peer's reply, the host's integrating step or completion check, a member's run of
 * a subtask (by its id), or another call.
 */
function callerOf(req: ModelRequest): string {
  const system = systemOf(req);
  if (system.includes(PLANNER)) return "planner";
  if (system.includes(PEER)) return "peer";
  if (system.includes(INTEGRATE)) return "integrate";
  if (system.includes(CHECK)) return "check";
  return /Complete subtask (\S+?):/u.exec(system)?.[1] ?? "other";
}

/**
 * A scripted model. The nth request (from 1) of each caller gets `answer(caller, nth)`, which may wait. `calls` keeps
 * every caller in the order its call was made. With `budgetable`, a hard spend ledger accepts it: it is paid, honors
 * maxOutputTokens and bounds a request's input at 5 tokens.
 */
function scriptedModel(answer: (caller: string, nth: number) => ModelResponse | Promise<ModelResponse>, budgetable: boolean) {
  const calls: string[] = [];
  const nth = new Map<string, number>();
  const provider: ModelProvider = {
    id: "spend-model",
    supports: ["text"],
    ...(budgetable ? { billing: "paid" as const, honorsMaxOutputTokens: true, hardBudget: { estimateInputTokens: () => 5 } } : {}),
    generate: async (req) => {
      const caller = callerOf(req);
      calls.push(caller);
      const count = (nth.get(caller) ?? 0) + 1;
      nth.set(caller, count);
      return answer(caller, count);
    },
  };
  return { provider, calls };
}

function options(over: Partial<SocietyRuntimeOptions>): SocietyRuntimeOptions {
  return { roles: ROLES, emergenceProvider: createMockEmergenceProvider(), askMember: false, ...over };
}

type Row = NonNullable<SocietyRunResult["subtaskExecution"]>[number];
const rows = (result: SocietyRunResult): readonly Row[] => result.subtaskExecution ?? [];
/** What the rows and the society's own number add up to, in the ledger's own shape. */
const total = (result: SocietyRunResult) => {
  const spends = [...rows(result).map((row) => row.spend), result.societySpend];
  const sum = (field: "inputTokens" | "outputTokens" | "totalTokens" | "costUsd"): number =>
    spends.reduce((acc, spend) => acc + (spend?.[field] ?? 0), 0);
  return { inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"), totalTokens: sum("totalTokens"), usd: sum("costUsd") };
};
type Completion = { kind: string; message?: { intent?: string; to?: { id?: string }; metadata?: Record<string, unknown> } };
/** Each subtask's completion event in the trace (the member's response to the coordinator), by subtask id. */
const completions = (result: SocietyRunResult): Map<string, Record<string, unknown>> => new Map(
  (result.trace.events as readonly Completion[])
    .filter((event) => event.kind === "agent.message.sent" && event.message?.intent === "response" && event.message?.to?.id === "sr-coordinator")
    .map((event): [string, Record<string, unknown>] => [String(event.message?.metadata?.["subtaskId"]), event.message?.metadata ?? {}]),
);
/** Each live `member.completed` event (`onMemberEvent`), as a plain record, in the order they were sent. */
function completedEvents(): { readonly events: Record<string, unknown>[]; readonly onMemberEvent: NonNullable<SocietyRuntimeOptions["onMemberEvent"]> } {
  const events: Record<string, unknown>[] = [];
  return { events, onMemberEvent: (event) => { if (event.kind === "member.completed") events.push({ ...event }); } };
}

/** The plan of TWO_PARTS_PLAN, as the planner answers it. */
const TWO_PARTS_ANSWER = JSON.stringify({ mode: "society", rationale: "one chapter each", subtasks: TWO_PARTS_PLAN });

/** A request as a host's own run sends it on the shared ledger, not through core. */
const hostRequest = (instructions: string, content: string): ModelRequest => ({
  agent: { id: "member", name: "member", instructions, model: "spend-model" },
  messages: [{ role: "user", content }],
  tools: [],
  modalities: ["text"],
}) as unknown as ModelRequest;

/**
 * A workerExecutor whose member makes one call of its own on the shared ledger (as the harness's member runner does),
 * and returns its reply. `directories` records the work directory each subtask's member was given.
 */
function ledgerExecutor(
  budgeted: ModelProvider,
  directories?: Map<string, string | undefined>,
): NonNullable<SocietyRuntimeOptions["workerExecutor"]> {
  return async ({ subtaskId, objective, context }) => {
    directories?.set(subtaskId, context.workDirectory);
    return String((await budgeted.generate(hostRequest(`Complete subtask ${subtaskId}: ${objective}`, objective))).content);
  };
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Waits `count` turns of the event loop: the bound on every wait below, so a run that never overlaps fails, not hangs. */
async function turns(count: number): Promise<void> {
  for (let index = 0; index < count; index++) await new Promise<void>((done) => setImmediate(done));
}

const made: string[] = [];
function tempDirectory(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  made.push(path);
  return path;
}
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("spend per part under a shared spend ledger", () => {
  it("each row is its member's calls, societySpend holds the planner's call, the rows and societySpend add up to the ledger, and each completion event carries its part's spend", async () => {
    const ledger = createSpendBudgetLedger({ id: "team", policy: { maxRunTokens: 100_000, priceTable: { "spend-model": ONE_DOLLAR_A_TOKEN } } });
    const served: Record<string, Usage> = { planner: usage(40, 10), parser: usage(100, 20), formatter: usage(200, 30), join: usage(300, 40) };
    const model = scriptedModel((caller) => {
      if (caller === "planner") {
        return { content: JSON.stringify({ mode: "society", rationale: "two parts and their join", subtasks: PARTS_PLAN }), usage: served["planner"]! };
      }
      const used = served[caller];
      return used !== undefined ? { content: `${caller}: done as asked.`, usage: used } : { content: "ok", usage: usage(2, 1) };
    }, true);
    const budgeted = createSpendBudgetedModelProvider(model.provider, ledger);

    const result = await runSociety("Write a CSV tool in two modules and join them", CANDIDATES, { societyId: "spend-ledger" },
      options({ workerProvider: budgeted, decompositionProvider: budgeted }));

    expect(result.status).toBe("completed");
    expect(model.calls).toEqual(["planner", "parser", "formatter", "join"]);
    expect(rows(result).map((row) => [row.subtaskId, row.spend])).toStrictEqual([
      ["parser", spendOf([served["parser"]!], true)],
      ["formatter", spendOf([served["formatter"]!], true)],
      ["join", spendOf([served["join"]!], true)],
    ]);
    expect(result.societySpend).toStrictEqual({ ...spendOf([served["planner"]!], true), byKind: { planner: spendOf([served["planner"]!], true) } });
    expect(ledger.snapshot()).toStrictEqual({ inputTokens: 640, outputTokens: 100, totalTokens: 740, usd: 740 });
    expect(total(result)).toStrictEqual(ledger.snapshot());
    const events = completions(result);
    for (const row of rows(result)) expect(events.get(row.subtaskId)?.["spend"]).toStrictEqual(row.spend);
  });

  it("a workerExecutor member's own calls on the shared ledger are its part's spend, and the rows and societySpend add up to the ledger", async () => {
    const ledger = createSpendBudgetLedger({ id: "team-executor", policy: { maxRunTokens: 100_000, priceTable: { "spend-model": ONE_DOLLAR_A_TOKEN } } });
    const served: Record<string, Usage> = { planner: usage(40, 10), one: usage(100, 20), two: usage(200, 30) };
    const model = scriptedModel((caller) => caller === "planner"
      ? { content: JSON.stringify({ mode: "society", rationale: "one chapter each", subtasks: TWO_PARTS_PLAN }), usage: served["planner"]! }
      : { content: `chapter ${caller} summary`, usage: served[caller] ?? usage(2, 1) }, true);
    const budgeted = createSpendBudgetedModelProvider(model.provider, ledger);
    // A host's member run makes its own call on the shared ledger (as the harness's member runner does), not through core.
    const workerExecutor: NonNullable<SocietyRuntimeOptions["workerExecutor"]> = async ({ subtaskId, objective }) => {
      const request = {
        agent: { id: "member", name: "member", instructions: `Complete subtask ${subtaskId}: ${objective}`, model: "spend-model" },
        messages: [{ role: "user", content: objective }],
        tools: [],
        modalities: ["text"],
      } as unknown as ModelRequest;
      return String((await budgeted.generate(request)).content);
    };

    const result = await runSociety("Summarize chapters one and two of the report", CANDIDATES, { societyId: "spend-executor" },
      options({ decompositionProvider: budgeted, workerExecutor, workerExecutorSpendLedgerId: ledger.id }));

    expect(result.status).toBe("completed");
    expect(model.calls).toEqual(["planner", "one", "two"]);
    expect(rows(result).map((row) => [row.subtaskId, row.spend])).toStrictEqual([
      ["one", spendOf([served["one"]!], true)],
      ["two", spendOf([served["two"]!], true)],
    ]);
    expect(result.societySpend?.byKind).toStrictEqual({ planner: spendOf([served["planner"]!], true) });
    expect(ledger.snapshot()).toStrictEqual({ inputTokens: 340, outputTokens: 60, totalTokens: 400, usd: 400 });
    expect(total(result)).toStrictEqual(ledger.snapshot());
  });

  it("when the first part spends the budget, the host's admission stops the run before the second part: the result names the budget, the second part has no spend, and the rows and societySpend still add up to the ledger", async () => {
    const LIMIT = 100;
    const ledger = createSpendBudgetLedger({ id: "team-stop", policy: { maxRunTokens: LIMIT, priceTable: { "spend-model": ONE_DOLLAR_A_TOKEN } } });
    const model = scriptedModel((caller) => {
      if (caller === "planner") {
        return { content: JSON.stringify({ mode: "society", rationale: "one chapter each", subtasks: TWO_PARTS_PLAN }), usage: usage(40, 10) };
      }
      // Part one's reply takes what is left of the budget.
      const left = LIMIT - ledger.snapshot().totalTokens;
      return { content: `chapter ${caller} summary`, usage: usage(left - 1, 1) };
    }, true);
    const budgeted = createSpendBudgetedModelProvider(model.provider, ledger);
    // The admission a host gives a team with a spend budget (the harness's teamWorkBlock): spent once under 2 tokens are left.
    const reason = `spendBudget:maxRunTokens:${LIMIT}`;
    const getWorkBlockReason = (): string | undefined => (LIMIT - ledger.snapshot().totalTokens < 2 ? reason : undefined);

    const result = await runSociety("Summarize chapters one and two of the report", CANDIDATES, { societyId: "spend-stop" },
      options({ workerProvider: budgeted, decompositionProvider: budgeted, getWorkBlockReason }));

    expect(model.calls).toEqual(["planner", "one"]);
    expect(result.terminatedBy).toBe(reason);
    expect(rows(result).map((row) => [row.subtaskId, row.state, row.attempts, row.spend])).toStrictEqual([
      ["one", "done", 1, spendOf([usage(49, 1)], true)],
      ["two", "pending", 0, undefined],
    ]);
    expect(rows(result)[1]).not.toHaveProperty("spend");
    expect(result.societySpend?.byKind).toStrictEqual({ planner: spendOf([usage(40, 10)], true) });
    expect(ledger.snapshot()).toStrictEqual({ inputTokens: 89, outputTokens: 11, totalTokens: LIMIT, usd: LIMIT });
    expect(total(result)).toStrictEqual(ledger.snapshot());
  });

  it("two members of one wave run at the same time, each in its own copy of the work directory: each row is its own member's call, and the rows and societySpend add up to the ledger", async () => {
    const task = tempDirectory("soc-spend-task-");
    const copies = tempDirectory("soc-spend-copies-");
    const ledger = createSpendBudgetLedger({ id: "team-wide", policy: { maxRunTokens: 100_000, priceTable: { "spend-model": ONE_DOLLAR_A_TOKEN } } });
    const served: Record<string, Usage> = { planner: usage(40, 10), one: usage(100, 20), two: usage(200, 30) };
    // Part two's call is made once part one's is open, and part one's reply waits until part two's call has settled:
    // both calls are in flight at once, whichever member reaches the model first.
    const oneOpen = deferred();
    const twoSettled = deferred();
    let twoReplied = false;
    let inFlight = 0;
    let peak = 0;
    // The total the ledger charged for each attempt, in the order it settled them.
    const settled: number[] = [];
    ledger.subscribe((event) => {
      if (event.kind !== "settled") return;
      settled.push(event.settlement.chargedSpend.totalTokens);
      if (twoReplied) twoSettled.resolve();
    });
    const model = scriptedModel(async (caller) => {
      if (caller === "planner") return { content: TWO_PARTS_ANSWER, usage: served["planner"]! };
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        if (caller === "one") {
          oneOpen.resolve();
          await Promise.race([twoSettled.promise, turns(400)]);
        } else {
          await Promise.race([oneOpen.promise, turns(200)]);
          twoReplied = true;
        }
        return { content: `chapter ${caller} summary`, usage: served[caller] ?? usage(2, 1) };
      } finally {
        inFlight -= 1;
      }
    }, true);
    const budgeted = createSpendBudgetedModelProvider(model.provider, ledger);
    const directories = new Map<string, string | undefined>();

    const result = await runSociety("Summarize chapters one and two of the report", CANDIDATES, { societyId: "spend-wide" }, options({
      decompositionProvider: budgeted,
      workerExecutor: ledgerExecutor(budgeted, directories),
      workerExecutorSpendLedgerId: ledger.id,
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
    }));

    expect(result.status).toBe("completed");
    expect(model.calls[0]).toBe("planner");
    expect(model.calls.slice(1).sort()).toEqual(["one", "two"]);
    // Both calls were open at once, and part two's settled while part one's was still open.
    expect(peak).toBe(2);
    expect(settled).toEqual([50, 230, 120]);
    // Two members, each in its own copy: the wave did not fall back to one member at a time.
    expect(new Set(rows(result).map((row) => row.assignee)).size).toBe(2);
    expect(result.workDirectory?.sequentialWaves).toEqual([]);
    expect(directories.get("one")).toBeDefined();
    expect(directories.get("two")).toBeDefined();
    expect(new Set([task, directories.get("one"), directories.get("two")]).size).toBe(3);
    expect(rows(result).map((row) => [row.subtaskId, row.spend])).toStrictEqual([
      ["one", spendOf([served["one"]!], true)],
      ["two", spendOf([served["two"]!], true)],
    ]);
    expect(result.societySpend).toStrictEqual({ ...spendOf([served["planner"]!], true), byKind: { planner: spendOf([served["planner"]!], true) } });
    expect(ledger.snapshot()).toStrictEqual({ inputTokens: 340, outputTokens: 60, totalTokens: 400, usd: 400 });
    expect(total(result)).toStrictEqual(ledger.snapshot());
    const events = completions(result);
    for (const row of rows(result)) expect(events.get(row.subtaskId)?.["spend"]).toStrictEqual(row.spend);
  }, 60_000);

  it("a member's call whose reply reports no usage is charged its reservation: the row carries that charge marked estimated, and the rows and societySpend still add up to the ledger", async () => {
    // Each call reserves its 5 input tokens and the policy's 50 output tokens; a reply that reports no usage is charged that.
    const ledger = createSpendBudgetLedger({
      id: "team-estimated", policy: { maxRunTokens: 100_000, reserveOutputTokens: 50, priceTable: { "spend-model": ONE_DOLLAR_A_TOKEN } },
    });
    const served: Record<string, Usage> = { planner: usage(40, 10), one: usage(100, 20) };
    const model = scriptedModel((caller) => {
      if (caller === "planner") return { content: TWO_PARTS_ANSWER, usage: served["planner"]! };
      const used = served[caller];
      // Part two's reply reports no usage.
      return used !== undefined ? { content: `chapter ${caller} summary`, usage: used } : { content: `chapter ${caller} summary` };
    }, true);
    const budgeted = createSpendBudgetedModelProvider(model.provider, ledger);

    const result = await runSociety("Summarize chapters one and two of the report", CANDIDATES, { societyId: "spend-estimated" },
      options({ decompositionProvider: budgeted, workerExecutor: ledgerExecutor(budgeted), workerExecutorSpendLedgerId: ledger.id }));

    expect(result.status).toBe("completed");
    expect(model.calls).toEqual(["planner", "one", "two"]);
    const reservation: SocietySpend = { modelCalls: 1, inputTokens: 5, outputTokens: 50, totalTokens: 55, costUsd: 55, estimated: true };
    expect(rows(result).map((row) => [row.subtaskId, row.spend])).toStrictEqual([
      ["one", spendOf([served["one"]!], true)],
      ["two", reservation],
    ]);
    expect(result.societySpend).toStrictEqual({ ...spendOf([served["planner"]!], true), byKind: { planner: spendOf([served["planner"]!], true) } });
    expect(ledger.snapshot()).toStrictEqual({ inputTokens: 145, outputTokens: 80, totalTokens: 225, usd: 225 });
    expect(total(result)).toStrictEqual(ledger.snapshot());
    expect(completions(result).get("two")?.["spend"]).toStrictEqual(reservation);
  });

  it("the integrating step's call is under societySpend.byKind.integration and the completion check's under byKind.judges, in no row, and the rows and societySpend add up to the ledger", async () => {
    const ledger = createSpendBudgetLedger({ id: "team-judged", policy: { maxRunTokens: 100_000, priceTable: { "spend-model": ONE_DOLLAR_A_TOKEN } } });
    const served: Record<string, Usage> = {
      planner: usage(40, 10), one: usage(100, 20), two: usage(200, 30), integrate: usage(60, 6), check: usage(7, 1),
    };
    const model = scriptedModel((caller) => (caller === "planner"
      ? { content: TWO_PARTS_ANSWER, usage: served["planner"]! }
      : { content: `${caller}: chapters one and two summarized`, usage: served[caller] ?? usage(2, 1) }), true);
    const budgeted = createSpendBudgetedModelProvider(model.provider, ledger);

    const result = await runSociety("Summarize chapters one and two of the report", CANDIDATES, { societyId: "spend-judged" }, options({
      decompositionProvider: budgeted,
      workerExecutor: ledgerExecutor(budgeted),
      workerExecutorSpendLedgerId: ledger.id,
      // The host's integrating step (a rewrite) and its completion check each make one call of their own on the shared ledger.
      integratorMode: "rewrite",
      integrate: async (input) => String((await budgeted.generate(hostRequest(INTEGRATE, input.joinedArtifact))).content),
      completionCheck: async (input) => {
        await budgeted.generate(hostRequest(CHECK, input.answer));
        return { passed: true };
      },
    }));

    expect(model.calls).toEqual(["planner", "one", "two", "integrate", "check"]);
    expect(result.integration?.outcome).toBe("integrated");
    expect(result.completionCheck?.passed).toBe(true);
    expect(result.status).toBe("completed");
    expect(rows(result).map((row) => [row.subtaskId, row.spend])).toStrictEqual([
      ["one", spendOf([served["one"]!], true)],
      ["two", spendOf([served["two"]!], true)],
    ]);
    expect(result.societySpend).toStrictEqual({
      ...spendOf([served["planner"]!, served["integrate"]!, served["check"]!], true),
      byKind: {
        planner: spendOf([served["planner"]!], true),
        integration: spendOf([served["integrate"]!], true),
        judges: spendOf([served["check"]!], true),
      },
    });
    expect(ledger.snapshot()).toStrictEqual({ inputTokens: 407, outputTokens: 67, totalTokens: 474, usd: 474 });
    expect(total(result)).toStrictEqual(ledger.snapshot());
  });

  it("when planning runs out of time after the planner's call, the planning-timeout result still carries societySpend, and it adds up to the ledger", async () => {
    const ledger = createSpendBudgetLedger({ id: "team-planning", policy: { maxRunTokens: 100_000, priceTable: { "spend-model": ONE_DOLLAR_A_TOKEN } } });
    const planner = usage(40, 10);
    const model = scriptedModel(() => ({ content: TWO_PARTS_ANSWER, usage: planner }), true);
    const budgeted = createSpendBudgetedModelProvider(model.provider, ledger);
    // The plan's review waits past the run's clock, so planning runs out of time after the planner's call was charged.
    const review = deferred();

    const result = await runSociety("Summarize chapters one and two of the report", CANDIDATES, { societyId: "spend-planning" }, options({
      workerProvider: budgeted,
      decompositionProvider: budgeted,
      termination: { maxWallClockMs: 200, perSubtaskMs: 5_000 },
      reviewPlan: async () => {
        await review.promise;
        return { decision: "approve" as const };
      },
    })).finally(() => review.resolve());

    expect(model.calls).toEqual(["planner"]);
    expect(result.status).toBe("failed");
    expect(result.terminatedBy).toBe("maxWallClockMs:200");
    expect(result.subtaskExecution).toEqual([]);
    expect(result.societySpend).toStrictEqual({ ...spendOf([planner], true), byKind: { planner: spendOf([planner], true) } });
    expect(ledger.snapshot()).toStrictEqual({ inputTokens: 40, outputTokens: 10, totalTokens: 50, usd: 50 });
    expect(total(result)).toStrictEqual(ledger.snapshot());
  });

  it("each live member.completed event carries its part's spend, the same as its row and its completion event in the trace", async () => {
    const ledger = createSpendBudgetLedger({ id: "team-live", policy: { maxRunTokens: 100_000, priceTable: { "spend-model": ONE_DOLLAR_A_TOKEN } } });
    const served: Record<string, Usage> = { planner: usage(40, 10), one: usage(100, 20), two: usage(200, 30) };
    const model = scriptedModel((caller) => (caller === "planner"
      ? { content: TWO_PARTS_ANSWER, usage: served["planner"]! }
      : { content: `chapter ${caller} summary`, usage: served[caller] ?? usage(2, 1) }), true);
    const budgeted = createSpendBudgetedModelProvider(model.provider, ledger);
    const live = completedEvents();

    const result = await runSociety("Summarize chapters one and two of the report", CANDIDATES, { societyId: "spend-live" }, options({
      decompositionProvider: budgeted,
      workerExecutor: ledgerExecutor(budgeted),
      workerExecutorSpendLedgerId: ledger.id,
      onMemberEvent: live.onMemberEvent,
    }));

    expect(result.status).toBe("completed");
    expect(live.events.map((event) => [event["subtaskId"], event["spend"]])).toStrictEqual([
      ["one", spendOf([served["one"]!], true)],
      ["two", spendOf([served["two"]!], true)],
    ]);
    const events = completions(result);
    for (const row of rows(result)) {
      expect(live.events.find((event) => event["subtaskId"] === row.subtaskId)?.["spend"]).toStrictEqual(row.spend);
      expect(events.get(row.subtaskId)?.["spend"]).toStrictEqual(row.spend);
    }
  });
});

describe("spend per part from reported usage, with no ledger", () => {
  it("a peer-reviewed part's spend holds its draft and its revision; each peer's reply is under societySpend.byKind.peerReplies", async () => {
    const draft: Record<string, Usage> = { pick: usage(10, 1), write: usage(40, 4) };
    const revision: Record<string, Usage> = { pick: usage(30, 3), write: usage(50, 5) };
    const reply = usage(20, 2);
    const model = scriptedModel((caller, nth) => {
      if (caller === "peer") return { content: "NATS JetStream is simpler to run than Kafka at this rate.", usage: reply };
      const used = (nth === 1 ? draft : revision)[caller];
      return used !== undefined ? { content: `${caller} ${nth === 1 ? "draft" : "revised"}: NATS JetStream.`, usage: used } : { content: "ok" };
    }, false);

    const result = await runSociety("Pick a queue", CANDIDATES, { societyId: "spend-peer" }, options({
      workerProvider: model.provider,
      decompositionProvider: createMockDecompositionProvider(REVIEW_PLAN),
      decompositionAuthority: "fixed",
      maxPeerRounds: 1,
    }));

    expect(result.status).toBe("completed");
    expect(model.calls).toEqual(["pick", "peer", "pick", "write", "peer", "write"]);
    expect(rows(result).map((row) => [row.subtaskId, row.spend])).toStrictEqual([
      ["pick", spendOf([draft["pick"]!, revision["pick"]!], false)],
      ["write", spendOf([draft["write"]!, revision["write"]!], false)],
    ]);
    // The planner and the bidder are scripted doubles that report no usage, so the peers' replies are the society's only spend.
    expect(result.societySpend).toStrictEqual({ ...spendOf([reply, reply], false), byKind: { peerReplies: spendOf([reply, reply], false) } });
    const events = completions(result);
    for (const row of rows(result)) expect(events.get(row.subtaskId)?.["spend"]).toStrictEqual(row.spend);
  });

  it("providers that report no usage give no spend: no row's spend, no societySpend, no spend on a completion event", async () => {
    const model = scriptedModel((caller, nth) => ({ content: `${caller} ${nth}: NATS JetStream.` }), false);

    const result = await runSociety("Pick a queue", CANDIDATES, { societyId: "spend-none" }, options({
      workerProvider: model.provider,
      decompositionProvider: createMockDecompositionProvider(REVIEW_PLAN),
      decompositionAuthority: "fixed",
      maxPeerRounds: 1,
    }));

    expect(model.calls).toContain("peer");
    expect(rows(result)).toHaveLength(2);
    for (const row of rows(result)) expect(row).not.toHaveProperty("spend");
    expect(result).not.toHaveProperty("societySpend");
    const events = completions(result);
    expect(events.size).toBe(2);
    for (const metadata of events.values()) expect(metadata).not.toHaveProperty("spend");
  });

  it("providers that report no usage give no spend on a live member.completed event", async () => {
    const model = scriptedModel((caller, nth) => ({ content: `${caller} ${nth}: NATS JetStream.` }), false);
    const live = completedEvents();

    await runSociety("Pick a queue", CANDIDATES, { societyId: "spend-none-live" }, options({
      workerProvider: model.provider,
      decompositionProvider: createMockDecompositionProvider(REVIEW_PLAN),
      decompositionAuthority: "fixed",
      onMemberEvent: live.onMemberEvent,
    }));

    expect(live.events.map((event) => event["subtaskId"])).toEqual(["pick", "write"]);
    for (const event of live.events) expect(event).not.toHaveProperty("spend");
  });
});

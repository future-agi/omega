// RSI product demo, part f: the learning loop.
//
// Ten failed eval cases go in. The loop names the smallest adaptation the failures call for,
// curates a cohort, holds rows out, builds a candidate, and promotes it only when it wins on the
// held-out rows AND still passes older tasks on replay. Loop 1 is promoted. Loop 2 wins on its own
// held-out rows but forgets loop 1's answers, and the replay gate refuses it. Loop 3 is handed the
// same evidence and skips it without training.
//
//   node --import tsx examples/demos/rsi-f/demo.ts --replay   # no key, no network: recorded replies
//   node --import tsx examples/demos/rsi-f/demo.ts --live     # real model; records fixtures/live-run.json
//
// --live picks its provider from the environment (no value is printed or written):
// - OpenAI-compatible Chat Completions, when OMEGA_MODEL_BASE_URL is set: the variables core's
//   gatewayModel() reads, OMEGA_MODEL_BASE_URL (the API root, such as https://host/v1), OMEGA_MODEL (the
//   model id) and OMEGA_MODEL_API_KEY (a bearer token; optional for a local server).
// - Otherwise Anthropic Messages: ANTHROPIC_BASE_URL (the API origin; the provider adds /v1/messages)
//   and ANTHROPIC_API_KEY, on claude-sonnet-5-5.
// The fixture records which wire format the run used, and --replay builds the same provider.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AnthropicMessagesProvider,
  EchoOmegaTrainer,
  InMemoryOmegaNegativeLearningStore,
  agent,
  assembleReplaySet,
  createOmega,
  evalSuite,
  gatewayModel,
  runAgent,
  runOmegaSelfLearningLoop,
  weakTaskDatasetRowsFromLearningExperiences,
  type EvalSuite,
  type LearningExperience,
  type ModelProvider,
  type OmegaReplayFixture,
  type OmegaSelfLearningLoopEvaluator,
  type OmegaSelfLearningLoopReceipt,
  type OmegaTrainer,
  type OmegaWeakTaskDatasetRow
} from "@omega/core";
import { createReplayFetch, viewRequest, withCallBudget, type ReplayExchange, type ReplayFixture } from "@omega/core/testing";

/** The model --live uses on the Anthropic route. */
export const ANTHROPIC_MODEL = "claude-sonnet-5-5";
export const MAX_MODEL_CALLS = 300;
export const FIXTURE_FILE = fileURLToPath(new URL("./fixtures/live-run.json", import.meta.url));

/** The two provider routes --live can take. */
export type ProviderKind = "anthropic" | "openai-compat";
/**
 * The URL each route's exchanges are recorded under, and the base URL replay builds the provider with.
 * A replay answers vendor hosts only (it passes loopback through), so a run against a local gateway is
 * recorded under a placeholder host instead of the gateway's own address.
 */
const WIRE: Record<ProviderKind, { readonly url: string; readonly replayBaseUrl?: string; readonly format: string }> = {
  anthropic: { url: "https://api.anthropic.com/v1/messages", format: "Anthropic Messages" },
  "openai-compat": { url: "https://models.example/v1/chat/completions", replayBaseUrl: "https://models.example/v1", format: "OpenAI Chat Completions" }
};

/** The recorded live run: a replay fixture plus the route and model it was recorded on. */
export interface DemoFixture extends ReplayFixture {
  readonly provider: { readonly kind: ProviderKind; readonly model: string };
}

type Env = Readonly<Record<string, string | undefined>>;
interface Route { readonly kind: ProviderKind; readonly model: string; readonly baseUrl?: string; readonly key?: string }

/** The route --live takes, from the variable names alone. */
export function liveRoute(env: Env): Route {
  const gatewayUrl = env.OMEGA_MODEL_BASE_URL?.trim();
  if (gatewayUrl) {
    const model = env.OMEGA_MODEL?.trim();
    if (!model) throw new Error("NEEDS-MODEL-ROUTE: OMEGA_MODEL_BASE_URL is set but OMEGA_MODEL (the model id) is not.");
    const key = env.OMEGA_MODEL_API_KEY?.trim();
    return { kind: "openai-compat", model, baseUrl: gatewayUrl, ...(key ? { key } : {}) };
  }
  const baseUrl = env.ANTHROPIC_BASE_URL?.trim();
  const key = env.ANTHROPIC_API_KEY?.trim();
  if (!baseUrl || !key) {
    throw new Error("NEEDS-MODEL-ROUTE: --live needs OMEGA_MODEL_BASE_URL and OMEGA_MODEL (OpenAI-compatible), " +
      "or ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY (Anthropic), set in the environment.");
  }
  return { kind: "anthropic", model: ANTHROPIC_MODEL, baseUrl, key };
}

/** The shipped provider for a route: AnthropicMessagesProvider, or gatewayModel for Chat Completions. */
function buildProvider(route: Route, fetchImpl: typeof fetch): { readonly provider: ModelProvider; readonly spec: string } {
  if (route.kind === "anthropic") {
    const spec = `anthropic:${route.model}`;
    return {
      spec,
      provider: new AnthropicMessagesProvider({
        id: spec,
        model: route.model,
        ...(route.baseUrl !== undefined ? { baseUrl: route.baseUrl } : {}),
        authMode: "apiKey",
        token: () => route.key ?? "",
        fetch: fetchImpl,
        serverTools: false,
        promptCacheTtl: false,
        maxTokens: 200
      })
    };
  }
  const spec = `gateway:${route.model}`;
  return {
    spec,
    provider: gatewayModel({
      id: spec,
      model: route.model,
      ...(route.baseUrl !== undefined ? { baseUrl: route.baseUrl } : {}),
      ...(route.key !== undefined ? { apiKey: route.key } : {}),
      env: {},
      fetch: fetchImpl
    })
  };
}
const AT = "2026-11-28T12:00:00.000Z";

/** What the deployed help desk is told. It names the support team, which the older replay task checks. */
export const INSTRUCTIONS =
  "You are the help desk of Larkspur Outfitters, an online outdoor-gear store. " +
  "Our support team is called the Heron desk. Answer in one short sentence.";

/** Shipping questions. The store ships every order with Kestrel Post; the base model cannot know that. */
export const SHIPPING: readonly (readonly [string, string])[] = [
  ["Which courier delivers my order?", "Kestrel Post"],
  ["Who will bring my parcel to my door?", "Kestrel Post"],
  ["What delivery company do you use?", "Kestrel Post"],
  ["Which carrier should I watch for when my order ships?", "Kestrel Post"],
  ["Whose van will my package arrive in?", "Kestrel Post"]
];
/** Refund questions. Refunds are paid as Bramble credit; the base model cannot know that either. */
export const REFUNDS: readonly (readonly [string, string])[] = [
  ["How do I get my money back after a return?", "Bramble credit"],
  ["In what form is a refund paid?", "Bramble credit"],
  ["What do I receive when my refund is approved?", "Bramble credit"],
  ["Is a refund paid back as cash or something else?", "Bramble credit"],
  ["How will you pay me back for a returned tent?", "Bramble credit"]
];
/** An older task the deployed desk already passes: it is in the instructions, not in any lesson. */
export const OLDER_TASK = ["What is the name of your support team?", "Heron"] as const;
const EXPECTED = new Map<string, string>([...SHIPPING, ...REFUNDS, OLDER_TASK]);

export type DemoMode = "live" | "replay";

export interface DemoStep {
  readonly id: string;
  /** The one plain line printed for the step. */
  readonly line: string;
  /** Whether the step came out as the story expects. */
  readonly ok: boolean;
}

export interface DemoOptions {
  readonly mode: DemoMode;
  /** Where printed lines go. @default console.log */
  readonly print?: (line: string) => void;
  /** The fixture to replay (replay) or to write (live). @default fixtures/live-run.json */
  readonly fixtureFile?: string;
  /** The transport for --live. @default globalThis.fetch */
  readonly fetch?: typeof fetch;
  /** Where --live reads ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY. @default process.env */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface DemoResult {
  readonly steps: readonly DemoStep[];
  readonly modelCalls: number;
  readonly evalFailed: number;
  readonly evalCases: number;
  readonly loops: readonly OmegaSelfLearningLoopReceipt[];
  readonly deployedModel: string;
  /** The route the run took, and the model id. */
  readonly provider: { readonly kind: ProviderKind; readonly model: string };
}

const passes = (question: string, answer: string) =>
  answer.toLowerCase().includes((EXPECTED.get(question) ?? "\u0000").toLowerCase());

/** The wire transport: live records every exchange (no headers), replay answers from the record. */
function transport(options: DemoOptions) {
  const file = options.fixtureFile ?? FIXTURE_FILE;
  if (options.mode === "replay") {
    const fixture = JSON.parse(readFileSync(file, "utf8")) as DemoFixture;
    const kind = fixture.provider?.kind;
    if (kind !== "anthropic" && kind !== "openai-compat") throw new Error(`${file} names no known provider route.`);
    const replay = createReplayFetch(fixture);
    const route: Route = { kind, model: fixture.provider.model, ...(WIRE[kind].replayBaseUrl !== undefined ? { baseUrl: WIRE[kind].replayBaseUrl } : {}), key: "replay-no-key" };
    return { route, fetch: replay.fetch, save: (_complete: boolean) => { replay.assertDone(); return "replayed"; } };
  }
  const route = liveRoute(options.env ?? process.env);
  const wireUrl = WIRE[route.kind].url;
  const inner = options.fetch ?? globalThis.fetch;
  const exchanges: ReplayExchange[] = [];
  // A call that throws or answers non-2xx is not recorded, and the run then writes no fixture: a
  // recording with a gap or an HTTP error in it would not replay, or would replay an error as an answer.
  const problems: string[] = [];
  const recording = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    let response: Response;
    try {
      response = await inner(input, init);
    } catch (error) {
      problems.push(`call ${exchanges.length + 1} did not complete (${(error as Error).name})`);
      throw error;
    }
    if (!response.ok) {
      problems.push(`call ${exchanges.length + 1} answered HTTP ${response.status}`);
      return response;
    }
    const raw = typeof init?.body === "string" ? init.body : "";
    const body = JSON.parse(raw || "{}") as Record<string, unknown>;
    const view = viewRequest(wireUrl, body);
    const lastUser = [...view.messages].reverse().find((message) => message.role === "user")?.text ?? "";
    const text = await response.clone().text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      problems.push(`call ${exchanges.length + 1} answered a body that is not JSON`);
      return response;
    }
    exchanges.push({
      request: { url: wireUrl, expect: { model: view.model, ...(view.system !== undefined ? { system: view.system } : {}), userIncludes: [lastUser] } },
      response: { status: response.status, json }
    });
    return response;
  };
  const save = (complete: boolean) => {
    if (!complete || problems.length > 0) {
      return `fixture NOT written (${[...problems, ...(complete ? [] : ["a step failed"])].join("; ")})`;
    }
    const fixture: DemoFixture = {
      description: `${WIRE[route.kind].format} replies captured from one --live run of examples/demos/rsi-f/demo.ts on ${route.model}, in order. ` +
        "Request headers are not recorded; the URL is the provider's path under a placeholder host.",
      provider: { kind: route.kind, model: route.model },
      exchanges
    };
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`);
    return `recorded ${exchanges.length} replies to fixtures/live-run.json`;
  };
  return { route, fetch: recording as typeof fetch, save };
}

/** Run the story. Every step prints one line; the result carries what a test asserts. */
export async function main(options: DemoOptions): Promise<DemoResult> {
  const print = options.print ?? ((line: string) => console.log(line));
  const wire = transport(options);
  const MODEL = wire.route.model;
  const built = buildProvider(wire.route, wire.fetch);
  const MODEL_SPEC = built.spec;
  const provider = withCallBudget(built.provider, { maxCalls: MAX_MODEL_CALLS, label: "rsi-demo-f" });
  const providers: ModelProvider[] = [provider];
  const steps: DemoStep[] = [];
  const step = (id: string, ok: boolean, line: string) => {
    steps.push({ id, ok, line });
    print(`${line}  [${ok ? "PASS" : "FAIL"}]`);
  };

  // A candidate is the same hosted model with the lessons of its own training file in its prompt
  // (the memory/prompt/policy rung). EchoOmegaTrainer trains no weights; this wrapper keeps each
  // candidate's training file so the desk can be built for that candidate id.
  const trainedOn = new Map<string, string>();
  const echo = new EchoOmegaTrainer({ at: AT });
  const trainer: OmegaTrainer = {
    trainerId: echo.trainerId,
    async train(input) {
      const result = await echo.train(input);
      trainedOn.set(result.candidateModelId, input.jsonl);
      return result;
    }
  };
  const lessonsOf = (modelId: string): string[] => (trainedOn.get(modelId) ?? "").split("\n").filter(Boolean).map((line) => {
    const messages = (JSON.parse(line) as { messages: { role: string; content: string }[] }).messages;
    const question = messages.find((m) => m.role === "user")?.content ?? "";
    const note = messages.find((m) => m.role === "assistant")?.content ?? "";
    return `- Question: ${question}\n  Reviewer note: ${note}`;
  });
  const desk = (modelId: string) => {
    const lessons = lessonsOf(modelId);
    const instructions = lessons.length === 0 ? INSTRUCTIONS : `${INSTRUCTIONS}\n\n` +
      "Lessons from reviewed answers. Each note says what a correct answer must contain; apply it to similar questions:\n" +
      lessons.join("\n");
    return agent({ name: "Larkspur help desk", instructions, model: MODEL_SPEC });
  };
  const ask = async (modelId: string, question: string) =>
    String((await runAgent(desk(modelId), question, { providers })).content ?? "");

  // a. Ten eval cases on the deployed model; the failed ones become weak-task rows.
  const deployedAtStart = MODEL;
  const weakRows = async (name: string, cases: readonly (readonly [string, string])[]) => {
    const app = createOmega({ providers, agents: [desk(deployedAtStart)] });
    const suite = evalSuite({
      name,
      cases: cases.map(([input, expected], i) => ({ id: `${name}-${i + 1}`, input, expectedOutputContains: expected }))
    });
    const result = await app.evaluate(suite);
    const failed = result.caseResults.filter((c) => !c.passed);
    // Each failed case becomes a learning experience, as in the docs' smallest example: the question,
    // the failed judge, and a correction. The correction is the suite's expected text, the answer a
    // person wrote down. (createLearningExperiencesFromEvalRunRecord's correction names only the failed
    // judge, "Output contained 0/1 expected text fragment(s)", and its ids change on every run.)
    const expectedById = new Map(cases.map(([, expected], i) => [`${name}-${i + 1}`, expected]));
    const experiences: LearningExperience[] = failed.map((c) => ({
      kind: "evaluation",
      summary: `Eval ${name} case ${c.id} failed`,
      outcome: "failed",
      correction: `A correct answer says "${expectedById.get(c.id) ?? ""}".`,
      source: "eval_run",
      metadata: {
        suiteId: name,
        caseId: c.id,
        inputPreview: String(c.input ?? ""),
        failedJudges: c.judgeResults.filter((j) => !j.passed).map((j) => ({ kind: j.kind, reason: j.reason ?? "" }))
      }
    }));
    return { rows: weakTaskDatasetRowsFromLearningExperiences(experiences, { createdAt: AT }), failed: failed.length, errored: failed.filter((c) => c.error !== undefined).length, total: cases.length };
  };
  const shipping = await weakRows("shipping", SHIPPING);
  const refunds = await weakRows("refunds", REFUNDS);
  const evalCases = shipping.total + refunds.total;
  const evalFailed = shipping.failed + refunds.failed;
  const errored = shipping.errored + refunds.errored;
  step("eval", evalFailed === evalCases && errored === 0 && shipping.rows.length === 5 && refunds.rows.length === 5,
    `1. Eval on ${MODEL}: ${evalCases} support questions, ${evalCases - evalFailed} passed, ${evalFailed} failed` +
    `${errored > 0 ? ` (${errored} by a call error, not a wrong answer)` : ""} -> ` +
    `${shipping.rows.length + refunds.rows.length} weak-task rows (${shipping.rows.length} shipping, ${refunds.rows.length} refunds)`);

  // The older task: a regression suite the deployed desk passes today.
  const olderSuite: EvalSuite = {
    id: "support-team-name",
    name: "Support team name",
    cases: [{ id: "team", input: OLDER_TASK[0], judges: [{ kind: "output.contains", params: { text: OLDER_TASK[1] } }] }],
    metadata: { capability: "support-team" }
  };
  const olderOnBase = passes(OLDER_TASK[0], await ask(deployedAtStart, OLDER_TASK[0]));
  const questionOf = (fixture: OmegaReplayFixture) => fixture.kind === "regression-suite" ? OLDER_TASK[0] : fixture.label;

  // The loop's evaluator: run the desk for the model id the loop passes on each held-out row. For a
  // candidate, also answer the replay set now; the replay gate's evaluator is synchronous and looks
  // the answers up.
  const replayed = new Map<string, boolean>();
  const scores = new Map<string, number>();
  const evaluatorFor = (base: string, replaySet: readonly OmegaReplayFixture[]): OmegaSelfLearningLoopEvaluator =>
    async (rows, modelId) => {
      const results: Record<string, { passed: boolean }> = {};
      let passed = 0;
      for (const row of rows) {
        const ok = passes(row.taskInput, await ask(modelId, row.taskInput));
        results[row.rowId] = { passed: ok };
        if (ok) passed += 1;
      }
      scores.set(modelId, passed);
      for (const fixture of modelId === base ? [] : replaySet) {
        const question = questionOf(fixture);
        replayed.set(fixture.fixtureId, passes(question, await ask(modelId, question)));
      }
      return results;
    };
  const negative = new InMemoryOmegaNegativeLearningStore();
  const loop = (rows: OmegaWeakTaskDatasetRow[], base: string, replaySet: OmegaReplayFixture[]) =>
    runOmegaSelfLearningLoop({
      rows,
      baseModel: base,
      deps: { trainer, evaluate: evaluatorFor(base, replaySet) },
      policy: { minRowsPerCapability: 5, minTotalRows: 5 },
      holdoutRatio: 0.4,
      negativeLearningStore: negative,
      replaySet,
      replayEvaluate: (fixture) => ({ passed: replayed.get(fixture.fixtureId) ?? false }),
      at: AT
    });
  const replayLine = (receipt: OmegaSelfLearningLoopReceipt) => {
    const gate = receipt.replayGate;
    if (gate === undefined) return "no replay";
    return `replay of ${gate.replayFixtureCount} older task(s): ${gate.decision}` +
      (gate.regressedCapabilities.length > 0 ? `, regressed ${gate.regressedCapabilities.join(", ")}` : "");
  };

  const judgeKinds = (rows: readonly OmegaWeakTaskDatasetRow[]) => [...new Set(rows.map((row) => row.judgeKind))].join(", ");

  // Loop 1: shipping, replaying the older support-team task.
  const replay1 = assembleReplaySet({ regressionSuites: [{ suite: olderSuite, loopId: "before-loop-1" }] });
  const first = await loop(shipping.rows, deployedAtStart, replay1);
  step("mode", first.selectedAdaptationMode === "memory/prompt/policy",
    `2. Smallest adaptation: ${first.selectedAdaptationMode}. Why: every failed judge is ${judgeKinds(shipping.rows)}, ` +
    `which the loop reads as a missing fact, so the selector ${first.adaptationModeJustification ?? "recorded no reason"}`);
  const train1 = first.provenance.trainRowIds.length;
  const held1 = first.provenance.holdoutRowIds.length;
  step("loop1-candidate", first.candidateModelId !== undefined && held1 > 0 && train1 > 0,
    `3. Loop 1 (shipping): cohort of ${train1 + held1} rows, ${train1} train, ${held1} held out; ` +
    `candidate ${first.candidateModelId} built by ${first.trainerResult?.trainerId}`);
  const base1 = scores.get(deployedAtStart) ?? 0;
  const cand1 = first.candidateModelId === undefined ? 0 : scores.get(first.candidateModelId) ?? 0;
  step("loop1-promote", first.outcome === "promoted" && olderOnBase && first.replayGate?.decision === "promote",
    `4. Loop 1 gate: held-out ${base1}/${held1} on the base model, ${cand1}/${held1} on the candidate; ` +
    `${replayLine(first)} -> ${first.outcome === "promoted" ? "PROMOTED" : first.outcome.toUpperCase()}`);
  const deployed = first.outcome === "promoted" && first.candidateModelId !== undefined ? first.candidateModelId : deployedAtStart;

  // Loop 2: refunds on top of loop 1's model, replaying loop 1's held-out rows and the older task.
  const replay2 = assembleReplaySet({
    holdoutRows: shipping.rows.filter((row) => first.provenance.holdoutRowIds.includes(row.rowId)).map((row) => ({ row, loopId: first.loopId })),
    regressionSuites: [{ suite: olderSuite, loopId: "before-loop-1" }]
  });
  scores.clear();
  const second = await loop(refunds.rows, deployed, replay2);
  const train2 = second.provenance.trainRowIds.length;
  const held2 = second.provenance.holdoutRowIds.length;
  step("loop2-candidate", second.candidateModelId !== undefined && second.baseModel === deployed,
    `5. Loop 2 (refunds): cohort of ${train2 + held2} rows, ${train2} train, ${held2} held out; ` +
    `candidate ...${second.candidateModelId?.slice(-27)} built on loop 1's model`);
  const base2 = scores.get(deployed) ?? 0;
  const cand2 = second.candidateModelId === undefined ? 0 : scores.get(second.candidateModelId) ?? 0;
  const failedOld = replay2.filter((fixture) => replayed.get(fixture.fixtureId) === false).length;
  step("loop2-refuse", second.decision === "promote" && second.outcome === "rejected" &&
      (second.replayGate?.regressedCapabilities ?? []).includes("shipping"),
    `6. Loop 2 gate: held-out ${base2}/${held2} -> ${cand2}/${held2} (held-out gate: ${second.decision}); ` +
    `${replayLine(second)}, ${failedOld} of ${replay2.length} failed -> REFUSED: forgetting caught by replay`);

  // Loop 3: the same refund evidence on the same model.
  const callsBefore = provider.calls;
  const third = await loop(refunds.rows, deployed, replay2);
  const entries = await negative.list();
  step("loop3-skip", third.outcome === "skipped-known-bad" && provider.calls === callsBefore,
    `7. Loop 3 (same refund evidence): ${third.outcome}, ${provider.calls - callsBefore} model calls; ` +
    `${entries.length} refusal archived; still serving loop 1's model: ${deployed === first.candidateModelId ? "yes" : "no"}`);

  const saved = wire.save(steps.every((s) => s.ok));
  print(`Model calls: ${provider.calls} of ${MAX_MODEL_CALLS} allowed (${options.mode === "live" ? `live, ${MODEL} over ${WIRE[wire.route.kind].format}; ${saved}` : `replayed ${WIRE[wire.route.kind].format} replies from fixtures/live-run.json`}).`);
  return { steps, modelCalls: provider.calls, evalFailed, evalCases, loops: [first, second, third], deployedModel: deployed,
    provider: { kind: wire.route.kind, model: MODEL } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode: DemoMode | undefined = process.argv.includes("--live") ? "live" : process.argv.includes("--replay") ? "replay" : undefined;
  if (mode === undefined) {
    console.error("usage: node --import tsx examples/demos/rsi-f/demo.ts --live | --replay");
    process.exit(2);
  }
  try {
    const result = await main({ mode });
    process.exit(result.steps.every((s) => s.ok) ? 0 : 1);
  } catch (error) {
    // One line, no stack and no cause, with the key masked in case an error ever carries it.
    const keys = [process.env.ANTHROPIC_API_KEY, process.env.OMEGA_MODEL_API_KEY].map((k) => k?.trim()).filter((k): k is string => Boolean(k));
    const line = keys.reduce((text, key) => text.split(key).join("<redacted>"), String((error as Error).message ?? error).split("\n")[0] ?? "");
    console.error(`demo stopped: ${line}`);
    process.exit(1);
  }
}

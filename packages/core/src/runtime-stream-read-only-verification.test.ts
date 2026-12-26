// NOT_RUN by the writer. Scripted-provider regressions through the public runtime; qualification pending.
import { describe, expect, it } from "vitest";
import {
  AdversarialVerificationExhaustedError,
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  type AdversarialVerifyExhaustionPolicy,
} from "./adversarial-verify.js";
import { ProviderRegistry } from "./models.js";
import { ownField } from "./own-fields.js";
import {
  OmegaRuntime,
  OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY,
  OMEGA_TOOL_EXECUTION_ORDER_SERIAL,
  type OmegaRuntimeRunOptions,
} from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ModelStreamEvent, ToolCall } from "./types.js";

const answerParts = ["A concise ", "fixture answer."];
const answer = answerParts.join("");
const checkedAnswer = "Checked fixture answer.";
const accepted = { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true } as const;
const refuted = {
  protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  verdict: "likely_wrong",
  accept: false,
  refutation: "The fixture answer needs revision.",
} as const;
const readCall: ToolCall = { id: "read-call", name: "inspect_fixture", arguments: {} };

/** What Omega's own chat passes; it is no option. */
const shownBeforeCheck = { [Symbol.for("omega.runtime.shown-before-check")]: true };

type OptIn = "on" | "before-check" | "absent" | "off" | "inherited" | "inherited-getter";
type Evidence = "none" | "read-only" | "in-turn" | "write" | "serial";
type Verdict = "accept" | "refute";
interface CapturedStream {
  readonly event: ModelStreamEvent;
  readonly turn: number;
  readonly provisional: boolean | undefined;
}
function capture(event: ModelStreamEvent, turn: number, provisional?: boolean): CapturedStream {
  return { event: structuredClone(event), turn, provisional };
}
function deltas(events: readonly CapturedStream[]): CapturedStream[] {
  return events.filter(({ event }) => ownField(event, "kind") === "model.stream.delta");
}
function retractions(events: readonly CapturedStream[]): CapturedStream[] {
  return events.filter(({ event }) => ownField(event, "kind") === "model.stream.retracted");
}
function streamedText(events: readonly CapturedStream[]): string {
  return deltas(events).map(({ event }) => ownField(event, "content")).join("");
}

async function runScenario(
  optIn: OptIn,
  verdict: Verdict,
  evidence: Evidence = "read-only",
  outputCheck = false,
  exhaustion: AdversarialVerifyExhaustionPolicy = "fail_closed",
  abortOnFirstDelta = false,
) {
  const events: CapturedStream[] = [];
  const executions: string[] = [];
  const calls: ToolCall[] = evidence === "none" ? [] : evidence === "read-only" || evidence === "in-turn" ? [readCall] : [
    { id: "earlier-call", name: "earlier_fixture", arguments: {} },
    readCall,
  ];
  const terminalTurn = calls.length;
  let beforeVerdict: CapturedStream[] = [];
  let beforeOutput: CapturedStream[] = [];
  let checks = 0, verifications = 0, modelCalls = 0, toolResults = 0, inheritedReads = 0;
  let finalToolChoice: unknown;
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    async generate() { throw new Error("The native stream must be used."); },
    async *stream(request): AsyncIterable<ModelStreamEvent> {
      const index = modelCalls++;
      const call = calls[index];
      if (call !== undefined) {
        yield { kind: "model.stream.completed", response: { content: "", toolCalls: [call] } };
        return;
      }
      if (index !== terminalTurn) throw new Error("Unexpected extra model turn.");
      finalToolChoice = ownField(request, "toolChoice");
      yield { kind: "model.stream.raw", raw: { draft: answer } };
      yield { kind: "model.stream.reasoning", content: "Fixture reasoning." };
      for (const content of answerParts) yield { kind: "model.stream.delta", content };
      yield { kind: "model.stream.completed", response: { content: answer } };
    },
  };
  const tools = new ToolRegistry().register({
    name: "inspect_fixture",
    description: "Read the fixture state.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnly: true, ...(evidence === "in-turn" ? { metadata: { [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: "in-turn" } } : {}) },
    execute() { executions.push("inspect_fixture"); return "Fixture inspected."; },
  }).register({
    name: "earlier_fixture",
    description: "Advance the fixture state.",
    inputSchema: { type: "object", properties: {} },
    annotations: {
      readOnly: evidence === "serial",
      ...(evidence === "serial" ? {
        metadata: { [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: OMEGA_TOOL_EXECUTION_ORDER_SERIAL },
      } : {}),
    },
    execute() { executions.push("earlier_fixture"); return "Fixture advanced."; },
  });
  const agent: AgentSpec = {
    id: "fixture", name: "Fixture", model: "scripted", instructions: "Inspect the fixture.",
    tools: calls.map((call) => call.name), sandbox: { mode: "none" },
    ...(outputCheck ? { guardrails: [{ id: "output-check", description: "Check output.", severity: "block" as const }] } : {}),
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider), tools, trace: new InMemoryTraceSink(),
    streaming: "required", maxTurns: calls.length + 1,
    adversarialVerify: {
      maxRetries: 0, exhaustion,
      verifier: { async verify() {
        verifications++;
        // This snapshot is taken before the verdict exists, not after run() has resolved.
        beforeVerdict = [...events];
        return verdict === "accept" ? accepted : refuted;
      } },
    },
    ...(outputCheck ? { guardrailChecks: [{
      id: "output-check", stages: ["output"] as const,
      check() {
        checks++;
        beforeOutput = [...events];
        return { action: "redact" as const, text: checkedAnswer };
      },
    }] } : {}),
  });
  const abort = new AbortController();
  const common: OmegaRuntimeRunOptions = {
    signal: abort.signal,
    // Keep options intact at run entry: the default allowlist normalization spreads them,
    // which would drop prototype fixtures and make the inherited-option control vacuous.
    strictToolAllowlist: true,
    onModelStreamEvent(event, context) {
      events.push(capture(event, ownField(context, "turn") ?? -1, ownField(context, "provisional")));
      // An interrupt (Escape/Ctrl-C) while a provisional draft is painting.
      if (abortOnFirstDelta && ownField(event, "kind") === "model.stream.delta") abort.abort(new Error("Interrupted by the user."));
    },
    onToolResult() {
      toolResults++;
      if (toolResults === calls.length) return { action: "finalize" as const };
      return undefined;
    },
  };
  const options: OmegaRuntimeRunOptions = optIn === "on" ? { ...common, streamReadOnlyVerificationTurns: true }
    : optIn === "before-check" ? { ...common, ...shownBeforeCheck }
    : optIn === "off" ? { ...common, streamReadOnlyVerificationTurns: false } : common;
  if (optIn === "inherited") Object.setPrototypeOf(options, { streamReadOnlyVerificationTurns: true, ...shownBeforeCheck });
  if (optIn === "inherited-getter") Object.setPrototypeOf(options, {
    get streamReadOnlyVerificationTurns() { inheritedReads++; return true; },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error("Runtime fixture deadline exceeded.");
      abort.abort(error);
      reject(error);
    }, 3_000);
  });
  try {
    // Attach the rejection handler immediately; the expected fail-closed path is not unhandled.
    const running = runtime.run(agent, { input: "Inspect this fixture." }, options).then(
      (value) => ({ value, error: undefined }),
      (error: unknown) => ({ value: undefined, error }),
    );
    const settled = await Promise.race([running, deadline]);
    return {
      ...settled, events, executions, beforeVerdict, beforeOutput, terminalTurn,
      checks, verifications, modelCalls, toolResults, inheritedReads, finalToolChoice,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// Literal presentation sequence derived from the pinned base's runtime-stream-hold.ts,
// not from the changed runtime or a second run with the same implementation. Compare
// serialized event bytes plus stable context fields; run/trace identities are excluded.
function baseHeldSequence(verdict: Verdict, exhaustion: AdversarialVerifyExhaustionPolicy): CapturedStream[] {
  const toolPresentation = [
    capture({ kind: "model.stream.started" }, 0),
    capture({ kind: "model.stream.tool_call", toolCall: readCall }, 0),
    capture({ kind: "model.stream.completed", response: { content: "", toolCalls: [readCall] } }, 0),
  ];
  if (verdict === "refute") return [...toolPresentation, capture({
    kind: "model.stream.retracted",
    metadata: {
      turn: 1,
      reason: exhaustion === "fail_closed" ? "adversarial_verify_refuted" : "verification_not_passed",
      verdict: exhaustion === "fail_closed" ? "likely_wrong" : "refuted",
    },
  }, 1)];
  return [...toolPresentation,
    capture({ kind: "model.stream.started" }, 1),
    capture({ kind: "model.stream.delta", content: answer }, 1),
    capture({ kind: "model.stream.completed", response: { content: answer } }, 1),
  ];
}

describe("read-only verification streaming opt-in", () => {
  it.each(["fail_closed", "deliver_refuted"] as const)("retracts a provisional final-turn refutation under %s", async (exhaustion) => {
    const result = await runScenario("on", "refute", "read-only", false, exhaustion);
    const pending = result.beforeVerdict.filter(({ turn }) => turn === result.terminalTurn);
    const removed = retractions(result.events);
    expect(result.executions.length === 1 && result.toolResults === 1, "The read-only tool must actually execute.").toBe(true);
    expect(result.verifications === 1 && result.finalToolChoice === "none", "The verifier must judge the tool-free final turn.").toBe(true);
    expect(deltas(pending).length === 2 && streamedText(pending) === answer, "Both answer deltas must arrive before the verdict.").toBe(true);
    expect(pending.length > 0 && pending.every(({ provisional }) => provisional === true), "The final-turn stream must be provisional without a completion contract.").toBe(true);
    expect(removed.length === 1 && removed[0]?.turn === result.terminalTurn, "The refuted final turn must be retracted exactly once.").toBe(true);
    expect(result.events.at(-1)?.event.kind === "model.stream.retracted", "Retraction must follow the provisional answer.").toBe(true);
    expect(removed[0]?.provisional === undefined, "The retraction itself must not be provisional.").toBe(true);
    if (exhaustion === "fail_closed") {
      expect(result.error instanceof AdversarialVerificationExhaustedError && result.value === undefined, "Fail-closed verification must still reject the run.").toBe(true);
    } else {
      const metadata = result.value === undefined ? undefined : ownField(result.value, "metadata");
      const receipt = ownField(metadata ?? {}, "adversarialVerification");
      expect(result.error === undefined && ownField(receipt ?? {}, "status") === "refuted", "Delivered refutations must retain their refuted receipt.").toBe(true);
    }
  });

  it.each(["none", "read-only", "in-turn"] as const)("keeps an accepted provisional answer without retraction with %s evidence", async (evidence) => {
    const result = await runScenario("on", "accept", evidence);
    const pending = result.beforeVerdict.filter(({ turn }) => turn === result.terminalTurn);
    const final = result.events.filter(({ turn }) => turn === result.terminalTurn);
    expect(result.error === undefined && result.verifications === 1, "The final answer must be accepted.").toBe(true);
    expect(result.executions.length === (evidence === "none" ? 0 : 1), "The fixture must have the intended executed evidence.").toBe(true);
    expect(deltas(pending).length === 2 && pending.every(({ provisional }) => provisional === true), "Accepted answer deltas must stream provisionally before the verdict.").toBe(true);
    expect(retractions(result.events).length === 0, "Acceptance must never retract the stream.").toBe(true);
    expect(result.value?.content === answer && streamedText(final) === result.value.content, "The final answer must equal the streamed text.").toBe(true);
    expect(final.length === pending.length, "Acceptance must not replay an already-streamed answer.").toBe(true);
  });

  it.each(["write", "serial"] as const)("holds after earlier %s evidence even when the latest tool is read-only", async (evidence) => {
    const result = await runScenario("on", "accept", evidence);
    const pending = result.beforeVerdict.filter(({ turn }) => turn === result.terminalTurn);
    const final = result.events.filter(({ turn }) => turn === result.terminalTurn);
    expect(result.executions.join(",") === "earlier_fixture,inspect_fixture" && result.toolResults === 2, "Both tools must execute in order before verification.").toBe(true);
    expect(result.error === undefined && result.verifications === 1 && result.finalToolChoice === "none", "The verifier must accept the final tool-free turn.").toBe(true);
    expect(pending.length === 0, "Earlier mutation or serial evidence must hold every final-turn channel before the verdict.").toBe(true);
    expect(deltas(final).length === 1 && streamedText(final) === answer, "Only the accepted whole-answer projection may be released.").toBe(true);
    expect(final.every(({ provisional }) => provisional === undefined), "A held answer must not be marked provisional.").toBe(true);
  });

  it.each(["write", "serial", "none"] as const)("streams before the check after %s evidence too, once the caller asks for that", async (evidence) => {
    const good = await runScenario("before-check", "accept", evidence);
    const written = good.beforeVerdict.filter(({ turn }) => turn === good.terminalTurn);
    const final = good.events.filter(({ turn }) => turn === good.terminalTurn);
    expect(good.error).toBeUndefined();
    expect(good.verifications).toBe(1);
    expect(streamedText(written)).toBe(answer);
    expect(written.every(({ provisional }) => provisional === true)).toBe(true);
    expect(streamedText(final), "an accepted answer is not sent twice").toBe(answer);
    expect(retractions(good.events)).toHaveLength(0);
    const bad = await runScenario("before-check", "refute", evidence, false, "deliver_refuted");
    expect(streamedText(bad.beforeVerdict.filter(({ turn }) => turn === bad.terminalTurn))).toBe(answer);
    expect(retractions(bad.events).map(({ event }) => ownField(ownField(event, "metadata") ?? {}, "reason"))).toEqual(["verification_not_passed"]);
  });

  it.each(["on", "before-check"] as const)("keeps an output check authoritative over the opt-in (%s)", async (optIn) => {
    const result = await runScenario(optIn, "accept", optIn === "on" ? "read-only" : "write", true);
    const beforeVerdict = result.beforeVerdict.filter(({ turn }) => turn === result.terminalTurn);
    const beforeOutput = result.beforeOutput.filter(({ turn }) => turn === result.terminalTurn);
    const final = result.events.filter(({ turn }) => turn === result.terminalTurn);
    expect(result.error === undefined && result.verifications === 1 && result.checks === 1, "Both verification and output checking must execute.").toBe(true);
    expect(beforeVerdict.length === 0 && beforeOutput.length === 0, "Output checking must hold every terminal channel even after verifier acceptance.").toBe(true);
    expect(result.value?.content === checkedAnswer && streamedText(final) === checkedAnswer, "Only the output-checked answer may be released.").toBe(true);
    expect(deltas(final).length === 1 && final.every(({ provisional }) => provisional === undefined), "Output-checked publication must remain held and non-provisional.").toBe(true);
    expect(!JSON.stringify(result.events).includes(answer), "Unchecked answer bytes must not escape in any event.").toBe(true);
  });

  it.each(["accept", "refute"] as const)("preserves the base event bytes when the option is absent and the verifier will %s", async (verdict) => {
    for (const exhaustion of ["fail_closed", "deliver_refuted"] as const) {
      const result = await runScenario("absent", verdict, "read-only", false, exhaustion);
      expect(result.verifications === 1 && result.toolResults === 1, "The baseline scenario must reach verification after tool execution.").toBe(true);
      expect(result.beforeVerdict.every(({ turn }) => turn !== result.terminalTurn), "Default verification must retain the stream hold.").toBe(true);
      expect(JSON.stringify(result.events) === JSON.stringify(baseHeldSequence(verdict, exhaustion)), "Absent-option events must match the pinned base sequence byte for byte.").toBe(true);
      expect(verdict === "refute" && exhaustion === "fail_closed" ? result.error instanceof AdversarialVerificationExhaustedError : result.error === undefined, "Default run disposition must remain unchanged.").toBe(true);
    }
  });

  it.each(["off", "inherited", "inherited-getter"] as const)("ignores an %s opt-in", async (optIn) => {
    const result = await runScenario(optIn, "accept");
    expect(result.error === undefined && result.verifications === 1, "The held control must still finish verification.").toBe(true);
    expect(result.beforeVerdict.every(({ turn }) => turn !== result.terminalTurn), "A false or inherited flag must not bypass the verifier hold.").toBe(true);
    expect(JSON.stringify(result.events) === JSON.stringify(baseHeldSequence("accept", "fail_closed")), "Non-own opt-ins must preserve the base event sequence.").toBe(true);
    expect(result.inheritedReads === 0, "An inherited opt-in getter must not be evaluated.").toBe(true);
  });
  it("never retracts an interrupted provisional draft: an abort keeps the partial text (omega-agent CT-02)", async () => {
    const result = await runScenario("on", "refute", "read-only", false, "fail_closed", true);
    expect(result.error !== undefined, "the interrupted run rejects").toBe(true);
    const painted = deltas(result.events);
    expect(painted.length > 0 && painted.every(({ provisional }) => provisional === true), "the partial draft was painted provisionally").toBe(true);
    expect(retractions(result.events).length === 0, "an abort emits no model.stream.retracted").toBe(true);
    expect(result.verifications === 0, "the verifier never ran on the interrupted draft").toBe(true);
  });
});

// r2: exercise settlement through the public runtime, including real read-only file work.
type TerminalExit = "handoff" | "reliability" | "rot" | "escalation";
type AbortBoundary = TraceEvent["kind"] | "afterTurn";
interface SettlementFixture {
  readonly responses: readonly ModelResponse[];
  readonly native?: boolean;
  readonly omitCompleted?: boolean;
  readonly exit?: TerminalExit;
  readonly finalization?: boolean;
  readonly replace?: boolean;
  readonly verifier?: AdversarialVerifier;
  readonly retries?: number;
  readonly exhaustion?: AdversarialVerifyExhaustionPolicy;
  readonly abortAt?: AbortBoundary;
  readonly failAt?: "provider" | "middleware" | "model.responded" | "run.finished" | "replacement_delta";
}
async function runSettlementFixture(config: SettlementFixture) {
  const directory = await mkdtemp(join(tmpdir(), "omega-ct02-"));
  const file = join(directory, "fixture.txt");
  const abort = new AbortController();
  const events: CapturedStream[] = [];
  const trace = new InMemoryTraceSink();
  const beforeVerdicts: CapturedStream[][] = [];
  const toolChoices: unknown[] = [];
  let atAbort: CapturedStream[] | undefined;
  let modelCalls = 0, executions = 0, resultCalls = 0, verifications = 0, afterTurns = 0;
  let beforeToolPlan: CapturedStream[] = [];
  const cancelDuringAwait = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      // The run is awaiting this callback when the interrupt arrives, not awaiting verification.
      setTimeout(() => {
        atAbort = [...events];
        abort.abort(new Error("Fixture interrupted during a post-verdict await."));
        resolve();
      }, 0);
    });
  };
  const nextResponse = (request: ModelRequest): ModelResponse => {
    toolChoices.push(ownField(request, "toolChoice"));
    const response = config.responses[modelCalls++];
    if (response === undefined) throw new Error("Unexpected fixture model turn.");
    return response;
  };
  const provider: ModelProvider = {
    id: "settlement-fixture", supports: ["text"],
    async generate(request: ModelRequest) { return nextResponse(request); },
    ...(config.native === false ? {} : { async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const response = nextResponse(request);
      const text = ownField(response, "content");
      if (typeof text !== "string") throw new Error("Settlement fixture requires text.");
      if (text.length > 0) {
        yield { kind: "model.stream.delta", content: text.slice(0, 4) };
        if (config.failAt === "provider") throw new Error("Fixture stream failed after a delta.");
        yield { kind: "model.stream.delta", content: text.slice(4) };
      }
      for (const toolCall of ownField(response, "toolCalls") ?? []) yield { kind: "model.stream.tool_call", toolCall };
      if (!config.omitCompleted) yield { kind: "model.stream.completed", response };
    } }),
  };
  const profile = config.abortAt === "afterTurn" ? createEmbodimentProfile({ enabled: true }) : undefined;
  const verifier = config.verifier ?? { async verify() { return accepted; } };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register({
      name: "inspect_fixture", description: "Read the temporary fixture file.",
      inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true },
      async execute() {
        const content = await readFile(file, "utf8");
        executions++;
        if (config.exit === "reliability") throw new Error("Fixture read failed after opening the file.");
        return config.exit === "rot" ? "" : content;
      },
    }),
    trace: { async record(event: TraceEvent) {
      trace.record(event);
      const kind = ownField(event, "kind");
      if (kind === config.abortAt) await cancelDuringAwait();
      if (kind === config.failAt) throw new Error("Fixture trace write failed.");
    } },
    maxTurns: 6,
    ...(config.exit === "rot" ? { rotDetector: createContextRotDetector({ interactive: false }) } : {}),
    ...(config.exit === "escalation" ? { contextManager: new RuntimeContextManager({
      windowMax: 200_000,
      thresholds: { compactAtTokenFraction: 0.9, consolidateAtEpisodicPressure: 100, stuckRepeatCount: 1, stallTurns: 100, maxFreshStarts: 0 },
    }) } : {}),
    ...(profile === undefined ? {} : { embodiment: {
      ...profile,
      async afterTurn(context: TurnContext, outcome: TurnOutcome) {
        const result = await profile.afterTurn(context, outcome);
        afterTurns++;
        await cancelDuringAwait();
        return result;
      },
    } }),
    ...(config.replace || config.failAt === "middleware" ? { middleware: [{
      name: "settlement-replacement",
      afterModel(response: ModelResponse) {
        if (config.failAt === "middleware") throw new Error("Fixture middleware failed.");
        return ownField(config, "replacement") ?? { ...response, content: "REPLACED" };
      },
    }] } : {}),
    adversarialVerify: {
      maxRetries: config.retries ?? 0,
      exhaustion: config.exhaustion ?? "fail_closed",
      verifier: { async verify(input: AdversarialVerifyInput) {
        verifications++;
        beforeVerdicts.push([...events]);
        return verifier.verify(input);
      } },
    },
  });
  const spec: AgentSpec = {
    id: "settlement", name: "Settlement fixture", model: provider.id, instructions: "Inspect the fixture.",
    tools: ["inspect_fixture"], sandbox: { mode: "none" },
    ...(config.exit === "handoff" ? { handoffs: ["worker"] } : {}),
    ...(config.exit === "reliability" ? { reliabilityPolicy: { default: "fail_fast" } } : {}),
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await writeFile(file, "Fixture read from disk.", "utf8");
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error("Settlement fixture deadline exceeded.");
        abort.abort(error);
        reject(error);
      }, 3_000);
    });
    const running = runtime.run(spec, { input: "Inspect this fixture." }, {
      signal: abort.signal, streamReadOnlyVerificationTurns: true,
      onModelStreamEvent(event, context) {
        events.push(capture(event, ownField(context, "turn") ?? -1, ownField(context, "provisional"))); failReplacementPublication(config, event, ownField(context, "provisional"));
      },
      onToolPlan() { beforeToolPlan = [...events]; },
      onToolResult() {
        resultCalls++;
        return config.finalization && resultCalls === 1 ? { action: "finalize" as const } : undefined;
      },
    }).then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));
    const result = await Promise.race([running, deadline]);
    return { ...result, events, trace, beforeVerdicts, toolChoices, beforeToolPlan, atAbort,
      modelCalls, executions, resultCalls, verifications, afterTurns };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    await rm(directory, { recursive: true, force: true });
  }
}
function settlementReceipt(value: RunOutput | undefined): unknown {
  return ownField(value?.metadata ?? {}, "adversarialVerification");
}

for (const native of [true, false]) describe(`verifier draft settlement (native=${native})`, () => {
  it.each(["handoff", "reliability", "rot", "escalation"] as const)("withdraws text plus tools before terminal %s", async (exit) => {
    const call: ToolCall = exit === "handoff"
      ? { id: "handoff", name: "omega_handoff", arguments: { agent: "worker", reason: "Fixture handoff." } }
      : readCall;
    const result = await runSettlementFixture({ native, exit, responses: [{ content: "Unverified tool-turn claim.", toolCalls: [call] }] });
    expect(result.error === undefined && result.modelCalls === 1 && result.verifications === 0, "The intended tool exit must finish without a verifier call.").toBe(true);
    expect(streamedText(result.beforeToolPlan) === "Unverified tool-turn claim.", "The terminal candidate must have actually streamed before dispatch.").toBe(true);
    expect(retractions(result.beforeToolPlan).length === 1 && retractions(result.events).length === 1, "The tool-turn draft must be withdrawn exactly once before the tool plan.").toBe(true);
    expect(result.events.filter(({ event }) => ownField(event, "kind") === "model.stream.tool_call").length === (native ? 1 : 0), "Withdrawal must preserve the native or synthetic tool-event sequence without replay.").toBe(true);
    expect(result.executions === (exit === "handoff" ? 0 : 1), "Non-handoff exits must execute the real file read.").toBe(true);
    if (exit === "handoff") expect(result.value?.handoff?.toAgentId === "worker", "The reserved handoff must still be honored.").toBe(true);
    if (exit === "reliability") expect(result.value?.reliabilitySignals?.[0]?.disposition === "fail_fast", "The reliability exit must be fail-fast.").toBe(true);
    if (exit === "rot") expect(result.value?.contextRot?.[0]?.disposition === "halt_needs_review", "The context-rot exit must halt for review.").toBe(true);
    if (exit === "escalation") expect(result.trace.events.some((event) => ownField(event, "kind") === "context.escalated"), "The context manager must actually escalate.").toBe(true);
  });

  it("withdraws a same-response tool preamble before a different accepted answer", async () => {
    const result = await runSettlementFixture({ native, responses: [
      { content: "Abandoned preamble.", toolCalls: [readCall] }, { content: answer },
    ] });
    expect(result.error === undefined && result.value?.content === answer && result.executions === 1, "Read-only work must complete and a different answer must be delivered.").toBe(true);
    expect(retractions(result.events).length === 1 && retractions(result.events)[0]?.turn === 0, "Only the abandoned tool-bearing turn must be withdrawn.").toBe(true);
    expect(retractions(result.beforeToolPlan).length === 1 && result.verifications === 1, "The withdrawal must precede dispatch and verification.").toBe(true);
  });

  it("retracts then publishes the canonical afterModel replacement", async () => {
    let judged = "";
    const result = await runSettlementFixture({ native, replace: true, responses: [{ content: "ORIGINAL" }],
      verifier: { async verify(input: AdversarialVerifyInput) { judged = ownField(input, "claimedSolution") ?? ""; return accepted; } },
    });
    const before = result.beforeVerdicts[0] ?? [];
    const final = result.events.slice(before.length);
    expect(result.error === undefined && result.value?.content === "REPLACED" && judged === "REPLACED", "The verifier and RunOutput must use canonical middleware content.").toBe(true);
    expect(streamedText(before) === "ORIGINAL" && retractions(before).length === 1, "The original draft must be withdrawn before canonical verification.").toBe(true);
    expect(streamedText(final) === "REPLACED" && deltas(final).length === 1, "The accepted canonical answer must be published exactly once.").toBe(true);
    expect(final.length === 3 && final[0]?.event.kind === "model.stream.started" && final[2]?.event.kind === "model.stream.completed", "Replacement must use the held-path terminal projection.").toBe(true);
    expect(final.every(({ provisional }) => provisional === undefined) && retractions(result.events).length === 1, "Canonical publication must be non-provisional without a second withdrawal.").toBe(true);
  });

  it.each(["effectful_work", "verifier_judgement"] as const)("keeps an accepted abstention for %s", async (capability) => {
    const result = await runSettlementFixture({ native, responses: [{ content: answer }],
      verifier: { async verify() { return { ...accepted, verificationUnavailable: capability }; } },
    });
    const receipt = settlementReceipt(result.value);
    expect(result.error === undefined && result.value?.content === answer, "Accepted abstention must deliver the unchanged draft.").toBe(true);
    expect(ownField(receipt ?? {}, "status") === "abstained" && ownField(receipt ?? {}, "capability") === capability, "The receipt must remain truthfully abstained.").toBe(true);
    expect(streamedText(result.events) === answer && retractions(result.events).length === 0, "Accepted abstention must not remove or replay the draft.").toBe(true);
    expect(result.events.length === result.beforeVerdicts[0]?.length, "Acceptance must not append replacement events.").toBe(true);
  });
});

describe("verifier draft retries and interruption", () => {
  it("keeps an accepted delta-only stream without requiring a completed event", async () => {
    const result = await runSettlementFixture({ omitCompleted: true, responses: [{ content: answer }] });
    expect(result.error === undefined && result.value?.content === answer, "The collector must accept the delta-only provider answer.").toBe(true);
    expect(retractions(result.events).length === 0 && streamedText(result.events) === answer, "An unchanged delta-only draft must not be withdrawn or replayed.").toBe(true);
  });

  it("withdraws a direct response handoff draft", async () => {
    const result = await runSettlementFixture({ exit: "handoff", responses: [{
      content: "Handing off the fixture.", handoff: { toAgentId: "worker", reason: "Fixture handoff." },
    }] });
    expect(result.error === undefined && result.value?.handoff?.toAgentId === "worker", "The direct handoff must remain intact.").toBe(true);
    expect(retractions(result.events).length === 1 && result.modelCalls === 1, "A direct handoff must withdraw its draft without replay.").toBe(true);
  });

  it("does not publish a pending canonical replacement after abort", async () => {
    const result = await runSettlementFixture({ replace: true, abortAt: "model.adversarial_verify.accepted", responses: [{ content: "ORIGINAL" }] });
    expect(result.error !== undefined && result.atAbort !== undefined && retractions(result.atAbort).length === 1, "The original must be withdrawn before interrupting replacement acceptance.").toBe(true);
    expect(JSON.stringify(result.events) === JSON.stringify(result.atAbort), "An aborted replacement must emit neither replacement text nor another withdrawal.").toBe(true);
  });

  it("keeps the draft when the real model verifier times out under onError accept", async () => {
    let timedOut = false;
    const verifier = createModelAdversarialVerifier({ onError: "accept", generate: async () => new Promise<string>((_resolve, reject) => {
      setTimeout(() => { timedOut = true; reject(new DOMException("Fixture verifier deadline.", "TimeoutError")); }, 1);
    }) });
    const result = await runSettlementFixture({ responses: [{ content: answer }], verifier });
    expect(timedOut && result.verifications === 1 && result.error === undefined, "The public model verifier must handle an actual deadline rejection.").toBe(true);
    expect(ownField(settlementReceipt(result.value) ?? {}, "status") === "abstained", "Fail-open timeout must not be reported as verified.").toBe(true);
    expect(retractions(result.events).length === 0 && streamedText(result.events) === answer, "A timeout accepted by policy must leave the delivered draft intact.").toBe(true);
  });

  it.each([false, true])("settles forbidden finalization tool drafts (repeated denial=%s)", async (repeat) => {
    const forbidden: ToolCall = { ...readCall, id: "forbidden" };
    const bad: ModelResponse = { content: "Abandoned finalization draft.", toolCalls: [forbidden] };
    const result = await runSettlementFixture({ finalization: true, responses: [
      { content: "", toolCalls: [readCall] }, bad, repeat ? bad : { content: answer },
    ] });
    expect(result.modelCalls === 3 && result.toolChoices.slice(1).every((choice) => choice === "none"), "The fixture must exercise both no-tool finalization attempts.").toBe(true);
    expect(result.executions === 1, "Forbidden finalization tool calls must never execute.").toBe(true);
    const removed = retractions(result.events);
    expect(removed.length === (repeat ? 2 : 1) && removed[0]?.turn === 1, "Every nonempty forbidden finalization draft must be withdrawn once.").toBe(true);
    if (repeat) {
      expect(result.error !== undefined && ownField(result.error, "code") === "OMEGA_FINAL_RESPONSE_REQUIRED", "Repeated denial must preserve the protocol error.").toBe(true);
      expect(removed[1]?.turn === 2 && result.verifications === 0, "The failing retry must withdraw its own draft without verification.").toBe(true);
    } else {
      expect(result.error === undefined && result.value?.content === answer && result.verifications === 1, "The accepted retry must remain delivered.").toBe(true);
      expect((result.beforeVerdicts[0] ?? []).some((event) => event.turn === 1 && event.event.kind === "model.stream.retracted"), "The old iteration must be settled before the next verifier runs.").toBe(true);
    }
  });

  it("withdraws a refuted repair candidate without withdrawing the accepted retry", async () => {
    let attempts = 0;
    const result = await runSettlementFixture({ retries: 1, responses: [{ content: "First draft." }, { content: answer }],
      verifier: { async verify() { return ++attempts === 1 ? refuted : accepted; } },
    });
    expect(result.error === undefined && result.verifications === 2 && result.value?.content === answer, "The repair budget must produce a second accepted answer.").toBe(true);
    expect(retractions(result.events).length === 1 && retractions(result.events)[0]?.turn === 0, "Only the refuted candidate may be withdrawn.").toBe(true);
  });

  it.each(["model.adversarial_verify.refuted", "model.adversarial_verify.exhausted", "afterTurn"] as const)("emits nothing after abort during %s", async (abortAt) => {
    const result = await runSettlementFixture({ abortAt, exhaustion: "deliver_refuted", responses: [{ content: answer }],
      verifier: { async verify() { return refuted; } },
    });
    expect(result.atAbort !== undefined && result.verifications === 1 && result.error !== undefined, "The fixture must interrupt a post-verdict await and reject.").toBe(true);
    expect(streamedText(result.atAbort ?? []) === answer && retractions(result.events).length === 0, "Interruption must leave the painted draft alone.").toBe(true);
    expect(JSON.stringify(result.events) === JSON.stringify(result.atAbort), "An already-aborted run must emit no further stream events.").toBe(true);
    if (abortAt === "afterTurn") expect(result.afterTurns === 1, "The real embodiment afterTurn must finish before the interrupt.").toBe(true);
  });

  it.each(["model.adversarial_verify.accepted", "run.finished"] as const)("does not replace or withdraw an accepted draft after abort during %s", async (abortAt) => {
    const result = await runSettlementFixture({ abortAt, responses: [{ content: answer }] });
    expect(result.atAbort !== undefined && result.error !== undefined, "A late interrupted acceptance must reject.").toBe(true);
    expect(JSON.stringify(result.events) === JSON.stringify(result.atAbort) && retractions(result.events).length === 0, "Late acceptance cancellation must emit nothing.").toBe(true);
  });

  it.each(["provider", "middleware", "model.responded", "run.finished"] as const)("withdraws a non-delivered draft after a %s failure", async (failAt) => {
    const result = await runSettlementFixture({ failAt, responses: [{ content: answer }] });
    expect(result.error !== undefined && deltas(result.events).length > 0, "The failure must occur after the draft starts painting.").toBe(true);
    expect(retractions(result.events).length === 1, "An exceptional non-abort exit must withdraw its draft exactly once.").toBe(true);
  });
});

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModelAdversarialVerifier, type AdversarialVerifier, type AdversarialVerifyInput } from "./adversarial-verify.js";
import { createContextRotDetector } from "./context-rot.js";
import { RuntimeContextManager } from "./runtime-context-manager.js";
import { createEmbodimentProfile, type TurnContext, type TurnOutcome } from "./embodiment-profile.js";
import type { ModelRequest, ModelResponse, RunOutput, TraceEvent } from "./types.js";


// r3: terminal declines are not abandoned tool claims, and publication can still fail the run.
function failReplacementPublication(config: SettlementFixture, event: ModelStreamEvent, provisional: boolean | undefined): void {
  if (ownField(config, "failAt") === "replacement_delta" && ownField(event, "kind") === "model.stream.delta" &&
      provisional !== true && ownField(event, "content") === "REPLACED") {
    throw new Error("Fixture replacement publication failed.");
  }
}

// A delta-based consumer that honors per-turn retractions instead of merely counting history.
function visibleStreamedText(events: readonly CapturedStream[]): string {
  const turns = new Map<number, string>();
  for (const { event, turn } of events) {
    const kind = ownField(event, "kind");
    if (kind === "model.stream.retracted") turns.delete(turn);
    else if (kind === "model.stream.delta") {
      const content = ownField(event, "content");
      if (typeof content === "string") turns.set(turn, (turns.get(turn) ?? "") + content);
    }
  }
  return [...turns.values()].join("");
}

const terminalRefusal: ModelResponse = {
  content: "I cannot help with that request.",
  decline: { kind: "classifier_refusal", providerReason: "refusal" },
  toolCalls: [readCall],
};

for (const native of [true, false]) describe(`terminal verifier draft publication (native=${native})`, () => {
  it("keeps a terminal refusal with unrun calls visible exactly once", async () => {
    const result = await runSettlementFixture({ native, responses: [terminalRefusal] });
    const notRun = result.value?.toolResults[0];
    const receipt = settlementReceipt(result.value);
    const calls = result.events.filter(({ event }) => ownField(event, "kind") === "model.stream.tool_call");
    expect(result.error === undefined && result.value?.content === terminalRefusal.content, "The terminal refusal must be delivered unchanged.").toBe(true);
    expect(result.modelCalls === 1 && result.verifications === 0 && result.executions === 0, "A declined tool turn must neither execute calls nor invoke the verifier or another model turn.").toBe(true);
    expect(result.resultCalls === 1 && result.value?.toolResults.length === 1 && ownField(notRun ?? {}, "ok") === false &&
      ownField(ownField(notRun ?? {}, "metadata") ?? {}, "runtimeNotRun") === "provider_declined", "The declined call must be recorded and reported exactly once as unrun.").toBe(true);
    expect(ownField(receipt ?? {}, "status") === "declined", "The terminal receipt must remain declined, not verified.").toBe(true);
    expect(result.trace.events.some((event) => ownField(event, "kind") === "tool.finished" &&
      ownField(ownField(event, "data") ?? {}, "runtimeNotRun") === "provider_declined") &&
      !result.trace.events.some((event) => ownField(event, "kind") === "tool.started"), "The trace must settle the declined call without starting execution.").toBe(true);
    expect(visibleStreamedText(result.events) === terminalRefusal.content && streamedText(result.events) === terminalRefusal.content,
      "A retraction-aware consumer must retain exactly one copy of the delivered refusal.").toBe(true);
    expect(retractions(result.events).length === 0 && deltas(result.events).length === (native ? 2 : 1),
      "An unchanged terminal refusal must not be withdrawn or replayed.").toBe(true);
    expect(calls.length === (native ? 1 : 0) && calls.every(({ provisional }) => provisional === true),
      "Settling a terminal decline must not replay provider tool cards.").toBe(true);
  });

  it("projects a changed terminal refusal without replaying its stripped calls", async () => {
    const result = await runSettlementFixture({ native, replace: true, responses: [terminalRefusal] });
    const final = result.events.slice(result.beforeToolPlan.length);
    const completion = final.find(({ event }) => ownField(event, "kind") === "model.stream.completed");
    const response = completion === undefined ? undefined : ownField(completion.event, "response");
    expect(result.error === undefined && result.value?.content === "REPLACED" && result.verifications === 0 && result.executions === 0 && result.resultCalls === 1,
      "The canonical terminal refusal must settle its calls unrun without verification.").toBe(true);
    expect(streamedText(result.beforeToolPlan) === terminalRefusal.content && retractions(result.beforeToolPlan).length === 1,
      "The replaced refusal draft must be withdrawn before settling its tool plan.").toBe(true);
    expect(visibleStreamedText(result.events) === "REPLACED" && streamedText(final) === "REPLACED" && deltas(final).length === 1,
      "Only one copy of the canonical refusal may remain visible.").toBe(true);
    expect(final.length === 3 && final.every(({ provisional }) => provisional === undefined) && retractions(result.events).length === 1,
      "The canonical refusal must use one non-provisional terminal projection.").toBe(true);
    expect(response !== undefined && ownField(response, "toolCalls") === undefined &&
      ownField(ownField(response, "decline") ?? {}, "kind") === "classifier_refusal" &&
      !final.some(({ event }) => ownField(event, "kind") === "model.stream.tool_call"), "Canonical decline publication must preserve classification without replaying the unrun calls.").toBe(true);
  });

  it("records failure rather than success when the canonical replacement sink rejects", async () => {
    let judged = "";
    const result = await runSettlementFixture({ native, replace: true, failAt: "replacement_delta", responses: [{ content: "ORIGINAL" }],
      verifier: { async verify(input: AdversarialVerifyInput) { judged = ownField(input, "claimedSolution") ?? ""; return accepted; } },
    });
    const before = result.beforeVerdicts[0] ?? [];
    const final = result.events.slice(before.length);
    const failures = result.trace.events.filter((event) => ownField(event, "kind") === "run.failed");
    const root = toOpenTelemetryGenAISpans(result.trace.events).find((span) => ownField(span, "name") === "invoke_agent settlement");
    expect(result.value === undefined && result.error instanceof Error && ownField(result.error, "message") === "Fixture replacement publication failed.",
      "The rejected publication must reject run with the original sink failure.").toBe(true);
    expect(judged === "REPLACED" && result.verifications === 1 && result.modelCalls === 1,
      "Only the canonical replacement must be accepted before the publication failure.").toBe(true);
    expect(streamedText(before) === "ORIGINAL" && retractions(before).length === 1,
      "The original draft must have streamed and been withdrawn before verification.").toBe(true);
    expect(deltas(final).length === 1 && streamedText(final) === "REPLACED" && deltas(final)[0]?.provisional === undefined,
      "The sink must fail specifically on the non-provisional replacement delta.").toBe(true);
    expect(retractions(result.events).length === 2 && visibleStreamedText(result.events) === "" &&
      ownField(result.events.at(-1)?.event ?? {}, "kind") === "model.stream.retracted", "A failed replacement publication must withdraw its partial text exactly once.").toBe(true);
    expect(!final.some(({ event }) => ownField(event, "kind") === "model.stream.completed"), "A rejected replacement delta must never reach stream completion.").toBe(true);
    expect(failures.length === 1 && !result.trace.events.some((event) => ownField(event, "kind") === "run.finished"),
      "A rejected publication must record run.failed and no successful run.finished.").toBe(true);
    expect(root !== undefined && ownField(ownField(root, "status") ?? {}, "code") === "ERROR",
      "The public GenAI exporter must mark the rejected run's root span ERROR, not OK.").toBe(true);
  });

  it("keeps replacement settlement open through a failing terminal trace write", async () => {
    const result = await runSettlementFixture({ native, replace: true, failAt: "run.finished", responses: [{ content: "ORIGINAL" }] });
    const final = result.events.slice(result.beforeVerdicts[0]?.length ?? 0);
    expect(result.error !== undefined && result.verifications === 1 && streamedText(final) === "REPLACED",
      "Canonical publication must precede the failing terminal trace write.").toBe(true);
    expect(retractions(result.events).length === 2 && visibleStreamedText(result.events) === "",
      "A terminal trace failure must still withdraw the replacement after publication.").toBe(true);
  });

  it("emits nothing after an interrupt during the replacement's terminal trace write", async () => {
    const result = await runSettlementFixture({ native, replace: true, abortAt: "run.finished", responses: [{ content: "ORIGINAL" }] });
    expect(result.error !== undefined && result.atAbort !== undefined && visibleStreamedText(result.atAbort) === "REPLACED",
      "The fixture must interrupt the terminal trace after replacement publication.").toBe(true);
    expect(JSON.stringify(result.events) === JSON.stringify(result.atAbort) && retractions(result.events).length === 1,
      "A terminal interrupt must neither withdraw nor replay the already-painted replacement.").toBe(true);
  });

  it("keeps the painted refusal when interrupted while recording its unrun call", async () => {
    const result = await runSettlementFixture({ native, abortAt: "tool.finished", responses: [terminalRefusal] });
    expect(result.error !== undefined && result.atAbort !== undefined && result.executions === 0 && result.verifications === 0,
      "Interrupting unrun-call recording must reject without executing or verifying the decline.").toBe(true);
    expect(visibleStreamedText(result.atAbort ?? []) === terminalRefusal.content && retractions(result.events).length === 0,
      "The interrupted decline must leave the partial refusal painted.").toBe(true);
    expect(JSON.stringify(result.events) === JSON.stringify(result.atAbort), "A declined-call interrupt must emit no further stream events.").toBe(true);
  });
});

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { toOpenTelemetryGenAISpans } from "./tracing.js";

// r4: a terminal outcome can already be published without any visible answer text.
interface SettlementFixture {
  readonly replacement?: ModelResponse;
}
function blockedTerminalResponse(withCalls: boolean): ModelResponse {
  return {
    content: "",
    decline: { kind: "content_blocked", providerReason: "SAFETY" },
    ...(withCalls ? { toolCalls: [readCall] } : {}),
  };
}

for (const native of [true, false]) describe(`empty terminal verifier outcomes (native=${native})`, () => {
  it.each([false, true])("commits one provisional content-blocked lifecycle (unrun calls=%s)", async (withCalls) => {
    const result = await runSettlementFixture({ native, responses: [blockedTerminalResponse(withCalls)] });
    const started = result.events.filter(({ event }) => ownField(event, "kind") === "model.stream.started");
    const completed = result.events.filter(({ event }) => ownField(event, "kind") === "model.stream.completed");
    const completion = completed[0];
    const response = completion === undefined ? undefined : ownField(completion.event, "response");
    const decline = response === undefined ? undefined : ownField(response, "decline");
    const receipt = settlementReceipt(result.value);
    const receiptDecline = ownField(receipt ?? {}, "decline");
    const calls = result.events.filter(({ event }) => ownField(event, "kind") === "model.stream.tool_call");
    const notRun = result.value?.toolResults[0];
    expect(result.error === undefined && result.value?.content === "", "A blocked outcome must deliver no invented answer text.").toBe(true);
    expect(result.modelCalls === 1 && result.executions === 0 && result.verifications === 0,
      "A blocked outcome must neither execute calls nor invoke a verifier or another model turn.").toBe(true);
    expect(started.length === 1 && completed.length === 1 && deltas(result.events).length === 0,
      "An unchanged empty decline must have one started and one completed event, with no replayed empty delta.").toBe(true);
    expect(result.events.length === 2 + (native && withCalls ? 1 : 0) && result.events.every(({ provisional }) => provisional === true),
      "The only callback lifecycle must be the original provisional sequence, without raw or reasoning events masking emptiness.").toBe(true);
    expect(response !== undefined && ownField(response, "content") === "" && ownField(decline ?? {}, "kind") === "content_blocked" &&
      ownField(decline ?? {}, "providerReason") === "SAFETY", "The sole completion must retain the provider's blocked classification.").toBe(true);
    expect(ownField(receipt ?? {}, "status") === "declined" && ownField(receiptDecline ?? {}, "kind") === "content_blocked" &&
      ownField(receiptDecline ?? {}, "providerReason") === "SAFETY", "The delivered receipt must be declined with the original classification, never verified.").toBe(true);
    expect(retractions(result.events).length === 0 && calls.length === (native && withCalls ? 1 : 0),
      "Committing an unchanged blocked outcome must neither withdraw it nor replay unrun tool cards.").toBe(true);
    expect(result.resultCalls === (withCalls ? 1 : 0) && result.value?.toolResults.length === (withCalls ? 1 : 0),
      "Only calls actually included in the declined response may be recorded as unrun.").toBe(true);
    if (withCalls) {
      expect(ownField(notRun ?? {}, "ok") === false && ownField(ownField(notRun ?? {}, "metadata") ?? {}, "runtimeNotRun") === "provider_declined",
        "The blocked call must carry the provider-declined unrun marker.").toBe(true);
      expect(JSON.stringify(result.beforeToolPlan) === JSON.stringify(result.events),
        "The entire provisional decline must precede unrun-call recording without any terminal replay afterward.").toBe(true);
    }
    expect(!result.trace.events.some((event) => ownField(event, "kind") === "tool.started") &&
      result.trace.events.filter((event) => ownField(event, "kind") === "run.finished").length === 1 &&
      !result.trace.events.some((event) => ownField(event, "kind") === "run.failed"), "The declined run must finish once without execution or failure.").toBe(true);
    if (!native) expect(result.events.every(({ event }) => ownField(ownField(event, "metadata") ?? {}, "synthetic") === true),
      "The synthetic regression must exercise the runtime's fallback lifecycle rather than a native provider stream.").toBe(true);
  });

  it.each([false, true])("projects a genuinely replaced empty decline once (unrun calls=%s)", async (withCalls) => {
    const result = await runSettlementFixture({ native, replace: true, responses: [blockedTerminalResponse(withCalls)] });
    const removed = retractions(result.events);
    const final = result.events.filter(({ provisional }) => provisional !== true);
    const replacement = final.filter(({ event }) => ownField(event, "kind") !== "model.stream.retracted");
    const completion = replacement.find(({ event }) => ownField(event, "kind") === "model.stream.completed");
    const response = completion === undefined ? undefined : ownField(completion.event, "response");
    expect(result.error === undefined && result.value?.content === "REPLACED" && result.modelCalls === 1 &&
      result.executions === 0 && result.verifications === 0, "A replacement decline must settle without executing or verifying a claim.").toBe(true);
    expect(removed.length === 1 && ownField(ownField(removed[0]?.event ?? {}, "metadata") ?? {}, "reason") === "canonical_response_changed",
      "An empty published outcome must be withdrawn when its canonical content changes.").toBe(true);
    expect(final.length === 4 && ownField(final[0]?.event ?? {}, "kind") === "model.stream.retracted" &&
      replacement.length === 3 && ownField(replacement[0]?.event ?? {}, "kind") === "model.stream.started" &&
      ownField(replacement[2]?.event ?? {}, "kind") === "model.stream.completed", "Withdrawal must precede exactly one canonical replacement lifecycle.").toBe(true);
    expect(deltas(result.events).length === 1 && streamedText(result.events) === "REPLACED" && visibleStreamedText(result.events) === "REPLACED",
      "A genuinely changed empty decline must still publish its canonical text exactly once.").toBe(true);
    expect(response !== undefined && ownField(response, "toolCalls") === undefined &&
      ownField(ownField(response, "decline") ?? {}, "kind") === "content_blocked" && ownField(settlementReceipt(result.value) ?? {}, "status") === "declined",
      "The replacement must preserve the declined classification and receipt without replaying stripped calls.").toBe(true);
    expect(result.resultCalls === (withCalls ? 1 : 0) && result.events.filter(({ event }) => ownField(event, "kind") === "model.stream.tool_call").length === (native && withCalls ? 1 : 0),
      "Replacing an empty outcome must not change unrun-call accounting or replay tool cards.").toBe(true);
  });

  it("replaces a changed structural decline even when its text is unchanged", async () => {
    const original = blockedTerminalResponse(true);
    const result = await runSettlementFixture({ native, replace: true, responses: [original],
      replacement: { ...original, decline: { kind: "content_blocked", providerReason: "BLOCKLIST" } },
    });
    const final = result.events.filter(({ provisional }) => provisional !== true);
    const completion = final.find(({ event }) => ownField(event, "kind") === "model.stream.completed");
    const response = completion === undefined ? undefined : ownField(completion.event, "response");
    const receipt = settlementReceipt(result.value);
    expect(result.error === undefined && result.value?.content === "" && result.executions === 0 && result.verifications === 0 && result.resultCalls === 1,
      "A structurally replaced decline must remain empty and settle calls unrun without verification.").toBe(true);
    expect(retractions(result.events).length === 1 && final.length === 4 && deltas(final).length === 1 && streamedText(final) === "",
      "A changed terminal classification must withdraw the old outcome and project one replacement, even with identical empty text.").toBe(true);
    expect(response !== undefined && ownField(response, "toolCalls") === undefined &&
      ownField(ownField(response, "decline") ?? {}, "providerReason") === "BLOCKLIST" && ownField(receipt ?? {}, "status") === "declined" &&
      ownField(ownField(receipt ?? {}, "decline") ?? {}, "providerReason") === "BLOCKLIST", "Canonical publication and the declined receipt must agree on the new structural reason.").toBe(true);
  });

  it.each(["model.responded", "run.finished"] as const)("withdraws an empty published outcome after a non-abort %s failure", async (failAt) => {
    const result = await runSettlementFixture({ native, failAt, responses: [blockedTerminalResponse(false)] });
    expect(result.error !== undefined && result.value === undefined && result.executions === 0 && result.verifications === 0,
      "Failure after an empty provisional decline must reject without executing or verifying it.").toBe(true);
    expect(result.events.filter(({ event }) => ownField(event, "kind") === "model.stream.started").length === 1 &&
      result.events.filter(({ event }) => ownField(event, "kind") === "model.stream.completed").length === 1 && deltas(result.events).length === 0,
      "Failure settlement must not replay an empty terminal lifecycle before withdrawing it.").toBe(true);
    expect(retractions(result.events).length === 1 && ownField(result.events.at(-1)?.event ?? {}, "kind") === "model.stream.retracted",
      "Non-delivery must withdraw the published terminal outcome even without visible text, including a failing terminal trace.").toBe(true);
  });

  it("keeps an empty published outcome untouched after a terminal-trace interrupt", async () => {
    const result = await runSettlementFixture({ native, abortAt: "run.finished", responses: [blockedTerminalResponse(true)] });
    expect(result.error !== undefined && result.atAbort !== undefined && result.executions === 0 && result.verifications === 0 && result.resultCalls === 1,
      "A terminal-trace interrupt must reject the empty declined run after unrun-call settlement.").toBe(true);
    expect(JSON.stringify(result.events) === JSON.stringify(result.atAbort) && retractions(result.events).length === 0 && deltas(result.events).length === 0,
      "An interrupted empty decline must emit neither retraction nor replay after cancellation.").toBe(true);
    expect(result.events.filter(({ event }) => ownField(event, "kind") === "model.stream.started").length === 1 &&
      result.events.filter(({ event }) => ownField(event, "kind") === "model.stream.completed").length === 1,
      "The empty decline must already be published only once when the terminal trace is interrupted.").toBe(true);
  });
});

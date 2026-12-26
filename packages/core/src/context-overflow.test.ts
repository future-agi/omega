import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import type { ModelLimits } from "./model-registry/capabilities.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { estimateContextTokens } from "./context-budget.js";
import { ProviderRegistry, withRefusedRetry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { RuntimeContextManager } from "./runtime-context-manager.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink, toOpenTelemetryGenAISpans } from "./tracing.js";
import type { AgentSpec, JsonObject, Message, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, ToolDefinition } from "./types.js";

/**
 * C7 (phase-0 IMPROVEMENT-CANDIDATES "C7", CHALLENGE "C7."): a run without a context manager (the lean profile) sends
 * every message of the run on every turn. On LAB glm5-audit bankruptcy (2026-10-19) the audit phase reached 202,687
 * input tokens (calls.jsonl n=58), and its next request was refused with "The input (202767 tokens) is longer than the
 * model's context length (202752 tokens)." The phase failed, and its seven edits were never rendered.
 *
 * WindowedProvider is that route in small: a window of WINDOW tokens counted at 3.6 characters per token (what GLM-5
 * counted on that run), the same refusal for a longer request, and, unless told to declare it, no declared limits
 * (the vertex-maas route declares none).
 */
const WINDOW = 20_000;
const DOC_CHARS = 12_000;
const GOAL = "Read doc-0 to doc-9, then say so.";
const RECEIPT = /^\[Result removed to fit the context window: .+, \d+ characters\. The call already ran; repeat it only if you need its output and it is safe to run again\.\]$/;

/** The refusal as the LAB run's metrics.json recorded it, with this request's numbers. */
function sglangRefusal(input: number): string {
  return `400 [{\n  "error": {\n    "code": 400,\n    "message": "The input (${input} tokens) is longer than the model's context length (${WINDOW} tokens).",\n    "status": "INVALID_ARGUMENT"\n  }\n}\n]`;
}

class WindowedProvider implements ModelProvider {
  readonly id = "windowed-model";
  readonly supports = ["text"] as const;
  readonly limits?: ModelLimits;
  /** Every request received, accepted or refused, as it was then. */
  readonly requests: ModelRequest[] = [];
  /** Indexes into `requests` of the refused ones. */
  readonly refused: number[] = [];
  private accepted = 0;

  constructor(
    private readonly script: (call: number) => ModelResponse,
    private readonly options: { readonly declare?: boolean; readonly refusal?: (input: number) => string } = {}
  ) {
    if (options.declare === true) this.limits = { contextTokens: { value: WINDOW, source: "builtin" } };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    // The runtime keeps appending to the transcript array a request refers to: keep this request's copy.
    this.requests.push({ ...request, messages: [...request.messages] });
    const input = countTokens(request);
    if (input > WINDOW) {
      this.refused.push(this.requests.length - 1);
      throw new ModelProviderHttpError(`Model provider ${this.id} failed: ${(this.options.refusal ?? sglangRefusal)(input)}`, 400);
    }
    const response = this.script(this.accepted);
    this.accepted += 1;
    return { ...response, usage: { inputTokens: input, outputTokens: 20, totalTokens: input + 20 } };
  }
}

/** The provider's own count: every character of the messages, the call arguments and the tool schemas, at 3.6 a token. */
function countTokens(request: ModelRequest): number {
  let chars = JSON.stringify(request.tools ?? []).length;
  for (const message of request.messages) {
    chars += text(message).length + 16;
    for (const call of message.toolCalls ?? []) chars += call.name.length + JSON.stringify(call.arguments ?? {}).length;
  }
  return Math.ceil(chars / 3.6);
}

const readDoc = defineTool({
  name: "read_doc",
  description: "Read a source document.",
  inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },
  execute: async (input: { name: string }) => `${input.name}: ${"clause text ".repeat(DOC_CHARS / 12)}`
});

const write = defineTool({
  name: "write",
  description: "Write a file.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"],
    additionalProperties: false
  },
  execute: async (input: { path: string; content: string }) => ({ written: input.path })
});

function reads(count: number, id: (call: number) => string = (call) => `r${call}`): (call: number) => ModelResponse {
  return (call) =>
    call < count
      ? { content: "", toolCalls: [{ id: id(call), name: "read_doc", arguments: { name: `doc-${call}` } }] }
      : { content: "All documents read." };
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omega-context-overflow-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function agent(tools: string[] = ["read_doc"]): AgentSpec {
  return { id: "c7-agent", name: "C7 agent", instructions: "Do the task with your tools.", model: "windowed-model", tools, sandbox: { mode: "local", root } };
}

function runtimeFor(
  provider: ModelProvider,
  trace: InMemoryTraceSink,
  options: {
    readonly maxTurns?: number;
    readonly contextManager?: RuntimeContextManager;
    readonly middleware?: readonly RuntimeMiddleware[];
    readonly tools?: readonly ToolDefinition[];
  } = {}
): OmegaRuntime {
  const tools = new ToolRegistry().register(readDoc).register(write);
  for (const tool of options.tools ?? []) tools.register(tool);
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools,
    maxTurns: options.maxTurns ?? 30,
    trace,
    ...(options.contextManager !== undefined ? { contextManager: options.contextManager } : {}),
    ...(options.middleware !== undefined ? { middleware: [...options.middleware] } : {})
  });
}

function writes(count: number): (call: number) => ModelResponse {
  const body = "drafted paragraph ".repeat(DOC_CHARS / 18);
  return (call) =>
    call < count
      ? { content: "", toolCalls: [{ id: `w${call}`, name: "write", arguments: { path: `notes/part-${call}.md`, content: body } }] }
      : { content: "All parts written." };
}

function text(message: Message): string {
  return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
}

function receipts(request: ModelRequest): string[] {
  return request.messages.filter((m) => m.role === "tool" && RECEIPT.test(text(m))).map(text);
}

function cuts(trace: InMemoryTraceSink): JsonObject[] {
  return trace.events.filter((event) => event.kind === "model.context_overflow.trimmed").map((event) => event.data);
}

/** Between cuts, each request starts with the one before it, message for message. */
function expectStablePrefixBetweenCuts(requests: readonly ModelRequest[]): void {
  for (let i = 0; i + 1 < requests.length; i += 1) {
    const [current, next] = [requests[i]!, requests[i + 1]!];
    if (receipts(next).length !== receipts(current).length || next.messages.length <= current.messages.length) continue;
    expect(next.messages.slice(0, current.messages.length)).toEqual(current.messages);
  }
}

describe("context-overflow guard: a run is not lost to a request longer than the model's context window", () => {
  it("cuts the run's oldest tool results to receipts before a request would pass a declared window; requests that fit go as built", async () => {
    const provider = new WindowedProvider(reads(10), { declare: true });
    const trace = new InMemoryTraceSink();
    const output = await runtimeFor(provider, trace).run(agent(), { input: GOAL, sessionId: "c7-declared" });

    expect(output.content).toBe("All documents read.");
    expect(provider.refused).toEqual([]);
    expect(provider.requests).toHaveLength(11);
    const first = cuts(trace)[0];
    expect(first).toMatchObject({ trigger: "estimate", limitTokens: WINDOW, limitSource: "contextTokens", budgetTokens: 15_000, fits: true });
    // Until the first cut every request is the transcript as built.
    const firstCut = provider.requests.findIndex((request) => receipts(request).length > 0);
    expect(firstCut).toBeGreaterThan(2);
    for (const request of provider.requests.slice(0, firstCut)) {
      expect(request.messages.filter((m) => m.role === "tool").every((m) => text(m).includes("clause text"))).toBe(true);
    }
    // The cut: the oldest results are receipts that name the call; the newest result is whole; the goal is kept.
    const cut = provider.requests[firstCut]!;
    expect(receipts(cut)[0]).toMatch(/^\[Result removed to fit the context window: read_doc doc-0 → ok, \d+ characters\./);
    expect(text(cut.messages.filter((m) => m.role === "tool").at(-1)!)).toContain("clause text");
    expect(cut.messages.filter((m) => m.role === "user").map(text)).toEqual([GOAL]);
    expectStablePrefixBetweenCuts(provider.requests);
    // The transcript itself is never cut.
    expect(output.messages.some((m) => RECEIPT.test(text(m)))).toBe(false);
  });

  it("learns the window from a refusal that states it, sends the cut request once more, and cuts later turns before sending", async () => {
    const provider = new WindowedProvider(reads(10));
    const trace = new InMemoryTraceSink();
    const output = await runtimeFor(provider, trace).run(agent(), { input: GOAL, sessionId: "c7-learned" });

    expect(output.content).toBe("All documents read.");
    expect(provider.refused).toHaveLength(1);
    const refusedAt = provider.refused[0]!;
    // The route declares no window, so nothing was cut before the refusal.
    for (const request of provider.requests.slice(0, refusedAt + 1)) expect(receipts(request)).toEqual([]);
    const retry = provider.requests[refusedAt + 1]!;
    expect(receipts(retry).length).toBeGreaterThan(0);
    expect(countTokens(retry)).toBeLessThan(countTokens(provider.requests[refusedAt]!));
    expect(retry.messages.at(-1)).toEqual(provider.requests[refusedAt]!.messages.at(-1));
    const [learned, ...later] = cuts(trace);
    expect(learned).toMatchObject({ trigger: "provider_rejection", limitTokens: WINDOW, limitSource: "provider_rejection", fits: true });
    expect(String(learned!.providerError)).toContain(`is longer than the model's context length (${WINDOW} tokens).`);
    expect(later.length).toBeGreaterThan(0);
    expect(later.every((cut) => cut.trigger === "estimate" && cut.limitSource === "provider_rejection")).toBe(true);
    expectStablePrefixBetweenCuts(provider.requests.slice(refusedAt + 1));
  });

  for (const streamed of [true, false]) {
    it(`records the refused call and the call sent once more as two calls, on a ${streamed ? "streamed route behind the transport retry, as the LAB route is" : "route that does not stream"}`, async () => {
      // The vertex-maas route streams: its 400 is thrown inside stream(), before any event, and reaches the runtime
      // through createRetryingModelProvider (which does not retry a 400) and the runtime's stream collector.
      const windowed = new WindowedProvider(reads(10));
      const route: ModelProvider = streamed
        ? createRetryingModelProvider(
            {
              id: windowed.id,
              supports: windowed.supports,
              generate: (request) => windowed.generate(request),
              async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
                const response = await windowed.generate(request);
                yield { kind: "model.stream.completed", response };
              }
            },
            withRefusedRetry({})
          )
        : windowed;
      const trace = new InMemoryTraceSink();
      const seen: string[] = [];
      const middlewareSaw: number[] = [];
      const counting: RuntimeMiddleware = { name: "counting", beforeModel: (request) => void middlewareSaw.push(request.messages.length) };
      const output = await runtimeFor(route, trace, { middleware: [counting] }).run(
        agent(),
        { input: GOAL, sessionId: `c7-${streamed ? "streamed" : "generated"}` },
        { onModelStreamEvent: (event, context) => void seen.push(`${context.turn}:${event.kind}`) }
      );

      expect(output.content).toBe("All documents read.");
      expect(windowed.refused).toHaveLength(1);
      const refusedAt = windowed.refused[0]!;
      const refusedTurn = cuts(trace).find((cut) => cut.trigger === "provider_rejection")!.turn;
      const turnKinds = trace.events.filter((event) => event.data.turn === refusedTurn && event.kind.startsWith("model.")).map((event) => event.kind);
      expect(turnKinds).toEqual([
        "model.requested",
        ...(streamed ? ["model.stream.started"] : []),
        "model.stream.failed",
        "model.context_overflow.trimmed",
        "model.requested",
        ...(streamed ? ["model.stream.started", "model.stream.completed"] : []),
        "model.responded"
      ]);
      // Every physical call has its own model.requested, and the beforeModel middleware saw each one.
      const requested = trace.events.filter((event) => event.kind === "model.requested");
      expect(requested).toHaveLength(windowed.requests.length);
      expect(middlewareSaw).toEqual(windowed.requests.map((request) => request.messages.length));
      const [refused, refit] = requested.filter((event) => event.data.turn === refusedTurn);
      expect(refused!.data.refit).toBeUndefined();
      expect(refit!.data).toMatchObject({ refit: "context_overflow", messageCount: windowed.requests[refusedAt + 1]!.messages.length });
      expect(Number(refit!.data.approximateRequestCharacters)).toBeLessThan(Number(refused!.data.approximateRequestCharacters));
      // The refused call is an ERROR span with no usage; the call sent once more is an OK span with its own usage.
      const spans = toOpenTelemetryGenAISpans(trace.events).filter((span) => span.name.startsWith("chat") && span.attributes["omega.turn"] === refusedTurn);
      expect(spans.map((span) => span.status.code)).toEqual(["ERROR", "OK"]);
      expect(spans[0]!.attributes["gen_ai.usage.input_tokens"]).toBeUndefined();
      expect(spans[1]!.attributes["gen_ai.usage.input_tokens"]).toBe(countTokens(windowed.requests[refusedAt + 1]!));
      // A consumer sees the refused call end before the second one starts.
      expect(seen.filter((kind) => kind.startsWith(`${refusedTurn}:`))).toEqual([
        `${refusedTurn}:model.stream.started`,
        `${refusedTurn}:model.stream.failed`,
        `${refusedTurn}:model.stream.started`,
        `${refusedTurn}:model.stream.completed`
      ]);
    });
  }

  // Behaviour cell moved, with its paired RED in request-size-limit.test.ts ("a context_length_exceeded refusal that
  // states no window gets one cut and one more send"). The finding: "On a 413 or a context-length refusal (classify
  // both: HTTP 413, and the provider's context_length_exceeded / "maximum context length" refusal codes on the
  // chat-completions, responses and anthropic routes), compact and retry once." The cell read: "leaves a refusal that
  // states no window as it was: one request, the same error", with the run rejected and one refused request.
  it("answers a context_length_exceeded refusal that states no window with one cut and one more send", async () => {
    const refusal = (): string =>
      '400 {"error":{"message":"The request is too long for this model.","type":"invalid_request_error","code":"context_length_exceeded"}}';
    const provider = new WindowedProvider(reads(10), { refusal });
    const trace = new InMemoryTraceSink();

    const output = await runtimeFor(provider, trace).run(agent(), { input: GOAL, sessionId: "c7-unstated" });
    expect(output.content).toBe("All documents read.");
    expect(provider.refused).toHaveLength(1);
    const retry = provider.requests[provider.refused[0]! + 1]!;
    expect(receipts(retry).length).toBeGreaterThan(0);
    expect(cuts(trace)).toEqual([]);
    const limited = trace.events.filter((event) => event.kind === "model.context_compacted_for_limit").map((event) => event.data);
    expect(limited[0]).toMatchObject({ cause: "context_length", trigger: "provider_rejection", status: 400, limitSource: "provider_refusal" });
  });

  it("drops the oldest whole turns for a digest when their size is in the call arguments, which receipts cannot shrink", async () => {
    const provider = new WindowedProvider(writes(10), { declare: true });
    const trace = new InMemoryTraceSink();
    const output = await runtimeFor(provider, trace).run(agent(["write"]), { input: "Write parts 0 to 9.", sessionId: "c7-digest" });

    expect(output.content).toBe("All parts written.");
    expect(provider.refused).toEqual([]);
    const cut = provider.requests.find((request) => request.messages.some((m) => text(m).startsWith("[EARLIER IN THIS TASK]")))!;
    expect(cut).toBeDefined();
    const at = cut.messages.findIndex((m) => text(m).startsWith("[EARLIER IN THIS TASK]"));
    // The digest stands right after the run's input, and says which files the dropped turns wrote.
    expect(cut.messages[at - 1]).toMatchObject({ role: "user", content: "Write parts 0 to 9." });
    expect(text(cut.messages[at]!)).toContain("Files you wrote or edited in that part: notes/part-0.md");
    // What follows is whole turns: an assistant call, then its result; the newest call is still there.
    expect(cut.messages[at + 1]).toMatchObject({ role: "assistant" });
    expect(cut.messages.at(-1)).toMatchObject({ role: "tool" });
    expect(cuts(trace)[0]).toMatchObject({ trigger: "estimate", receipted: 0, fits: true });
    expect(Number(cuts(trace)[0]!.dropped)).toBeGreaterThan(0);
  });

  it("cuts under a context manager whose window is wider than the model's, and the manager still measures the turn's hints", async () => {
    // A manager sized for a bigger model than the route (windowMax 1M, never compacting) passes the transcript through;
    // the guard is what keeps the request inside the route's 20,000 tokens. Its review measures the transient tail of
    // the request (here the final-turn [BUDGET] warning) from the same request the guard cut.
    const contextManager = new RuntimeContextManager({
      thresholds: { compactAtTokenFraction: 0.99, consolidateAtEpisodicPressure: 1_000, stuckRepeatCount: 1_000, stallTurns: 1_000, maxFreshStarts: 0 },
      windowMax: 1_000_000,
      engageMinTokens: 900_000
    });
    const provider = new WindowedProvider(writes(11), { declare: true });
    const trace = new InMemoryTraceSink();
    const output = await runtimeFor(provider, trace, { maxTurns: 12, contextManager }).run(agent(["write"]), {
      input: "Write parts 0 to 10.",
      sessionId: "c7-context-manager"
    });

    expect(output.content).toBe("All parts written.");
    expect(provider.refused).toEqual([]);
    expect(cuts(trace).some((cut) => Number(cut.dropped) > 0)).toBe(true);
    // Turn 10 is a tool turn with the [BUDGET] warning (two turns left), and its request carries a digest.
    const warned = provider.requests[10]!;
    expect(text(warned.messages.at(-1)!)).toMatch(/^\[BUDGET\]/);
    expect(warned.messages.some((m) => text(m).startsWith("[EARLIER IN THIS TASK]"))).toBe(true);
    const review = trace.events.find((event) => event.kind === "context.reviewed" && event.data.turn === 10);
    expect(review?.data.transientTokens).toBe(estimateContextTokens([warned.messages.at(-1)!]));
  });

  it("never cuts the history or the run's input, only the run's own tool results", async () => {
    const history: Message[] = [
      { role: "user", content: "What does doc-h say?" },
      { role: "assistant", content: "", toolCalls: [{ id: "h0", name: "read_doc", arguments: { name: "doc-h" } }] },
      { role: "tool", name: "read_doc", toolCallId: "h0", content: `doc-h: ${"clause text ".repeat(DOC_CHARS / 12)}` },
      { role: "assistant", content: "doc-h is a clause list." }
    ];
    const provider = new WindowedProvider(reads(8), { declare: true });
    const trace = new InMemoryTraceSink();
    const output = await runtimeFor(provider, trace).run(agent(), { input: GOAL, history, sessionId: "c7-history" });

    expect(output.content).toBe("All documents read.");
    expect(provider.refused).toEqual([]);
    expect(cuts(trace).length).toBeGreaterThan(0);
    for (const request of provider.requests) {
      expect(request.messages.find((m) => m.toolCallId === "h0")).toEqual(history[2]);
      expect(request.messages.filter((m) => m.role === "user").map(text)).toEqual(["What does doc-h say?", GOAL]);
    }
  });

  for (const declare of [true, false]) {
    it(`leaves a follow-up's history whole when it alone passes the ${declare ? "declared" : "stated"} window: the run fails at its first request, as before`, async () => {
      // A session follow-up (Omega Agents, CLI chat): the history ends with the previous run's answer after its tool
      // work. That work is the history's, not this run's, and is sent as it is.
      const history: Message[] = [{ role: "user", content: "Read doc-h0 to doc-h7." }];
      for (let h = 0; h < 8; h += 1) {
        history.push({ role: "assistant", content: "", toolCalls: [{ id: `h${h}`, name: "read_doc", arguments: { name: `doc-h${h}` } }] });
        history.push({ role: "tool", name: "read_doc", toolCallId: `h${h}`, content: `doc-h${h}: ${"clause text ".repeat(DOC_CHARS / 12)}` });
      }
      history.push({ role: "assistant", content: "Read them all." });
      const provider = new WindowedProvider(reads(2), { declare });
      const trace = new InMemoryTraceSink();

      await expect(runtimeFor(provider, trace).run(agent(), { input: "Now read doc-0 and doc-1.", history, sessionId: "c7-history-over" })).rejects.toThrow(
        "is longer than the model's context length"
      );
      expect(provider.requests).toHaveLength(1);
      expect(provider.requests[0]!.messages.slice(1, history.length + 1)).toEqual(history);
      expect(cuts(trace)).toEqual([]);
    });
  }

  it("cuts the same way when every call has the same id, as on a route that omits call ids", async () => {
    // ChatCompletionStreamState.toolCalls() names a call `tool_${index}` when the server sends no id: every turn's
    // single call is then `tool_0`. The run must see what it sees with unique ids.
    const runWith = async (id: (call: number) => string) => {
      const provider = new WindowedProvider(reads(12, id), { declare: true });
      const trace = new InMemoryTraceSink();
      const output = await runtimeFor(provider, trace).run({ ...agent(), memory: { sourceTimestamps: false } }, { input: GOAL, sessionId: "c7-ids" }); // W-ON-1: sourceTimestamps default ON stamps per-run wall-clock metadata; pin opt-out for the identical-requests check
      return { output, provider, cuts: cuts(trace) };
    };
    const unique = await runWith((call) => `r${call}`);
    const repeating = await runWith(() => "tool_0");
    const withoutIds = (requests: readonly ModelRequest[]): unknown =>
      JSON.parse(JSON.stringify(requests.map((r) => r.messages), (key, value: unknown) => (key === "id" || key === "toolCallId" ? "id" : value)));

    expect(repeating.output.content).toBe("All documents read.");
    expect(withoutIds(repeating.provider.requests)).toEqual(withoutIds(unique.provider.requests));
    expect(repeating.cuts).toEqual(unique.cuts);
    expect(repeating.cuts.length).toBeGreaterThan(1);
    const last = repeating.provider.requests.at(-1)!;
    expect(receipts(last)).toHaveLength(Number(repeating.cuts.at(-1)!.receiptedTotal));
    receipts(last).forEach((receipt, n) => expect(receipt).toMatch(new RegExp(`^\\[Result removed to fit the context window: read_doc doc-${n} → ok, `)));
    expectStablePrefixBetweenCuts(repeating.provider.requests);
  });

  it("runs a repeated find_files again once its result was cut, rather than answering that it already ran", async () => {
    // find_files is read-only and repeat-guarded (repeatPolicy "reuse-until-mutation"): an unchanged repeat is answered
    // "use the prior receipt". Once the guard has taken that result out of the request, the repeat must run.
    const tree = join(root, "tree");
    for (let dir = 0; dir < 6; dir += 1) {
      mkdirSync(join(tree, `area-${dir}`, "src", "deeply", "nested", "module"), { recursive: true });
      for (let file = 0; file < 250; file += 1) writeFileSync(join(tree, `area-${dir}`, "src", "deeply", "nested", "module", `component-${file}.ts`), "");
    }
    const find = (call: number, dir: number): ModelResponse => ({
      content: "",
      toolCalls: [{ id: `f${call}`, name: "find_files", arguments: { name: "**/*.ts", path: `area-${dir}` } }]
    });
    const provider = new WindowedProvider((call) => (call < 6 ? find(call, call) : call === 6 ? find(6, 0) : { content: "Found them." }), { declare: true });
    const trace = new InMemoryTraceSink();
    const findFiles = createBaselineBashTools({ cwd: tree, loginShell: false }).find((tool) => tool.name === "find_files")!;
    const output = await runtimeFor(provider, trace, { tools: [findFiles] }).run(
      { ...agent(["find_files"]), sandbox: { mode: "local", root: tree } },
      { input: "List the TypeScript files of every area.", sessionId: "c7-repeat" }
    );

    expect(output.content).toBe("Found them.");
    const last = provider.requests.at(-1)!;
    expect(text(last.messages.find((m) => m.toolCallId === "f0")!)).toMatch(/^\[Result removed to fit the context window: find_files area-0 → ok, /);
    expect(trace.events.filter((event) => event.kind === "tool.repeat_suppressed")).toEqual([]);
    const again = output.toolResults.find((result) => result.id === "f6")!;
    expect(again.ok).toBe(true);
    expect(again.content).toMatchObject({ count: 250 });
    expect(again.metadata?.repeatSuppressed).toBeUndefined();
  });

  it("runs a repeated find_files again when the retry after a refusal went out without its result", async () => {
    const tree = join(root, "refused-tree");
    for (let dir = 0; dir < 12; dir += 1) {
      mkdirSync(join(tree, `area-${dir}`, "src", "deeply", "nested", "module"), { recursive: true });
      for (let file = 0; file < 250; file += 1) writeFileSync(join(tree, `area-${dir}`, "src", "deeply", "nested", "module", `component-${file}.ts`), "");
    }
    let asked = false;
    const provider: WindowedProvider = new WindowedProvider((call) => {
      if (asked) return { content: "Found them." };
      // The first answer to the request that was sent once more after the refusal repeats the first call.
      asked = provider.refused.length > 0;
      return { content: "", toolCalls: [{ id: `f${call}`, name: "find_files", arguments: { name: "**/*.ts", path: `area-${asked ? 0 : call}` } }] };
    });
    const trace = new InMemoryTraceSink();
    const findFiles = createBaselineBashTools({ cwd: tree, loginShell: false }).find((tool) => tool.name === "find_files")!;
    const output = await runtimeFor(provider, trace, { tools: [findFiles] }).run(
      { ...agent(["find_files"]), sandbox: { mode: "local", root: tree } },
      { input: "List the TypeScript files of every area.", sessionId: "refused-repeat" }
    );
    expect(output.content).toBe("Found them.");
    expect(provider.refused).toHaveLength(1);
    const listed = (request: ModelRequest) => request.messages.some((m) => m.toolCallId === "f0" && text(m).includes("component-1.ts"));
    expect(listed(provider.requests[provider.refused[0]!]!)).toBe(true);
    expect(listed(provider.requests[provider.refused[0]! + 1]!)).toBe(false);
    const again = output.toolResults.at(-1)!;
    expect(again.content).toMatchObject({ count: 250 });
    expect(again.metadata?.repeatSuppressed).toBeUndefined();
  });
});

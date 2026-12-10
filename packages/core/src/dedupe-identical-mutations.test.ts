import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type OmegaRuntimeRunOptions,
  type ToolDefinition
} from "./index.js";

/**
 * The `dedupeIdenticalMutations` run option: off by default. When a run sets it, a call to a tool that declares
 * `mutating: true` (and not `idempotent: true`) whose exact arguments match a call that already succeeded in the run is
 * not run; the model gets a receipt naming the earlier call. A failed call does not count, changed arguments run, and a
 * run without the option runs every call as before.
 */

type Annotations = NonNullable<ToolDefinition["annotations"]>;

let serial = 0;

class ScriptedProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(readonly id: string, private readonly script: readonly (readonly JsonObject[])[]) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const index = this.requests.length;
    this.requests.push(request);
    const calls = this.script[index];
    if (calls === undefined) return { content: "Done." };
    return {
      content: "Working.",
      toolCalls: calls.map((args, n) => ({ id: `call-${index}-${n}`, name: this.toolName, arguments: { ...args } }))
    };
  }

  toolName = "";
}

interface Setup {
  /** The arguments of the tool's calls, one call per turn. */
  readonly calls: readonly JsonObject[];
  /** The run options; absent passes none. */
  readonly options?: OmegaRuntimeRunOptions;
  /** Whether the tool declares `mutating: true` (default true). */
  readonly mutating?: boolean;
  readonly annotations?: Annotations;
  readonly schema?: JsonObject;
  /** Fails the tool's nth execution (1-based) when it returns true. */
  readonly failOn?: (execution: number) => boolean;
}

const NOTE_SCHEMA: JsonObject = { type: "object", properties: { note: { type: "string" } }, additionalProperties: false };

async function run(setup: Setup) {
  serial += 1;
  const name = `add_item_${serial}`;
  let executions = 0;
  const provider = new ScriptedProvider(`dedupe-model-${serial}`, setup.calls.map((args) => [args]));
  provider.toolName = name;
  const trace = new InMemoryTraceSink();
  const tools = new ToolRegistry().register(defineTool({
    name,
    description: "Adds an item.",
    inputSchema: setup.schema ?? NOTE_SCHEMA,
    ...(setup.mutating === false ? {} : { mutating: true }),
    ...(setup.annotations !== undefined ? { annotations: setup.annotations } : {}),
    execute: () => {
      executions += 1;
      if (setup.failOn?.(executions) === true) throw new Error("add failed");
      return { added: executions };
    }
  }));
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, trace, maxTurns: 12 });
  const agent = {
    id: `dedupe-agent-${serial}`,
    name: "Dedupe agent",
    instructions: "Add the item and answer.",
    model: provider.id,
    tools: [name],
    sandbox: { mode: "none" as const }
  };
  const input = { input: "Add the item.", sessionId: `dedupe-session-${serial}` };
  const output = setup.options === undefined ? await runtime.run(agent, input) : await runtime.run(agent, input, setup.options);
  const results = output.toolResults.filter((result) => result.name === name);
  const suppressed = trace.events.filter((event) => event.kind === "tool.repeat_suppressed");
  return { output, results, suppressed, provider, name, executions: () => executions };
}

const ON: OmegaRuntimeRunOptions = { dedupeIdenticalMutations: true };
const RECEIPT_TEXT =
  "Not run: a call to this tool with these exact arguments already succeeded in this run; " +
  "its result is in the earlier tool message. Call it with different arguments to make another change.";

const flags = (results: readonly { metadata?: Record<string, unknown> }[]) =>
  results.map((result) => result.metadata?.repeatSuppressed === true);

beforeEach(() => {
  vi.spyOn(process, "emitWarning").mockImplementation((() => undefined) as typeof process.emitWarning);
});
afterEach(() => vi.restoreAllMocks());

describe("dedupeIdenticalMutations", () => {
  it("an exact repeat of a mutating call that succeeded is not run and returns a receipt naming the earlier call", async () => {
    const { results, suppressed, executions, name } = await run({ options: ON, calls: [{ note: "milk" }, { note: "milk" }] });
    expect(executions()).toBe(1);
    expect(results[0]).toMatchObject({ ok: true, content: { added: 1 } });
    expect(results[1]).toMatchObject({
      ok: true,
      metadata: { repeatSuppressed: true, repeatPolicy: "reuse-until-mutation", priorCallId: "call-0-0", repeatReason: "identical_mutation" },
      content: {
        ok: true,
        protocol: "omega-runtime-tool-repeat-guard/v0",
        tool: name,
        repeated: true,
        priorCallId: "call-0-0",
        reason: "identical_mutation",
        guidance: RECEIPT_TEXT
      }
    });
    expect(results[1]?.content).not.toHaveProperty("added");
    expect(results[1]?.content).not.toHaveProperty("idempotencyKeyArgument");
    expect(suppressed).toHaveLength(1);
    expect(suppressed[0]?.data).toEqual({ name, callId: "call-1-0", priorCallId: "call-0-0", reason: "identical_mutation" });
  });

  it("the model reads the receipt as the repeated call's tool message", async () => {
    const { provider } = await run({ options: ON, calls: [{ note: "milk" }, { note: "milk" }] });
    const toolMessages = provider.requests.at(-1)?.messages.filter((message) => message.role === "tool") ?? [];
    expect(toolMessages).toHaveLength(2);
    expect(JSON.parse(String(toolMessages[1]?.content))).toMatchObject({ reason: "identical_mutation", priorCallId: "call-0-0", guidance: RECEIPT_TEXT });
  });

  it("a failed call is retried, and the retry that succeeds is the one remembered", async () => {
    const { results, executions } = await run({
      options: ON,
      calls: [{ note: "milk" }, { note: "milk" }, { note: "milk" }],
      failOn: (execution) => execution === 1
    });
    expect(executions()).toBe(2);
    expect(results.map((result) => result.ok)).toEqual([false, true, true]);
    expect(flags(results)).toEqual([false, false, true]);
    expect(results[2]?.metadata).toMatchObject({ priorCallId: "call-1-0" });
  });

  it("changed arguments run, and a later exact repeat of either call is not run", async () => {
    const { results, executions } = await run({
      options: ON,
      calls: [{ note: "milk" }, { note: "eggs" }, { note: "milk" }, { note: "eggs" }]
    });
    expect(executions()).toBe(2);
    expect(flags(results)).toEqual([false, false, true, true]);
    expect(results.slice(2).map((result) => result.metadata?.priorCallId)).toEqual(["call-0-0", "call-1-0"]);
  });

  it("argument key order does not make a call different", async () => {
    const schema: JsonObject = { type: "object", properties: { note: { type: "string" }, count: { type: "number" } }, additionalProperties: false };
    const { executions, results } = await run({ options: ON, schema, calls: [{ note: "milk", count: 2 }, { count: 2, note: "milk" }] });
    expect(executions()).toBe(1);
    expect(flags(results)).toEqual([false, true]);
  });

  it("guard: without the option every repeat of a mutating call runs, with no receipt and no suppression event", async () => {
    const { results, suppressed, executions } = await run({ calls: [{ note: "milk" }, { note: "milk" }, { note: "milk" }] });
    expect(executions()).toBe(3);
    expect(flags(results)).toEqual([false, false, false]);
    expect(results.map((result) => result.content)).toEqual([{ added: 1 }, { added: 2 }, { added: 3 }]);
    expect(suppressed).toHaveLength(0);
  });

  it("guard: the option set to false gives the same tool results and messages as a run without it", async () => {
    const calls = [{ note: "milk" }, { note: "milk" }];
    const absent = await run({ calls });
    const off = await run({ calls, options: { dedupeIdenticalMutations: false } });
    expect(off.executions()).toBe(2);
    const shape = (entry: Awaited<ReturnType<typeof run>>) => JSON.stringify({
      // Per-call durations vary between runs; compare the rest.
      results: entry.results.map(({ metadata: { durationMs: _ms, ...metadata } = {}, ...result }) => ({ ...result, metadata, name: "<tool>" })),
      // Message metadata holds wall-clock times; compare the rest.
      messages: entry.provider.requests.at(-1)?.messages.map(({ metadata: _times, ...message }) => message)
    }).replaceAll(absent.name, "<tool>").replaceAll(off.name, "<tool>");
    expect(shape(off)).toBe(shape(absent));
    expect(off.suppressed).toHaveLength(0);
  });

  it("guard: a tool that does not declare mutating runs every repeat with the option set", async () => {
    const { results, executions } = await run({ options: ON, mutating: false, calls: [{ note: "milk" }, { note: "milk" }] });
    expect(executions()).toBe(2);
    expect(flags(results)).toEqual([false, false]);
  });

  it("guard: a mutating tool that declares idempotent: true runs every repeat with the option set", async () => {
    const { results, executions } = await run({ options: ON, annotations: { idempotent: true }, calls: [{ note: "milk" }, { note: "milk" }] });
    expect(executions()).toBe(2);
    expect(flags(results)).toEqual([false, false]);
  });

  it("guard: a write tool with an idempotency key keeps its own receipt with the option set", async () => {
    const schema: JsonObject = { type: "object", properties: { note: { type: "string" }, idempotencyKey: { type: "string" } }, additionalProperties: false };
    const { results, suppressed, executions } = await run({
      options: ON,
      schema,
      annotations: { repeatPolicy: "reuse-until-mutation" },
      calls: [{ note: "milk", idempotencyKey: "k1" }, { note: "milk", idempotencyKey: "k1" }]
    });
    expect(executions()).toBe(1);
    expect(results[1]?.content).toMatchObject({ reason: "idempotency_key", idempotencyKeyArgument: "idempotencyKey" });
    expect(suppressed[0]?.data).toMatchObject({ reason: "idempotency_key" });
  });
});

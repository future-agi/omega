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
  type ToolApprovalRequest,
  type ToolDefinition
} from "./index.js";

/**
 * repeatPolicy on a tool outside the read guard (owner row 17, "Turn everything ON"): a write tool whose input schema has
 * an idempotency key argument skips an exact repeat, key included, of a call that already succeeded in the run, and says
 * so. A call without the key, with another key, or after a failure runs. A read-only tool keeps the read guard.
 */

type Annotations = NonNullable<ToolDefinition["annotations"]>;
/** One model turn: the tool calls it makes, each a tool name and its arguments. */
type Turn = readonly (readonly [string, JsonObject])[];

const REUSE = "reuse-until-mutation" as const;
const WARNING_CODE = "OMEGA_TOOL_REPEAT_POLICY_INACTIVE";
const KEYED: JsonObject = {
  type: "object",
  properties: { note: { type: "string" }, idempotencyKey: { type: "string" } },
  additionalProperties: false
};
const UNKEYED: JsonObject = { type: "object", properties: { note: { type: "string" } }, additionalProperties: false };
const RECEIPT_TEXT =
  "Not run: an identical call with this idempotency key already succeeded in this run; call again with a new idempotencyKey to run it.";

let serial = 0;

class ScriptedProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(readonly id: string, private readonly script: readonly Turn[]) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const index = this.requests.length;
    this.requests.push(request);
    const calls = this.script[index];
    if (calls === undefined) return { content: "Done." };
    return {
      content: "Working.",
      toolCalls: calls.map(([name, args], n) => ({ id: `call-${index}-${n}`, name, arguments: { ...args } }))
    };
  }
}

interface Setup {
  readonly annotations: Annotations;
  readonly schema?: JsonObject;
  /** The arguments of the tool's calls, one call per turn; `"other"` calls a second write tool instead. */
  readonly calls: readonly (JsonObject | "other")[];
  /** Fails the tool's nth execution (1-based) when it returns true. */
  readonly failOn?: (execution: number) => boolean;
  /** Approve every call through `approveTool`, recording each request. */
  readonly approve?: boolean;
  /** Run the agent a second time on the same runtime and tools (a second model with the same calls). */
  readonly again?: boolean;
}

async function run(setup: Setup) {
  serial += 1;
  const name = `save_note_${serial}`;
  const other = `other_write_${serial}`;
  let executions = 0;
  const approvals: string[] = [];
  const script = setup.calls.map((entry): Turn => (entry === "other" ? [[other, {}]] : [[name, entry]]));
  const provider = new ScriptedProvider(`repeat-write-model-${serial}`, script);
  const againProvider = setup.again === true ? new ScriptedProvider(`repeat-write-model-${serial}-again`, script) : undefined;
  const providers = new ProviderRegistry().register(provider);
  if (againProvider !== undefined) providers.register(againProvider);
  const trace = new InMemoryTraceSink();
  const tools = new ToolRegistry()
    .register(defineTool({
      name,
      description: "Saves a note.",
      inputSchema: setup.schema ?? KEYED,
      annotations: setup.annotations,
      execute: () => {
        executions += 1;
        if (setup.failOn?.(executions) === true) throw new Error("save failed");
        return { saved: executions };
      }
    }))
    .register(defineTool({
      name: other,
      description: "Changes something else.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: () => ({ changed: true })
    }));
  const runtime = new OmegaRuntime({
    providers,
    tools,
    trace,
    maxTurns: 12,
    ...(setup.approve === true
      ? {
          approveTool: (request: ToolApprovalRequest) => {
            approvals.push(request.callId);
            return { approved: true };
          }
        }
      : {})
  });
  const runOnce = (model: string, sessionId: string) => runtime.run({
    id: `repeat-write-agent-${serial}`,
    name: "Repeat write agent",
    instructions: "Save the note and answer.",
    model,
    tools: [name, other],
    sandbox: { mode: "none" }
  }, { input: "Save the note.", sessionId });
  const output = await runOnce(provider.id, `repeat-write-session-${serial}`);
  if (againProvider !== undefined) await runOnce(againProvider.id, `repeat-write-session-${serial}-again`);
  const results = output.toolResults.filter((result) => result.name === name);
  return { output, results, trace, approvals, name, executions: () => executions };
}

/** The warnings registering one tool prints: message, code and detail. */
function registrationWarnings(annotations: Annotations, schema: JsonObject): { message: string; code?: string; detail?: string }[] {
  serial += 1;
  const name = `warned_${serial}`;
  const warnings: { message: string; code?: string; detail?: string }[] = [];
  vi.spyOn(process, "emitWarning").mockImplementation(((warning: string | Error, options?: { code?: string; detail?: string }) => {
    warnings.push({
      message: String(warning).replaceAll(name, "<tool>"),
      ...(options?.code !== undefined ? { code: options.code } : {}),
      ...(options?.detail !== undefined ? { detail: options.detail } : {})
    });
  }) as typeof process.emitWarning);
  try {
    new ToolRegistry().register(defineTool({ name, description: "A tool.", inputSchema: schema, annotations, execute: () => ({ ok: true }) }));
  } finally {
    vi.restoreAllMocks();
  }
  return warnings;
}

const WRITE: Annotations = { repeatPolicy: REUSE };

beforeEach(() => {
  // Registering a write tool without a key warns; keep the run tests quiet.
  vi.spyOn(process, "emitWarning").mockImplementation((() => undefined) as typeof process.emitWarning);
});
afterEach(() => vi.restoreAllMocks());

describe("repeatPolicy on a write tool with an idempotency key", () => {
  it("an exact repeat with the same idempotencyKey is not run and returns an explicit receipt", async () => {
    const { results, executions } = await run({
      annotations: WRITE,
      calls: [{ note: "hi", idempotencyKey: "k1" }, { note: "hi", idempotencyKey: "k1" }]
    });
    expect(executions()).toBe(1);
    expect(results[0]).toMatchObject({ ok: true, content: { saved: 1 } });
    expect(results[1]).toMatchObject({
      ok: true,
      metadata: { repeatSuppressed: true, repeatPolicy: REUSE, priorCallId: "call-0-0" },
      content: {
        protocol: "omega-runtime-tool-repeat-guard/v0",
        repeated: true,
        priorCallId: "call-0-0",
        reason: "idempotency_key",
        idempotencyKeyArgument: "idempotencyKey",
        guidance: RECEIPT_TEXT
      }
    });
    // The receipt does not replay the earlier result.
    expect(results[1]?.content).not.toHaveProperty("saved");
  });

  it("a different idempotencyKey runs the write again", async () => {
    const { results, executions } = await run({
      annotations: WRITE,
      calls: [{ note: "hi", idempotencyKey: "k1" }, { note: "hi", idempotencyKey: "k1" }, { note: "hi", idempotencyKey: "k2" }]
    });
    expect(executions()).toBe(2);
    expect(results.map((result) => result.metadata?.repeatSuppressed === true)).toEqual([false, true, false]);
  });

  it("a call without an idempotencyKey, or with an empty one, runs every time", async () => {
    const { results, executions } = await run({
      annotations: WRITE,
      calls: [{ note: "hi" }, { note: "hi" }, { note: "hi", idempotencyKey: "" }, { note: "hi", idempotencyKey: "" }, { note: "hi", idempotencyKey: "k1" }, { note: "hi", idempotencyKey: "k1" }]
    });
    expect(executions()).toBe(5);
    expect(results.map((result) => result.metadata?.repeatSuppressed === true)).toEqual([false, false, false, false, false, true]);
  });

  it("a failed call does not suppress its retry with the same key", async () => {
    const { results, executions } = await run({
      annotations: WRITE,
      calls: [{ note: "hi", idempotencyKey: "k1" }, { note: "hi", idempotencyKey: "k1" }, { note: "hi", idempotencyKey: "k1" }],
      failOn: (execution) => execution === 1
    });
    expect(executions()).toBe(2);
    expect(results.map((result) => result.ok)).toEqual([false, true, true]);
    expect(results[2]).toMatchObject({ metadata: { repeatSuppressed: true, priorCallId: "call-1-0" } });
  });

  it("another write between two calls with the same key does not reset the memory", async () => {
    const { executions } = await run({
      annotations: WRITE,
      calls: [{ note: "hi", idempotencyKey: "k1" }, "other", { note: "hi", idempotencyKey: "k1" }]
    });
    expect(executions()).toBe(1);
  });

  it("a readOnly tool that declares idempotent: false gets the write form of the guard", async () => {
    const { results, executions } = await run({
      annotations: { readOnly: true, idempotent: false, repeatPolicy: REUSE },
      calls: [{ note: "hi", idempotencyKey: "k1" }, { note: "hi", idempotencyKey: "k1" }]
    });
    expect(executions()).toBe(1);
    expect(results[1]?.content).toMatchObject({ reason: "idempotency_key" });
  });

  it("idempotencyKeyArgument names a custom key property, and the receipt names it", async () => {
    const schema: JsonObject = {
      type: "object",
      properties: { note: { type: "string" }, requestId: { type: "string" } },
      additionalProperties: false
    };
    const { results, executions } = await run({
      annotations: { repeatPolicy: REUSE, idempotencyKeyArgument: "requestId" },
      schema,
      calls: [{ note: "hi", requestId: "r1" }, { note: "hi", requestId: "r1" }]
    });
    expect(executions()).toBe(1);
    expect(results[1]?.content).toMatchObject({
      idempotencyKeyArgument: "requestId",
      guidance: "Not run: an identical call with this idempotency key already succeeded in this run; call again with a new requestId to run it."
    });
  });

  it("the suppression is traced as tool.repeat_suppressed with reason idempotency_key", async () => {
    const { trace, name } = await run({
      annotations: WRITE,
      calls: [{ note: "hi", idempotencyKey: "k1" }, { note: "hi", idempotencyKey: "k1" }]
    });
    const suppressed = trace.events.filter((event) => event.kind === "tool.repeat_suppressed");
    expect(suppressed).toHaveLength(1);
    expect(suppressed[0]?.data).toMatchObject({
      name,
      callId: "call-1-0",
      priorCallId: "call-0-0",
      reason: "idempotency_key",
      idempotencyKeyArgument: "idempotencyKey"
    });
  });

  it("no approval is requested for a suppressed repeat; the approved call that ran is the one remembered", async () => {
    const { results, approvals, executions } = await run({
      annotations: { repeatPolicy: REUSE, approval: { mode: "always" } },
      calls: [{ note: "hi", idempotencyKey: "k1" }, { note: "hi", idempotencyKey: "k1" }],
      approve: true
    });
    expect(executions()).toBe(1);
    expect(approvals).toEqual(["call-0-0"]);
    expect(results[1]).toMatchObject({ metadata: { repeatSuppressed: true, priorCallId: "call-0-0" } });
  });

  it("registering a write tool with an idempotency key prints no OMEGA_TOOL_REPEAT_POLICY_INACTIVE warning", () => {
    expect(registrationWarnings(WRITE, KEYED)).toEqual([]);
  });

  it("the warning for a write tool without an idempotency key says the key argument turns the guard on", () => {
    const [warning, ...rest] = registrationWarnings(WRITE, UNKEYED);
    expect(rest).toEqual([]);
    expect(warning?.code).toBe(WARNING_CODE);
    expect(warning?.detail).toBe(
      "Give the tool an \"idempotencyKey\" input property (or name another with idempotencyKeyArgument) to turn the guard on: " +
        "an exact repeat, key included, of a call that already succeeded in the run is then not run."
    );
    const [custom] = registrationWarnings({ repeatPolicy: REUSE, idempotencyKeyArgument: "requestId" }, UNKEYED);
    expect(custom?.detail).toContain("\"requestId\" input property");
  });
});

describe("controls: what stays as it was", () => {
  it("a write tool without an idempotency key property runs every repeat", async () => {
    const { results, executions } = await run({
      annotations: WRITE,
      schema: UNKEYED,
      calls: [{ note: "hi" }, { note: "hi" }]
    });
    expect(executions()).toBe(2);
    expect(results[1]?.metadata).not.toHaveProperty("repeatSuppressed");
  });

  it("the warning message for a write tool without a key is unchanged", () => {
    const [warning] = registrationWarnings(WRITE, UNKEYED);
    expect(warning?.message).toBe(
      "Tool <tool> sets repeatPolicy \"reuse-until-mutation\" but is not readOnly: true or declares idempotent: false, " +
        "so the repeat guard is off and repeated calls run again; its calls still run one at a time."
    );
  });

  it("a readOnly tool keeps the read guard: an exact repeat is answered, a write in between resets it", async () => {
    const reader: Annotations = { readOnly: true, repeatPolicy: REUSE };
    const calls: (JsonObject | "other")[] = [{ note: "hi", idempotencyKey: "k1" }, { note: "hi", idempotencyKey: "k1" }, "other", { note: "hi", idempotencyKey: "k1" }];
    const { results, executions, trace } = await run({ annotations: reader, calls });
    expect(executions()).toBe(2);
    expect(results[1]).toMatchObject({
      metadata: { repeatSuppressed: true, repeatPolicy: REUSE, priorCallId: "call-0-0" },
      content: { protocol: "omega-runtime-tool-repeat-guard/v0", repeated: true, unchangedSincePriorCall: true }
    });
    expect(results[1]?.content).not.toHaveProperty("reason");
    const [event] = trace.events.filter((entry) => entry.kind === "tool.repeat_suppressed");
    expect(event?.data).not.toHaveProperty("reason");
    expect(event?.data).toMatchObject({ mutationEpoch: 0 });
  });

  it("a new run on the same runtime and tool starts with no remembered writes", async () => {
    const { executions } = await run({ annotations: WRITE, calls: [{ note: "hi", idempotencyKey: "k1" }], again: true });
    // One execution per run: the first run's call with key k1 does not suppress the same call in the next run.
    expect(executions()).toBe(2);
  });
});

/**
 * A run with no `run.started` (a workflow, a simulation, an optimization, a durable run, a society, a stand-alone
 * subagent) gets exactly one top span, whole or sent in pieces, and every other span's parent is in the trace or is the
 * caller's span. What an agent run, an eval suite and a traced() span export is pinned byte for byte.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { encodeFutureAgiTrace } from "./futureagi-spans.js";
import { futureAgiOpenSpanStarts } from "./futureagi-open-spans.js";
import { FutureAgiTraceSink } from "./futureagi-tracing.js";
import { OtelEgressSink, resolveOtelEgressFromEnv } from "./otel-egress.js";
import { toOtelSpans, type OtlpSpan } from "./otel-export.js";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { SimulationRunner } from "./simulation.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { functionModel } from "./testing/scripted-model.js";
import { DurableRunController, InMemoryDurableRunStore } from "./runs.js";
import { toOpenTelemetryGenAIExport, toOpenTelemetryGenAISpans } from "./tracing.js";
import type { AgentSpec, JsonObject, TraceEvent, TraceSink } from "./types.js";
import {
  AgentWorkflowRunner,
  type AgentWorkflow,
  type AgentWorkflowNode,
  type AgentWorkflowRunInput,
} from "./workflow.js";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const CALLER = { traceId: TRACE, spanId: "00f067aa0ba902b7", sampled: true };
const MASKABLE = `token ${["gh", "p_"].join("")}${"a1B2".repeat(9)}`;

/** Events one second apart, in one trace. */
function events(
  ...rows: ReadonlyArray<readonly [kind: string, data?: JsonObject, runId?: string]>
): TraceEvent[] {
  return rows.map(([kind, data = {}, runId = "w"], index) => ({
    id: `evt_${String(index)}`,
    traceId: TRACE,
    runId,
    kind: kind as TraceEvent["kind"],
    data,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
  }));
}
const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const nanos = (second: number) =>
  (BigInt(Date.UTC(2026, 0, 1, 0, 0, second)) * 1_000_000n).toString();
const attribute = (span: OtlpSpan | undefined, key: string) => {
  const value = span?.attributes.find((entry) => entry.key === key)?.value;
  return value === undefined ? undefined : Object.values(value)[0];
};

/** Both sinks with a stub collector; `posts` reads the spans of each POST. `capture` lets content out. */
function collector(capture = false) {
  const bodies: Record<"otlp" | "futureAgi", string[]> = { otlp: [], futureAgi: [] };
  const answer =
    (kind: "otlp" | "futureAgi") => async (_url: unknown, init?: { body?: unknown }) => {
      bodies[kind].push(String(init?.body));
      return new Response("{}", { status: 200 });
    };
  const sinks = {
    otlp: new OtelEgressSink({
      endpoint: "http://127.0.0.1:4318",
      flushOnExit: false,
      flushIntervalMs: 60_000,
      serviceVersion: "t",
      ...(capture ? { captureMessageContent: true } : {}),
      fetch: answer("otlp"),
    }),
    futureAgi: new FutureAgiTraceSink({
      apiKey: "fake",
      secretKey: "fake",
      url: "http://127.0.0.1:4318/fi",
      flushOnExit: false,
      flushIntervalMs: 60_000,
      serviceVersion: "t",
      ...(capture ? { captureContent: true } : {}),
      fetch: answer("futureAgi"),
    }),
  };
  const posts = (kind: "otlp" | "futureAgi") =>
    bodies[kind].map((body) =>
      (
        JSON.parse(body) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> }
      ).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)),
    );
  const sink: TraceSink = {
    record: (event) => {
      sinks.otlp.record(event);
      sinks.futureAgi.record(event);
    },
  };
  return {
    sink,
    bodies,
    posts,
    flush: async () => {
      await sinks.otlp.flush();
      await sinks.futureAgi.flush();
    },
    close: () => {
      sinks.otlp.close();
      sinks.futureAgi.close();
    },
    /** The spans a backend holds at the end: the last one sent for each id. */
    stored: (kind: "otlp" | "futureAgi") => [
      ...new Map(
        posts(kind)
          .flat()
          .map((span) => [`${span.traceId}/${span.spanId}`, span]),
      ).values(),
    ],
  };
}

/** One top span per trace, and every other span's parent in its trace. */
function expectWholeTraces(spans: readonly OtlpSpan[], caller?: string): OtlpSpan[] {
  const ids = new Set(spans.map((span) => `${span.traceId}/${span.spanId}`));
  const tops = spans.filter((span) => span.parentSpanId === caller);
  expect(tops.map((span) => span.traceId).sort()).toEqual(
    [...new Set(spans.map((span) => span.traceId))].sort(),
  );
  expect(
    spans
      .filter(
        (span) => span.parentSpanId !== caller && !ids.has(`${span.traceId}/${span.parentSpanId!}`),
      )
      .map((span) => span.name),
  ).toEqual([]);
  return tops;
}

const sha = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

describe("what other runs export stays as it was", () => {
  const usage = { inputTokens: 5, outputTokens: 7, totalTokens: 12 };
  const agent = (data: JsonObject, end: readonly [string, JsonObject?]) =>
    events(
      ["run.started", { agentId: "writer", agentName: "Writer", sessionId: "s1", ...data }],
      ["memory.recalled", { resultCount: 1 }],
      ["model.requested", { turn: 0, model: "echo", providerId: "echo" }],
      ["model.responded", { turn: 0, usage, costUsd: 0.25 }],
      ["tool.started", { name: "look", callId: "c1" }],
      [
        "span.custom",
        {
          name: "mine",
          status: "OK",
          attributes: { a: 1 },
          startTime: at(4),
          endTime: at(5),
          durationMs: 1000,
        },
      ],
      ["run.resumed", { checkpointKind: "pending_tool_turn", turn: 1 }],
      ["subagent.started", { subagentRunId: "sub", profileId: "p" }],
      ["subagent.finished", { id: "sub" }],
      end,
    );
  const suite = events(
    ["eval.suite.started", { suiteId: "suite", agentId: "writer" }],
    ["eval.case.finished", { caseId: "c1", passed: true, score: 1 }],
    ["eval.suite.finished", { suiteId: "suite" }],
  );
  // Pinned from the exporters as they were before a workflow got a top span: [the pure mappings, what both sinks post].
  const runs: ReadonlyArray<readonly [string, TraceEvent[], readonly [string, string]]> = [
    ["agent run", agent({}, ["run.finished"]), ["0ab396e0dca2be5c", "8507e83ee53b0108"]],
    [
      "agent run under a caller's span",
      agent({ traceParent: CALLER }, ["run.failed", { error: `down, ${MASKABLE}` }]),
      ["3e8bee68b0309394", "31d1d0e2e06d2c6b"],
    ],
    [
      "agent run still open",
      agent({}, ["tool.finished", { name: "look", callId: "c1", ok: true }]),
      ["799f17b01ade9364", "67bd7be9de5ff69c"],
    ],
    [
      "agent run cancelled",
      agent({}, ["run.cancelled", { reason: "stop" }]),
      ["5659af9934c15977", "86787a6795cb7f38"],
    ],
    ["eval suite", suite, ["dba4032947b0876d", "40158b961d2c39ff"]],
  ];

  it.each(runs)("%s", async (_name, run, pinned) => {
    const mapped = [
      toOpenTelemetryGenAISpans(run),
      toOtelSpans(run),
      encodeFutureAgiTrace(run, { serviceVersion: "t", captureContent: true }),
    ];
    const { sink, posts, flush, close } = collector();
    // Sent in two pieces, and whole.
    for (const entry of run.slice(0, 5)) await sink.record(entry);
    await flush();
    for (const entry of run.slice(5)) await sink.record(entry);
    await flush();
    for (const entry of run) await sink.record({ ...entry, traceId: "whole" });
    await flush();
    close();
    expect([sha(mapped), sha([posts("otlp"), posts("futureAgi")])]).toEqual(pinned);
  });
});

/** A runner over an echo agent and three tools, with every event sent to `trace`. */
function runner(trace: TraceSink): AgentWorkflowRunner {
  const tool = (name: string, execute: () => Promise<JsonObject>) =>
    defineTool({ name, description: name, inputSchema: { type: "object" }, execute });
  let calls = 0;
  const tools = new ToolRegistry()
    .register(tool("look", async () => ({ ok: true })))
    .register(
      tool("boom", async () => {
        throw new Error(`broke with ${MASKABLE}`);
      }),
    )
    .register(
      tool("flaky", async () => {
        if (calls++ === 0) throw new Error("try again");
        return { ok: true };
      }),
    )
    .register(
      tool("slow", async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return { ok: true };
      }),
    );
  const model = functionModel({ id: "fixture", respond: () => "done" });
  const writer: AgentSpec = {
    id: "writer",
    name: "Writer",
    instructions: "Answer.",
    model: model.id,
    sandbox: { mode: "none" },
  } as AgentSpec;
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model),
    tools,
    trace,
  });
  return new AgentWorkflowRunner({ runtime, agents: [writer] });
}
function workflow(id: string, ...steps: AgentWorkflowNode[]): AgentWorkflow {
  const ids = ["input", ...steps.map((step) => step.id), "final"];
  return {
    id,
    name: id,
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      ...steps,
      { id: "final", kind: "output" },
    ] as AgentWorkflowNode[],
    edges: ids
      .slice(1)
      .map((target, index) => ({ id: `e${String(index)}`, source: ids[index]!, target })),
  } as AgentWorkflow;
}
const step = (id: string, tool: string, config: JsonObject = {}) =>
  ({
    id,
    kind: "tool",
    config: { tool, arguments: {}, ...config },
  }) as unknown as AgentWorkflowNode;
const agentStep = (id: string) =>
  ({ id, kind: "agent", config: { agentId: "writer" } }) as unknown as AgentWorkflowNode;

/** Runs a workflow into both sinks and returns what each backend holds after a flush. */
async function exported(definition: AgentWorkflow, input: Partial<AgentWorkflowRunInput> = {}) {
  const { sink, stored, flush, close } = collector();
  const run = await runner(sink).run(definition, { input: "x", ...input });
  await flush();
  close();
  return { run, spans: [stored("otlp"), stored("futureAgi")] };
}

describe("the top span of a workflow run", () => {
  it("runs from the workflow's start to its end and is the parent of its steps' spans", () => {
    const run = events(
      ["workflow.started", { workflowId: "report" }],
      ["tool.started", { name: "look", callId: "c" }],
      ["tool.finished", { name: "look", callId: "c", ok: true }],
      ["workflow.checkpointed"],
      ["workflow.finished"],
      ["workflow.checkpointed"],
    );
    const [top, ...rest] = toOpenTelemetryGenAISpans(run);
    expect(top).toMatchObject({
      name: "invoke_workflow report",
      startTime: at(0),
      endTime: at(4),
      status: { code: "OK" },
      attributes: { "gen_ai.operation.name": "invoke_workflow", "omega.run.id": "w" },
    });
    expect(top).not.toHaveProperty("parentSpanId");
    expect(top!.attributes).not.toHaveProperty("omega.trace.partial");
    expect(rest.map((span) => [span.name, span.parentSpanId])).toEqual([
      ["execute_tool look", top!.spanId],
      ["workflow.checkpointed", top!.spanId],
      ["workflow.checkpointed", top!.spanId],
    ]);
    expect(top!.events!.map((event) => event.name).slice(0, 2)).toEqual([
      "omega.workflow.started",
      "omega.tool.started",
    ]);
  });

  it.each([
    ["failed", ["workflow.failed", { error: `broke with ${MASKABLE}` }], "ERROR", undefined],
    [
      "cancelled",
      ["workflow.failed", { error: "stopped", stopReason: "cancelled" }],
      "UNSET",
      undefined,
    ],
    ["paused", ["workflow.waiting", {}], "UNSET", true],
    ["still going", ["workflow.checkpointed", {}], "UNSET", true],
  ] as const)("a %s run", (_name, last, code, partial) => {
    const [top] = toOpenTelemetryGenAISpans(
      events(["workflow.started", { workflowId: "report" }], last),
    );
    expect([top!.status.code, top!.attributes["omega.trace.partial"], top!.endTime]).toEqual([
      code,
      partial,
      at(1),
    ]);
    expect(top!.status.message).toBe(code === "ERROR" ? "run failed" : undefined);
  });

  it("carries no cost or tokens, which its agents' spans already have", () => {
    const usage = { inputTokens: 5, outputTokens: 7, totalTokens: 12 };
    const run = events(
      ["workflow.started", { workflowId: "report", traceParent: CALLER }],
      ["run.started", { agentId: "writer", traceParent: CALLER }, "a"],
      ["model.requested", { turn: 0, model: "echo" }, "a"],
      ["model.responded", { turn: 0, usage, costUsd: 0.25 }, "a"],
      ["run.finished", {}, "a"],
      ["workflow.finished"],
    );
    const spans = toOpenTelemetryGenAISpans(run);
    const carrying = (key: string) =>
      spans.filter((span) => Object.hasOwn(span.attributes, key)).map((span) => span.name);
    expect(carrying("omega.usage.cost_usd")).toEqual(["invoke_agent writer"]);
    expect(carrying("gen_ai.usage.input_tokens")).toEqual(["chat echo"]);
  });

  it("is a CHAIN for Future AGI, beside the agent run's AGENT", () => {
    const body = JSON.parse(
      encodeFutureAgiTrace(
        events(["workflow.started", { workflowId: "report" }], ["workflow.finished"]),
      )[0]!.body,
    ) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> };
    expect(attribute(body.resourceSpans[0]!.scopeSpans[0]!.spans[0], "fi.span.kind")).toBe("CHAIN");
  });

  it.each([
    ["finishes", [step("a", "look")], {}, "succeeded", 1],
    ["retries a step", [step("a", "flaky", { retry: { maxAttempts: 3 } })], {}, "succeeded", 1],
    ["fails", [step("a", "boom")], {}, "failed", 2],
    [
      "waits for an approval",
      [{ id: "ask", kind: "approval", config: {} } as unknown as AgentWorkflowNode],
      {},
      "waiting",
      0,
    ],
  ] as const)("is sent once for a run that %s", async (_name, steps, input, status, code) => {
    const { run, spans } = await exported(workflow("report", ...steps), input);
    expect(run.status).toBe(status);
    for (const stored of spans) {
      const [top] = expectWholeTraces(stored);
      expect([top!.name, top!.status.code]).toEqual(["invoke_workflow report", code]);
      expect(JSON.stringify(stored)).not.toContain(MASKABLE);
    }
  });

  it("is UNSET for a run its caller aborted, and the tool call it cut short is an error", async () => {
    const abort = new AbortController();
    setTimeout(() => {
      abort.abort();
    }, 50);
    const { run, spans } = await exported(
      workflow("report", step("a", "slow"), step("b", "look")),
      { signal: abort.signal },
    );
    expect(run.status).toBe("failed");
    for (const stored of spans) {
      const [top] = expectWholeTraces(stored);
      expect([top!.status.code, attribute(top, "omega.trace.partial")]).toEqual([0, undefined]);
      expect(stored.find((span) => span.name === "execute_tool slow")?.status.code).toBe(2);
    }
  });

  it("gives a resumed run, which has an id and a trace of its own, its own top span", async () => {
    const { sink, stored, flush, close } = collector();
    const flow = workflow(
      "report",
      { id: "ask", kind: "approval", config: {} } as unknown as AgentWorkflowNode,
      step("b", "look"),
    );
    const paused = await runner(sink).run(flow, { input: "x" });
    const resumed = await runner(sink).resume(
      flow,
      { input: "x", metadata: { workflowApprovals: { ask: { approved: true } } } },
      { checkpoint: paused.checkpoints.at(-1)!, runId: paused.id },
    );
    await flush();
    close();
    expect([paused.status, resumed.status]).toEqual(["waiting", "succeeded"]);
    for (const kind of ["otlp", "futureAgi"] as const) {
      expect(
        expectWholeTraces(stored(kind))
          .map((top) => top.status.code)
          .sort(),
      ).toEqual([0, 1]);
    }
  });
});

describe("the error text of a failed run", () => {
  const QUOTED = "heron violet lantern";
  const SECRET = MASKABLE.split(" ")[1]!;

  /** Runs `kind` with failures that quote a tool's output or the prompt, and returns what left the process. */
  async function failing(
    kind: "tool" | "long" | "provider" | "durable" | "simulation",
    capture: boolean,
  ) {
    const { sink, bodies, stored, flush, close } = collector(capture);
    const recorded: TraceEvent[] = [];
    const trace: TraceSink = {
      record: (event) => {
        recorded.push(event);
        sink.record(event);
      },
    };
    const refuse = (name: string, text: string) =>
      defineTool({
        name,
        description: name,
        inputSchema: { type: "object" },
        execute: async () => {
          throw new Error(text);
        },
      });
    const model = functionModel({
      id: "fixture",
      respond: (request) => {
        throw new Error(
          `400 invalid request: ${JSON.stringify(request.messages.at(-1)?.content)} ${MASKABLE}`,
        );
      },
    });
    const writer = {
      id: "writer",
      name: "Writer",
      instructions: "Answer.",
      model: model.id,
      sandbox: { mode: "none" },
    } as AgentSpec;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model),
      tools: new ToolRegistry()
        .register(refuse("tool", `refused for ${QUOTED}, ${MASKABLE}`))
        .register(refuse("long", `${QUOTED} `.repeat(15_000))),
      trace,
    });
    if (kind === "durable") {
      const runs = new DurableRunController({
        runtime,
        store: new InMemoryDurableRunStore(),
        trace,
      });
      await runs.start(writer, { input: QUOTED }).catch(() => undefined);
    } else if (kind === "simulation") {
      const turns = [{ id: "t", input: QUOTED }];
      await expect(
        new SimulationRunner({ runtime, agent: writer }).runScenario({ id: "refund", turns }),
      ).rejects.toThrow(QUOTED);
    } else {
      const only = kind === "provider" ? agentStep("a") : step("a", kind);
      const run = await new AgentWorkflowRunner({ runtime, agents: [writer] }).run(
        workflow("report", only),
        { input: QUOTED },
      );
      expect(run.status).toBe("failed");
    }
    await flush();
    close();
    const name =
      kind === "durable"
        ? "durable_run writer"
        : kind === "simulation"
          ? "simulation refund"
          : "invoke_workflow report";
    const tops = (["otlp", "futureAgi"] as const).map(
      (to) => stored(to).find((span) => span.name === name)!.status,
    );
    return { recorded, bodies: [...bodies.otlp, ...bodies.futureAgi], tops };
  }

  it.each(["tool", "long", "provider", "durable", "simulation"] as const)(
    "stays in the process unless content is captured (%s)",
    async (kind) => {
      const { recorded, bodies, tops } = await failing(kind, false);
      expect(JSON.stringify(recorded)).toContain(QUOTED);
      const sent = [
        ...bodies,
        JSON.stringify(toOpenTelemetryGenAIExport(recorded)),
        JSON.stringify(toOtelSpans(recorded).map((span) => span.status)),
      ];
      expect(sent.filter((body) => body.includes(QUOTED) || body.length > 20_000)).toEqual([]);
      expect(tops).toEqual([
        { code: 2, message: "run failed" },
        { code: 2, message: "run failed" },
      ]);
    },
  );

  it.each([
    ["tool", `refused for ${QUOTED}`],
    ["long", QUOTED],
    ["provider", `400 invalid request: "${QUOTED}"`],
    ["durable", `400 invalid request: "${QUOTED}"`],
    ["simulation", `400 invalid request: "${QUOTED}"`],
  ] as const)("is sent redacted and cut when content is captured (%s)", async (kind, text) => {
    const { bodies, tops } = await failing(kind, true);
    for (const { code, message } of tops) {
      expect([code, message!.slice(0, text.length)]).toEqual([2, text]);
      expect(Buffer.byteLength(message!)).toBeLessThanOrEqual(16 * 1024);
      expect(message!.includes("[truncated")).toBe(kind === "long");
    }
    expect(bodies.filter((body) => body.includes(SECRET))).toEqual([]);
  });
});

describe("runs inside a workflow", () => {
  const child = workflow("child", agentStep("write"));
  const outer = workflow(
    "outer",
    { id: "sub", kind: "workflow", config: { workflow: child } } as unknown as AgentWorkflowNode,
    {
      id: "each",
      kind: "map",
      config: { workflow: child, inputFrom: "input.items" },
    } as unknown as AgentWorkflowNode,
    agentStep("last"),
  );

  it("hang below it in a caller's trace, whose only top span is the workflow's", async () => {
    const { run, spans } = await exported(outer, {
      input: { items: ["one", "two"] },
      traceParent: CALLER,
    });
    expect(run.status).toBe("succeeded");
    for (const stored of spans) {
      const top = expectWholeTraces(stored, CALLER.spanId)[0]!;
      expect(top.name).toBe("invoke_workflow outer");
      const children = stored.filter((span) => span.name === "invoke_workflow child");
      expect(children.map((span) => span.parentSpanId)).toEqual([
        top.spanId,
        top.spanId,
        top.spanId,
      ]);
      expect(
        stored
          .filter((span) => span.name === "invoke_agent writer")
          .map((span) => span.parentSpanId)
          .sort(),
      ).toEqual([...children.map((span) => span.spanId), top.spanId].sort());
    }
  });

  it("get a W3C id as their caller's span, and the span mapping still finds the workflow's span", async () => {
    const recorded: TraceEvent[] = [];
    await runner({
      record: (event) => {
        recorded.push(event);
      },
    }).run(outer, { input: { items: ["one"] }, traceParent: CALLER });
    const callers = recorded
      .filter((event) => event.kind === "run.started" || event.kind === "workflow.started")
      .map((event) => (event.data.traceParent as JsonObject).spanId);
    expect(callers.filter((id) => !/^[0-9a-f]{16}$/.test(String(id)))).toEqual([]);
    const spans = toOpenTelemetryGenAISpans(recorded),
      ids = new Set(spans.map((span) => span.spanId));
    expect(
      spans
        .filter((span) => !ids.has(span.parentSpanId ?? ""))
        .map((span) => [span.name, span.parentSpanId]),
    ).toEqual([["invoke_workflow outer", CALLER.spanId]]);
  });

  it("keep a trace of their own without a caller's trace, each with one top span", async () => {
    const { run, spans } = await exported(outer, { input: { items: ["one", "two"] } });
    expect(run.status).toBe("succeeded");
    for (const stored of spans) {
      expect(
        expectWholeTraces(stored)
          .map((top) => top.name)
          .sort(),
      ).toEqual([
        ...Array<string>(4).fill("invoke_agent writer"),
        ...Array<string>(3).fill("invoke_workflow child"),
        "invoke_workflow outer",
      ]);
    }
  });
});

describe("a workflow sent in pieces", () => {
  const steps = [
    ["workflow.started", { workflowId: "report", traceParent: CALLER }],
    ["tool.started", { name: "look", callId: "c" }],
    ["tool.finished", { name: "look", callId: "c", ok: true }],
    ["workflow.checkpointed"],
    ["workflow.checkpointed"],
    ["workflow.finished"],
  ] as const;

  it.each([1, 2, 3, 4, 5])(
    "has one top span with the real end when a flush came after event %i",
    async (cut) => {
      const run = events(...steps);
      const { sink, stored, posts, flush, close } = collector();
      for (const entry of run.slice(0, cut)) await sink.record(entry);
      await flush();
      for (const kind of ["otlp", "futureAgi"] as const) {
        const first = posts(kind)
          .flat()
          .find((span) => span.name === "invoke_workflow report");
        expect([first?.status.code, attribute(first, "omega.trace.partial")]).toEqual([0, true]);
      }
      for (const entry of run.slice(cut)) {
        await sink.record(entry);
        await flush();
      }
      close();
      for (const kind of ["otlp", "futureAgi"] as const) {
        const [top] = expectWholeTraces(stored(kind), CALLER.spanId);
        expect(top).toMatchObject({
          name: "invoke_workflow report",
          startTimeUnixNano: nanos(0),
          endTimeUnixNano: nanos(5),
          status: { code: 1 },
        });
        expect(attribute(top, "omega.trace.partial")).toBeUndefined();
        expect(stored(kind)).toHaveLength(4);
      }
      // Future AGI replaces a span by its id: the last one has the whole timeline.
      expect(
        expectWholeTraces(stored("futureAgi"), CALLER.spanId)[0]!.events!.map(
          (event) => event.name,
        ),
      ).toEqual(run.map((event) => `omega.${event.kind}`));
    },
  );

  it.each(["workflow.finished", "workflow.failed", "workflow.waiting"])(
    "goes out at %s, without a flush",
    async (last) => {
      const { sink, posts, close } = collector();
      const run = events(["workflow.started", { workflowId: "report" }], [last]);
      await sink.record(run[0]!);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect([posts("otlp"), posts("futureAgi")]).toEqual([[], []]);
      await sink.record(run[1]!);
      await expect.poll(() => [posts("otlp").length, posts("futureAgi").length]).toEqual([1, 1]);
      close();
    },
  );

  it("holds nothing back once the workflow paused", () => {
    const run = events(
      ["workflow.started", { workflowId: "report" }],
      ["tool.started", { name: "look", callId: "c" }],
      ["workflow.waiting"],
    );
    expect(futureAgiOpenSpanStarts(run.slice(0, 2))).toEqual(run.slice(0, 2));
    expect(futureAgiOpenSpanStarts(run)).toEqual([]);
  });

  it("lists its start first in Future AGI when every event has the same time", async () => {
    const run = events(...steps).map((entry) => ({ ...entry, timestamp: at(0) }));
    const { sink, stored, flush, close } = collector();
    for (const entry of run.slice(0, 3)) await sink.record(entry);
    await flush();
    for (const entry of run.slice(3)) await sink.record(entry);
    await flush();
    close();
    expect(
      expectWholeTraces(stored("futureAgi"), CALLER.spanId)[0]!.events!.map((event) => event.name),
    ).toEqual(run.map((event) => `omega.${event.kind}`));
  });

  it("ends its top span when an agent step in the same trace ended just before it", async () => {
    const { spans } = await exported(workflow("report", agentStep("write")), {
      traceParent: CALLER,
    });
    for (const stored of spans) {
      const [top] = expectWholeTraces(stored, CALLER.spanId);
      expect([top!.status.code, attribute(top, "omega.trace.partial")]).toEqual([1, undefined]);
    }
  });

  it("waits for the workflow's end instead of sending its trace while a long step is quiet", async () => {
    let now = 0;
    const bodies: string[] = [];
    const egress = new OtelEgressSink({
      endpoint: "http://127.0.0.1:4318",
      flushOnExit: false,
      flushIntervalMs: 5,
      now: () => now,
      maxTraceAgeMs: 1_000,
      fetch: async (_url, init) => {
        bodies.push(String(init?.body));
        return new Response("{}", { status: 200 });
      },
    });
    const idle = async () => {
      now += 100;
      await new Promise((resolve) => setTimeout(resolve, 25));
    };
    const run = events(
      ["workflow.started", { workflowId: "report" }],
      ["workflow.step.started"],
      ["workflow.finished"],
    );
    egress.record(run[0]!);
    egress.record(run[1]!);
    await idle();
    expect(bodies).toHaveLength(0);
    egress.record(run[2]!);
    await idle();
    egress.close();
    expect(bodies).toHaveLength(1);
  });

  it("keeps every part of a workflow's trace in one Future AGI project", async () => {
    const projects: string[] = [];
    const futureAgi = new FutureAgiTraceSink({
      apiKey: "fake",
      secretKey: "fake",
      url: "http://127.0.0.1:4318/fi",
      flushOnExit: false,
      flushIntervalMs: 60_000,
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          resourceSpans: Array<{
            resource: { attributes: Array<{ key: string; value: { stringValue: string } }> };
          }>;
        };
        projects.push(
          ...body.resourceSpans.map(
            (entry) =>
              entry.resource.attributes.find((item) => item.key === "project_name")!.value
                .stringValue,
          ),
        );
        return new Response("{}", { status: 200 });
      },
    });
    const inner = (id: string) =>
      [
        ["run.started", { agentId: id, traceParent: CALLER }, id],
        ["run.finished", {}, id],
      ] as const;
    for (const entry of events(
      ["workflow.started", { workflowId: "report", traceParent: CALLER }],
      ...inner("first"),
      ...inner("second"),
      ["workflow.finished"],
    )) {
      futureAgi.record(entry);
      if (entry.kind.endsWith(".finished")) await futureAgi.flush();
    }
    futureAgi.close();
    expect(projects).toEqual(["first", "first", "first"]);
  });
});

describe("the other runs that have no run.started", () => {
  const society = (
    boundary: string,
    phase: string,
    data: JsonObject = {},
  ): readonly [string, JsonObject, string] => [
    "agent.society.decision",
    { type: "society.phase", societyId: "crew", phase, boundary, ...data },
    TRACE,
  ];
  const kinds: ReadonlyArray<readonly [string, TraceEvent[], string, number]> = [
    [
      "a simulation",
      events(
        ["simulation.started", { scenarioId: "refund" }],
        ["simulation.turn.finished"],
        ["simulation.finished"],
      ),
      "simulation refund",
      1,
    ],
    [
      "an optimization",
      events(
        ["optimization.started"],
        ["optimization.candidate.finished"],
        ["optimization.finished"],
      ),
      "optimization",
      1,
    ],
    [
      "a prompt optimization",
      events(
        ["optimization.generate.started"],
        ["optimization.generate.round"],
        ["optimization.generate.finished"],
      ),
      "optimization",
      1,
    ],
    [
      "a durable run",
      events(
        ["run.queued", { agentId: "writer" }],
        ["run.dispatching", { agentId: "writer" }],
        ["run.finished"],
      ),
      "durable_run writer",
      1,
    ],
    [
      "a durable run that failed",
      events(
        ["run.dispatching", { agentId: "writer" }],
        ["run.checkpointed"],
        ["run.failed", { error: "down" }],
      ),
      "durable_run writer",
      2,
    ],
    [
      "a durable run paused and resumed",
      events(
        ["run.dispatching", { agentId: "writer" }],
        ["run.paused"],
        ["run.resumed", { agentId: "writer", previousStatus: "paused" }],
        ["run.finished"],
      ),
      "durable_run writer",
      1,
    ],
    [
      "a durable run cancelled in its queue",
      events(["run.queued", { agentId: "writer" }], ["run.cancelled"]),
      "durable_run writer",
      0,
    ],
    [
      "a society",
      events(
        society("started", "execution"),
        society("started", "member"),
        society("finished", "member", { outcome: "failure" }),
        society("finished", "execution", { outcome: "success" }),
      ),
      "society crew",
      1,
    ],
    [
      "a stand-alone subagent",
      events(
        ["agent.task.delegated"],
        ["subagent.started", { subagentRunId: "w", profileId: "p" }],
        ["subagent.timed_out", { id: "w" }],
      ),
      "subagent p",
      2,
    ],
    [
      "a refused stand-alone subagent",
      events(["subagent.refused", { sessionId: "w", profileId: "p" }]),
      "subagent p",
      2,
    ],
  ];

  it.each(kinds)("%s has one top span, whole or in pieces", async (_name, run, name, code) => {
    for (let cut = 0; cut < run.length; cut += 1) {
      const { sink, stored, posts, flush, close } = collector();
      for (const entry of run.slice(0, cut)) await sink.record(entry);
      await flush();
      for (const entry of run.slice(cut)) await sink.record(entry);
      await flush();
      close();
      const whole = toOtelSpans(run);
      for (const kind of ["otlp", "futureAgi"] as const) {
        const [top] = expectWholeTraces(stored(kind));
        expect([top!.name, top!.status.code, top!.startTimeUnixNano, top!.endTimeUnixNano]).toEqual(
          [name, code, whole[0]!.startTimeUnixNano, nanos(run.length - 1)],
        );
      }
      // Over OTLP only the top span goes out twice.
      const sent = posts("otlp")
        .flat()
        .map((span) => span.name)
        .filter((item) => item !== name);
      expect(sent.sort()).toEqual(
        whole
          .slice(1)
          .map((span) => span.name)
          .sort(),
      );
    }
  });

  it("a simulation that throws ends its top span with an error", () => {
    const run = events(["simulation.started"], ["simulation.finished", { error: "" }]);
    expect(toOpenTelemetryGenAISpans(run)[0]).toMatchObject({
      name: "simulation unknown",
      status: { code: "ERROR", message: "run failed" },
    });
    expect(futureAgiOpenSpanStarts(run)).toEqual([]);
  });

  it("a durable run in its queue sends no top span that could replace its worker's", () => {
    expect(
      toOtelSpans(events(["run.queued", { agentId: "writer" }])).map((span) => span.name),
    ).toEqual(["run.queued"]);
  });

  it("decide a parent-based sampler's trace at their start, not at the exit flush", () => {
    const sink = resolveOtelEgressFromEnv(
      {
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
        OTEL_TRACES_SAMPLER: "parentbased_always_off",
      },
      { flushOnExit: false },
    )!;
    sink.record(events(["simulation.started", { scenarioId: "refund" }])[0]!);
    expect(sink.stats().dropped.sampled_out).toBe(1);
    sink.close();
  });

  it("a subagent under a parent run neither starts nor ends that run", () => {
    const spans = toOpenTelemetryGenAISpans(
      events(
        ["workflow.started", { workflowId: "report" }],
        ["subagent.started", { subagentRunId: "sub" }],
        ["subagent.failed", { id: "sub" }],
        ["workflow.finished"],
      ),
    );
    expect(spans.map((span) => [span.name, span.status.code])).toEqual([
      ["invoke_workflow report", "OK"],
      ["subagent.started", "OK"],
      ["subagent.failed", "OK"],
    ]);
  });
});

/**
 * W1-OSS-DEPLOY-IDENTITY: every span a deployed process sends to Future AGI carries its deployment,
 * revision, environment and run source; tool spans carry the tool's read-only and destructive
 * annotations; every span of a run carries the run's session; and none of it appears outside a
 * deployment.
 *
 * Keyless: the POSTs go to an injected `fetch`, the model is a function model.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, inputStep, outputStep, runAgent, tool } from "./framework.js";
import { toFutureAgiTraceRequest } from "./futureagi-spans.js";
import {
  closeFutureAgiTracing,
  createFutureAgiTraceSinkFromEnv,
  FutureAgiTraceSink,
  resolveFutureAgiTraceSink,
  resolveFutureAgiTracingConfig
} from "./futureagi-tracing.js";
import { resolveDeploymentIdentity } from "./trace-context/deployment-identity.js";
import { functionModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink, toOpenTelemetryGenAISpans } from "./tracing.js";
import type { JsonObject, TraceEvent, TraceEventKind } from "./types.js";
import type { OtlpAnyValue, OtlpKeyValue } from "./otel-export.js";

const KEYS = { FI_API_KEY: "fi-api-key-123", FI_SECRET_KEY: "fi-secret-key-456" } as const;
const DEPLOY = {
  OMEGA_DEPLOY_ID: "dep-0123456789abcdef",
  OMEGA_DEPLOY_NAME: "support-agent",
  OMEGA_DEPLOY_REVISION: "1",
  OMEGA_DEPLOY_ENV: "production",
  OMEGA_RUN_SOURCE: "api"
} as const;
const IDENTITY = {
  "omega.deployment.id": "dep-0123456789abcdef",
  "omega.deployment.name": "support-agent",
  "omega.deployment.revision": 1,
  "omega.deployment.environment": "production",
  "omega.run.source": "api"
};

afterEach(async () => {
  await closeFutureAgiTracing();
});

let seq = 0;
function event(kind: TraceEventKind, data: JsonObject, runId = "run-1", traceId = "trace-1"): TraceEvent {
  seq += 1;
  return { id: `evt_${String(seq)}`, traceId, runId, kind, timestamp: new Date(Date.UTC(2026, 9, 16, 0, 0, 0, seq)).toISOString(), data };
}

/** A run on thread `thread-7` that calls a read-only tool and an unannotated one. */
function threadRun(runId = "run-1", traceId = "trace-1", sessionId = "thread-7"): TraceEvent[] {
  return [
    event("run.started", { agentId: "support", sessionId }, runId, traceId),
    event("model.requested", { model: "acme:desk-1", turn: 1 }, runId, traceId),
    event("model.responded", { turn: 1, hasToolCalls: true }, runId, traceId),
    event("tool.started", { name: "lookup_order", callId: "c1", annotations: { readOnly: true } }, runId, traceId),
    event("tool.finished", { name: "lookup_order", callId: "c1", ok: true }, runId, traceId),
    event("tool.started", { name: "refund", callId: "c2", annotations: { readOnly: false, destructive: true } }, runId, traceId),
    event("tool.finished", { name: "refund", callId: "c2", ok: true }, runId, traceId),
    event("tool.started", { name: "note", callId: "c3" }, runId, traceId),
    event("tool.finished", { name: "note", callId: "c3", ok: true }, runId, traceId),
    event("run.finished", {}, runId, traceId)
  ];
}

function plain(value: OtlpAnyValue): unknown {
  if ("stringValue" in value) return value.stringValue;
  if ("intValue" in value) return Number(value.intValue);
  if ("boolValue" in value) return value.boolValue;
  return value;
}
const attrs = (list: readonly OtlpKeyValue[]): Record<string, unknown> => Object.fromEntries(list.map((entry) => [entry.key, plain(entry.value)]));
const DEPLOYMENT_KEYS = /^omega\.(deployment\.|run\.source$)/;

describe("resolveDeploymentIdentity", () => {
  it("reads the five variables, trimmed", () => {
    expect(resolveDeploymentIdentity({ ...DEPLOY, OMEGA_DEPLOY_NAME: "  support-agent \n" })).toEqual({
      id: "dep-0123456789abcdef", name: "support-agent", revision: 1, environment: "production", runSource: "api"
    });
    expect(resolveDeploymentIdentity({ OMEGA_RUN_SOURCE: "check" })).toEqual({ runSource: "check" });
  });

  it("is undefined outside a deployment", () => {
    expect(resolveDeploymentIdentity({})).toBeUndefined();
    expect(resolveDeploymentIdentity({ OMEGA_DEPLOY_ID: "  ", OMEGA_DEPLOY_REVISION: "" })).toBeUndefined();
  });

  it("leaves out a revision that is not a whole number from 1, and a label with spaces, control characters or over 128 characters", () => {
    for (const revision of ["0", "-1", "1.5", "r1", "01", "1e3", "abc", "9999999999"]) {
      expect(resolveDeploymentIdentity({ OMEGA_DEPLOY_REVISION: revision, OMEGA_DEPLOY_NAME: "a" })).toEqual({ name: "a" });
    }
    expect(resolveDeploymentIdentity({ OMEGA_DEPLOY_ENV: "prod uction", OMEGA_DEPLOY_ID: `dep-${"x".repeat(125)}` })).toBeUndefined();
    expect(resolveDeploymentIdentity({ OMEGA_DEPLOY_ENV: "prod\u0007", OMEGA_DEPLOY_ID: `dep-${"x".repeat(124)}` })).toEqual({ id: `dep-${"x".repeat(124)}` });
  });

  it("is part of the tracing configuration, and only when set", () => {
    expect(resolveFutureAgiTracingConfig({ ...KEYS, ...DEPLOY })?.deployment).toEqual(resolveDeploymentIdentity(DEPLOY));
    expect(resolveFutureAgiTracingConfig({ ...KEYS })).not.toHaveProperty("deployment");
  });
});

describe("spans in a deployment", () => {
  it("carry the deployment, revision, environment and run source on every span, and service.version r<n>", () => {
    const request = toFutureAgiTraceRequest(threadRun(), { deployment: resolveDeploymentIdentity(DEPLOY)! });
    const entry = request.resourceSpans[0]!;
    const spans = entry.scopeSpans[0]!.spans;
    expect(spans.map((span) => span.name)).toEqual(["invoke_agent support", "chat acme:desk-1", "execute_tool lookup_order", "execute_tool refund", "execute_tool note"]);
    for (const span of spans) expect(attrs(span.attributes)).toMatchObject(IDENTITY);
    expect(attrs(entry.resource.attributes)).toMatchObject({ "service.version": "r1", session_name: "thread-7" });
    expect(entry.scopeSpans[0]!.scope.version).toBe("0.0.1");
  });

  it("carry none of it outside a deployment", () => {
    const request = toFutureAgiTraceRequest(threadRun());
    const keys = request.resourceSpans[0]!.scopeSpans[0]!.spans.flatMap((span) => span.attributes.map((entry) => entry.key));
    expect(keys.filter((key) => DEPLOYMENT_KEYS.test(key))).toEqual([]);
    expect(attrs(request.resourceSpans[0]!.resource.attributes)["service.version"]).toBe("0.0.1");
  });

  it("stamp a tool's readOnly and destructive annotations, and nothing on a tool without them", () => {
    const spans = toFutureAgiTraceRequest(threadRun()).resourceSpans[0]!.scopeSpans[0]!.spans;
    const tool = (name: string) => attrs(spans.find((span) => span.name === `execute_tool ${name}`)!.attributes);
    expect(tool("lookup_order")["omega.tool.read_only"]).toBe(true);
    expect(tool("lookup_order")).not.toHaveProperty("omega.tool.destructive");
    expect(tool("refund")).toMatchObject({ "omega.tool.read_only": false, "omega.tool.destructive": true });
    expect(tool("note")).not.toHaveProperty("omega.tool.read_only");
    expect(tool("note")).not.toHaveProperty("omega.tool.destructive");
    // The canonical mapping carries them too, for every exporter.
    const canonical = toOpenTelemetryGenAISpans(threadRun()).find((span) => span.name === "execute_tool lookup_order")!;
    expect(canonical.attributes["omega.tool.read_only"]).toBe(true);
  });

  it("give every span of a run its session, and a resource of several sessions no session_name", () => {
    const one = toFutureAgiTraceRequest(threadRun()).resourceSpans[0]!;
    for (const span of one.scopeSpans[0]!.spans) expect(attrs(span.attributes)["session.id"]).toBe("thread-7");
    const two = toFutureAgiTraceRequest([...threadRun("run-1", "trace-1", "thread-7"), ...threadRun("run-2", "trace-2", "thread-8")]).resourceSpans[0]!;
    expect(attrs(two.resource.attributes)).not.toHaveProperty("session_name");
    const sessions = two.scopeSpans[0]!.spans.map((span) => attrs(span.attributes)["session.id"]);
    expect(new Set(sessions)).toEqual(new Set(["thread-7", "thread-8"]));
  });

  it("in a thread's workflow run, give the agent run's spans the session and leave it off the workflow run's own spans", async () => {
    // The shape a Studio or `omega serve` thread run has: a workflow run (its own trace: checkpoints and the
    // hand-offs between steps) whose agent step runs with the thread as its session. The workflow run's
    // trace events name no session, so its spans carry the deployment and no `session.id` (the public
    // docs say so); the agent run's spans all carry the thread id.
    const model = functionModel({
      id: "acme:desk-1",
      respond: (request) =>
        request.messages.some((message) => message.role === "tool")
          ? "Order A-1042 has shipped."
          : { content: "", toolCalls: [{ id: "c1", name: "lookup_order", arguments: { orderId: "A-1042" } }] }
    });
    const lookup = tool({
      name: "lookup_order", description: "Look up an order.", inputSchema: { orderId: "string" }, annotations: { readOnly: true },
      execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
    });
    const desk = agent({ id: "desk", name: "Order desk", model: "acme:desk-1", instructions: "Answer.", tools: [lookup], memory: false });
    const workflow = defineWorkflow({ id: "desk", name: "Order desk", steps: [inputStep("input"), agentStep("answer", desk), outputStep("final")] });
    const sink = new InMemoryTraceSink();
    const app = createOmega({ providers: [model], trace: sink });
    const run = await app.runWorkflow(workflow, { question: "Where is A-1042?" }, { sessionId: "thread-7" });

    const spans = toFutureAgiTraceRequest(sink.events, { deployment: resolveDeploymentIdentity(DEPLOY)! })
      .resourceSpans.flatMap((entry) => entry.scopeSpans[0]!.spans.map((span) => attrs(span.attributes)));
    const workflowSpans = spans.filter((span) => span["omega.run.id"] === run.id);
    const agentSpans = spans.filter((span) => span["omega.run.id"] !== run.id);
    expect(workflowSpans.length).toBeGreaterThan(0);
    expect(agentSpans.length).toBeGreaterThan(0);
    for (const span of agentSpans) expect(span).toMatchObject({ ...IDENTITY, "session.id": "thread-7" });
    for (const span of workflowSpans) {
      expect(span).toMatchObject(IDENTITY);
      expect(span).not.toHaveProperty("session.id");
    }
  });

  it("set session_name from the runs that have a session, ignoring those without one", () => {
    const sessionless = threadRun("run-2", "trace-2").map((item) =>
      item.kind === "run.started" ? { ...item, data: { agentId: "support" } } : item
    );
    const request = toFutureAgiTraceRequest([...threadRun("run-1", "trace-1", "thread-7"), ...sessionless]).resourceSpans[0]!;
    expect(attrs(request.resource.attributes)).toMatchObject({ session_name: "thread-7" });
    const sessions = request.scopeSpans[0]!.spans.map((span) => [attrs(span.attributes)["omega.run.id"], attrs(span.attributes)["session.id"]]);
    expect(new Set(sessions.filter(([runId]) => runId === "run-2").map(([, session]) => session))).toEqual(new Set([undefined]));
  });

  it("an explicit serviceVersion wins over r<n>", () => {
    const request = toFutureAgiTraceRequest(threadRun(), { deployment: { revision: 4 }, serviceVersion: "2.0.0" });
    expect(attrs(request.resourceSpans[0]!.resource.attributes)["service.version"]).toBe("2.0.0");
  });
});

describe("the Future AGI sink in a deployment", () => {
  function recordingFetch(): { fetch: typeof globalThis.fetch; bodies: string[] } {
    const bodies: string[] = [];
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return new Response("{}", { status: 200 });
    });
    return { fetch: fetch as unknown as typeof globalThis.fetch, bodies };
  }
  const spansOf = (body: string) =>
    (JSON.parse(body) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string; attributes: OtlpKeyValue[] }> }> }> })
      .resourceSpans.flatMap((entry) => entry.scopeSpans.flatMap((scope) => scope.spans));

  it("stamps a real run's spans from OMEGA_DEPLOY_* and sends none of it without them", async () => {
    const model = functionModel({
      id: "acme:desk-1",
      respond: (request) => (request.messages.some((message) => message.role === "tool") ? "Order A-1042 has shipped." : {
        content: "", toolCalls: [{ id: "call_1", name: "lookup_order", arguments: { orderId: "A-1042" } }]
      })
    });
    const lookup = tool({
      name: "lookup_order", description: "Look up an order.", inputSchema: { orderId: "string" }, annotations: { readOnly: true },
      execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
    });
    const desk = agent({ id: "desk", name: "Desk", instructions: "Answer.", model: model.id, tools: [lookup], memory: false });
    for (const [env, stamped] of [[{ ...KEYS, ...DEPLOY }, true], [{ ...KEYS }, false]] as const) {
      const { fetch, bodies } = recordingFetch();
      const sink = createFutureAgiTraceSinkFromEnv(env, { fetch, flushOnExit: false })!;
      try {
        await runAgent(desk, "Where is order A-1042?", { providers: [model], trace: sink, run: { sessionId: "thread-7" } });
        await sink.flush();
      } finally {
        sink.close();
      }
      const spans = bodies.flatMap(spansOf);
      expect(spans.length).toBeGreaterThanOrEqual(4);
      for (const span of spans) {
        const values = attrs(span.attributes);
        if (stamped) expect(values).toMatchObject(IDENTITY);
        else expect(Object.keys(values).filter((key) => DEPLOYMENT_KEYS.test(key))).toEqual([]);
        expect(values["session.id"]).toBe("thread-7");
      }
      expect(attrs(spans.find((span) => span.name === "execute_tool lookup_order")!.attributes)["omega.tool.read_only"]).toBe(true);
    }
  });

  it("is one process-wide sink per identity: a change of revision is a new sink", () => {
    const r1 = resolveFutureAgiTraceSink({ ...KEYS, ...DEPLOY });
    expect(resolveFutureAgiTraceSink({ ...KEYS, ...DEPLOY })).toBe(r1);
    expect(resolveFutureAgiTraceSink({ ...KEYS, ...DEPLOY, OMEGA_DEPLOY_REVISION: "2" })).not.toBe(r1);
    expect(resolveFutureAgiTraceSink({ ...KEYS })).not.toBe(r1);
  });

  it("names the session on child spans sent while the run is still open", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { fetch, bodies } = recordingFetch();
    const sink = new FutureAgiTraceSink({ apiKey: "a", secretKey: "b", fetch, flushOnExit: false, flushIntervalMs: 20, deployment: { revision: 3 } });
    try {
      const events = threadRun();
      for (const item of events.slice(0, 4)) sink.record(item);
      await vi.advanceTimersByTimeAsync(21);
      vi.advanceTimersByTime(20);
      const early = bodies.flatMap(spansOf);
      expect(early.map((span) => span.name)).toEqual(["chat acme:desk-1"]);
      expect(attrs(early[0]!.attributes)).toMatchObject({ "session.id": "thread-7", "omega.deployment.revision": 3 });
      for (const item of events.slice(4)) sink.record(item);
      await sink.flush();
      for (const span of bodies.flatMap(spansOf)) expect(attrs(span.attributes)["session.id"]).toBe("thread-7");
    } finally {
      await sink.flush();
      sink.close();
      vi.useRealTimers();
    }
  });
});

import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  InMemoryTraceSink, agent, agentStep, createA2AAgentCardJwsSigningInput, createOmega, defineTeam, defineWorkflow, remoteA2aAgent,
  patternCheck, type A2AClientRequestOptions, type AgentSpec, type JsonObject, type JsonValue, type ModelProvider, type ModelRequest
} from "./index.js";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { toOpenTelemetryGenAISpans } from "./tracing.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";

interface StubCall { readonly method: string; readonly params: JsonObject; readonly options: A2AClientRequestOptions }

/** A stubbed A2A v1 client: no network. Each SendMessage completes a task that answers with `reply`. */
function stubClient(reply: (text: string, index: number) => string) {
  const calls: StubCall[] = [];
  return {
    calls,
    async requestV1(method: "SendMessage" | "GetTask", params: JsonObject, options: A2AClientRequestOptions = {}): Promise<JsonValue> {
      calls.push({ method, params, options });
      const message = params.message as JsonObject;
      const text = ((message.parts as JsonObject[])[0]!.text as string);
      const index = calls.length;
      return {
        task: {
          id: `task-${index}`,
          contextId: (message.contextId as string | undefined) ?? `ctx-${index}`,
          status: { state: "TASK_STATE_COMPLETED" },
          artifacts: [{ artifactId: `art-${index}`, parts: [{ text: reply(text, index) }] }]
        }
      };
    }
  };
}

const local: ModelProvider = {
  id: "local-model",
  supports: ["text"],
  async generate(request: ModelRequest) {
    if (request.agent.id === "triage") return { content: "Passing on.", handoff: { toAgentId: "remote", reason: "remote expertise" } };
    const last = request.messages.at(-1);
    return { content: `local saw: ${typeof last?.content === "string" ? last.content : ""}` };
  }
};

describe("remote A2A agent as an ordinary specialist", () => {
  it("is a handoff target: the final agentId is the remote's and its text and task id are recorded with lineage", async () => {
    const client = stubClient(() => "remote answer");
    const trace = new InMemoryTraceSink();
    const app = createOmega({
      providers: [local],
      trace,
      agents: [
        agent({ id: "triage", name: "Triage", instructions: "Route.", model: local.id, handoffs: ["remote"], handoffPolicies: [{ toAgentId: "remote" }] }),
        remoteA2aAgent({ id: "remote", name: "Remote", client, requestOptions: () => ({ headers: { Authorization: "Bearer host-held" } }) })
      ]
    });
    const output = await app.run("triage", "Please help.", { maxHandoffs: 1, sessionId: "conv-1" });
    expect(output.agentId).toBe("remote");
    expect(output.content).toBe("remote answer");
    expect(output.metadata?.handoffChain).toEqual(["triage", "remote"]);
    expect(output.metadata?.remoteA2a).toMatchObject({ taskId: "task-1", contextId: "ctx-1", state: "TASK_STATE_COMPLETED" });
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]!.method).toBe("SendMessage");
    expect(client.calls[0]!.options.headers).toEqual({ Authorization: "Bearer host-held" });
    expect(JSON.stringify(client.calls[0]!.params)).toContain("Please help.");
    const finished = trace.events.find((event) => event.runId === output.id && event.kind === "run.finished");
    expect(finished?.data).toMatchObject({ agentId: "remote", remoteA2a: { taskId: "task-1", contextId: "ctx-1" }, handoffFrom: ["triage"] });
    // Host-held auth never reaches the trace.
    expect(JSON.stringify(trace.events)).not.toContain("host-held");
  });

  it("keeps the per-conversation contextId across turns and starts a fresh one for another conversation", async () => {
    const client = stubClient((_text, index) => `turn ${index}`);
    const app = createOmega({ providers: [local], agents: [remoteA2aAgent({ id: "remote", name: "Remote", client })] });
    await app.run("remote", "one", { sessionId: "conv-a" });
    const second = await app.run("remote", "two", { sessionId: "conv-a" });
    await app.run("remote", "three", { sessionId: "conv-b" });
    expect(second.content).toBe("turn 2");
    expect((client.calls[0]!.params.message as JsonObject).contextId).toBeUndefined();
    expect((client.calls[1]!.params.message as JsonObject).contextId).toBe("ctx-1");
    expect((client.calls[2]!.params.message as JsonObject).contextId).toBeUndefined();
  });

  it("is a workflow agent node", async () => {
    const client = stubClient((text) => `remote did: ${text}`);
    const remote = remoteA2aAgent({ id: "remote", name: "Remote", client });
    const app = createOmega({ providers: [local], agents: [remote] });
    const run = await app.runWorkflow(defineWorkflow({ name: "wf", steps: [agentStep("ask", remote)] }), "summarize");
    expect(run.status).toBe("succeeded");
    expect(JSON.stringify(run.output)).toContain("remote did: summarize");
    expect(client.calls).toHaveLength(1);
  });

  it("records the caller's trace context, so its run hangs below the workflow that started it", async () => {
    const trace = new InMemoryTraceSink();
    const remote = remoteA2aAgent({ id: "remote", name: "Remote", client: stubClient(() => "done") });
    const traceParent = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7", sampled: true };
    const app = createOmega({ providers: [local], agents: [remote], trace });
    await app.runWorkflow(defineWorkflow({ name: "wf", steps: [agentStep("ask", remote)] }), "summarize", { traceParent });
    const spans = toOpenTelemetryGenAISpans(trace.events);
    const workflow = spans.find((span) => span.name.startsWith("invoke_workflow"))!;
    expect(workflow.parentSpanId).toBe(traceParent.spanId);
    expect(spans.find((span) => span.name === "invoke_agent remote")?.parentSpanId).toBe(workflow.spanId);
  });

  it("is a defineTeam member", async () => {
    const client = stubClient((text) => `remote reviewed: ${text}`);
    const writer = agent({ id: "writer", name: "Writer", instructions: "Write.", model: local.id });
    const app = createOmega({ providers: [local] });
    const run = await app.runWorkflow(defineTeam({ name: "Pair", agents: [writer, remoteA2aAgent({ id: "remote", name: "Remote", client })] }), "draft");
    expect(run.status).toBe("succeeded");
    // By default the remote member is given the original request and the writer's answer.
    expect(client.calls).toHaveLength(1);
    expect(((client.calls[0]!.params.message as JsonObject).parts as JsonObject[])[0]!.text).toBe("Original request:\ndraft\n\nWriter answered:\nlocal saw: draft");
    expect(JSON.stringify(run.output)).toContain("remote reviewed: Original request:");
  });

  it("a remote member with signature keys reaches a signed 1.0 peer", async () => {
    const key = "fixture-".repeat(4);
    const unsigned: JsonObject = { name: "Remote", supportedInterfaces: [{ protocolBinding: "JSONRPC", protocolVersion: "1.0", url: "/rpc" }] };
    const input = createA2AAgentCardJwsSigningInput(unsigned, { alg: "HS256", kid: "peer-key" });
    const signed = { ...unsigned, signatures: [{ protected: input.split(".")[0]!, signature: createHmac("sha256", key).update(input).digest("base64url") }] };
    const methods: JsonValue[] = [];
    const fetchImpl: typeof fetch = async (_url, init = {}) => {
      if (init.method === "GET") return new Response(JSON.stringify(signed));
      const body = JSON.parse(String(init.body)) as JsonObject;
      methods.push(body.method!);
      const task = { id: "task-1", contextId: "ctx-1", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "art-1", parts: [{ text: "signed peer answered" }] }] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { task } }));
    };
    const writer = agent({ id: "writer", name: "Writer", instructions: "Write.", model: local.id });
    const remote = remoteA2aAgent({ id: "remote", name: "Remote", clientOptions: {
      endpointUrl: "https://remote.example", fetch: fetchImpl, signaturePolicy: { trustedKeys: { "peer-key": key } }
    } });
    const run = await createOmega({ providers: [local] }).runWorkflow(defineTeam({ name: "Pair", agents: [writer, remote] }), "draft");
    expect(run.status).toBe("succeeded");
    expect(JSON.stringify(run.output)).toContain("signed peer answered");
    expect(methods).toEqual(["SendMessage"]);
  });
  it("continues an input-required task, shows its question, and drops the task id once the continuation fails", async () => {
    const calls: JsonObject[] = [];
    const replies: JsonValue[] = [
      { task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_INPUT_REQUIRED", message: { parts: [{ text: "Which region?" }] } },
        artifacts: [{ artifactId: "a1", parts: [{ text: "partial draft" }] }] } },
      { task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_FAILED" } } },
      { task: { id: "t2", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a2", parts: [{ text: "done" }] }] } }
    ];
    const client = { async requestV1(_method: "SendMessage", params: JsonObject): Promise<JsonValue> { calls.push(params.message as JsonObject); return replies[calls.length - 1]!; } };
    const app = createOmega({ providers: [local], agents: [remoteA2aAgent({ id: "remote", name: "Remote", client })] });
    const first = await app.run("remote", "draft it", { sessionId: "s" });
    expect(first.content).toBe("partial draft\nWhich region?");
    await expect(app.run("remote", "EU", { sessionId: "s" })).rejects.toThrow(/TASK_STATE_FAILED/);
    await app.run("remote", "retry", { sessionId: "s" });
    expect(calls.map((message) => [message.contextId, message.taskId])).toEqual([[undefined, undefined], ["c1", "t1"], ["c1", undefined]]);
  });

  it("does not replace an unmarked inline workflow agent that shares a registered remote agent's id", async () => {
    const client = stubClient(() => "remote answer");
    const app = createOmega({ providers: [local], agents: [remoteA2aAgent({ id: "remote", name: "Remote", client })] });
    const inline = agent({ id: "remote", name: "Local", instructions: "Local.", model: local.id });
    const run = await app.runWorkflow(defineWorkflow({ name: "wf", steps: [agentStep("ask", inline, { inline: true })] }), "hello");
    expect(run.status).toBe("succeeded");
    expect(JSON.stringify(run.output)).toContain("local saw: hello");
    expect(client.calls).toHaveLength(0);
  });
});

describe("remote A2A agent answers with every part the peer sends", () => {
  /** A client whose every SendMessage completes a task with one artifact holding `parts`. */
  function partsClient(parts: JsonValue[]) {
    const calls: JsonObject[] = [];
    return {
      calls,
      async requestV1(_method: "SendMessage", params: JsonObject): Promise<JsonValue> {
        calls.push(params);
        return { task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a1", parts }] } };
      }
    };
  }

  it("a data-part artifact answers its JSON (no longer empty)", async () => {
    const client = partsClient([{ data: { rate: 0.92, pair: "USD/EUR" } }]);
    const app = createOmega({ providers: [local], agents: [remoteA2aAgent({ id: "remote", client })] });
    const output = await app.run("remote", "quote USD/EUR");
    expect(output.content).toBe('{"pair":"USD/EUR","rate":0.92}');
    expect((client.calls[0]!.configuration as JsonObject).acceptedOutputModes).toEqual(["text/plain", "application/json"]);
  });

  it("an Omega {output: object} artifact unwraps to the object JSON", async () => {
    // What an Omega A2A endpoint sends for an entry whose output is not a string: one part, data { output }.
    const client = partsClient([{ data: { output: { total: 3, items: ["a", "b"] } } }]);
    const app = createOmega({ providers: [local], agents: [remoteA2aAgent({ id: "remote", client })] });
    expect((await app.run("remote", "count")).content).toBe('{"items":["a","b"],"total":3}');
    // Beside another part, the data is kept whole.
    const mixed = partsClient([{ text: "Counted." }, { data: { output: 3 } }]);
    const second = createOmega({ providers: [local], agents: [remoteA2aAgent({ id: "remote", client: mixed })] });
    expect((await second.run("remote", "count")).content).toBe('Counted.\n{"output":3}');
  });

  it("an Omega {output: null} artifact answers its JSON null", async () => {
    const client = partsClient([{ data: { output: null } }]);
    const app = createOmega({ providers: [local], agents: [remoteA2aAgent({ id: "remote", client })] });
    expect((await app.run("remote", "nothing")).content).toBe("null");
  });

  it("a raw part that is not base64 fails the run as an invalid answer", async () => {
    const client = partsClient([{ text: "chart:" }, { raw: "not base64!", mediaType: "image/png" }]);
    const app = createOmega({ providers: [local], agents: [remoteA2aAgent({ id: "remote", client })] });
    await expect(app.run("remote", "chart it")).rejects.toThrow(/invalid_agent_response/);
  });

  it("an inline raw image artifact becomes an image content part", async () => {
    const client = partsClient([
      { text: "Here is the chart." },
      { raw: "iVBORw0KGgo=", mediaType: "image/png", filename: "chart.png" },
      { raw: "PHN2Zz4=", mediaType: "image/svg+xml" },
      { raw: "UklGRg==", mediaType: "audio/wav", filename: "note.wav" }
    ]);
    const app = createOmega({ providers: [local], agents: [remoteA2aAgent({ id: "remote", client })] });
    const output = await app.run("remote", "chart it");
    expect(output.content).toEqual([
      { type: "text", text: "Here is the chart." },
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png", filename: "chart.png" },
      // An SVG can load URLs, so it is a file, never an image.
      { type: "file", data: "PHN2Zz4=", mimeType: "image/svg+xml" },
      { type: "audio", data: "UklGRg==", mimeType: "audio/wav", filename: "note.wav" }
    ]);
  });

  it("a url file part is never fetched and is named in the text", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const client = partsClient([
        { text: "Report ready." },
        { url: "https://files.example/r/report.pdf?sig=abc", mediaType: "application/pdf", filename: "report.pdf" }
      ]);
      const app = createOmega({ providers: [local], agents: [remoteA2aAgent({ id: "remote", client })] });
      const output = await app.run("remote", "report");
      expect(output.content).toBe("Report ready.\n[unfetched file reference: report.pdf, application/pdf]");
      expect(JSON.stringify(output)).not.toContain("files.example");
      expect(JSON.stringify(fetchSpy.mock.calls.map(([url]) => String(url)))).not.toContain("files.example");
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("remote A2A agent runs under the host's middleware and guardrails", () => {
  function runtimeFor(middleware: RuntimeMiddleware[] = [], extra: Partial<ConstructorParameters<typeof OmegaRuntime>[0]> = {}) {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(local), tools: new ToolRegistry(), trace, middleware, ...extra });
    return { runtime, trace };
  }

  it("a blocking output guardrail on a spread remote spec refuses the peer's answer", async () => {
    const client = stubClient(() => "here is SECRET-123");
    const spec: AgentSpec = { ...remoteA2aAgent({ id: "remote", client }),
      guardrails: [{ id: "no-leak", description: "No leaked secrets.", severity: "block", builtin: "pattern", pattern: "SECRET-\\d+" }] };
    const { runtime } = runtimeFor();
    const output = await runtime.run(spec, { input: "hi" });
    expect(client.calls).toHaveLength(1);
    expect(output.content).toBe('The "no-leak" guardrail blocked this answer.');
    expect(JSON.stringify(output)).not.toContain("SECRET-123");
    expect(output.guardrails).toMatchObject([{ guardrailId: "no-leak", stage: "output", action: "blocked" }]);
  });

  it("a blocking output guardrail reads the text beside a media part of the peer's answer", async () => {
    const client = { async requestV1(): Promise<JsonValue> {
      return { task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a",
        parts: [{ text: "here is SECRET-123" }, { raw: "iVBORw0KGgo=", mediaType: "image/png" }] }] } };
    } };
    const spec: AgentSpec = { ...remoteA2aAgent({ id: "remote", client }),
      guardrails: [{ id: "no-leak", description: "No leaked secrets.", severity: "block", builtin: "pattern", pattern: "SECRET-\\d+" }] };
    const { runtime } = runtimeFor();
    const output = await runtime.run(spec, { input: "hi" });
    expect(output.content).toBe('The "no-leak" guardrail blocked this answer.');
    expect(JSON.stringify(output)).not.toContain("SECRET-123");
  });

  it("a blocking input guardrail stops the run before the peer is called", async () => {
    const client = stubClient(() => "never");
    const spec: AgentSpec = { ...remoteA2aAgent({ id: "remote", client }),
      guardrails: [{ id: "no-password", description: "No passwords.", severity: "block", builtin: "pattern", pattern: "password" }] };
    const { runtime, trace } = runtimeFor();
    const output = await runtime.run(spec, { input: "my password is hunter2" });
    expect(client.calls).toHaveLength(0);
    expect(output.content).toBe('The "no-password" guardrail blocked this request.');
    expect(JSON.stringify(trace.events)).not.toContain("hunter2");
  });

  it("an afterAgent that throws on an input-required answer drops the task id that run stored", async () => {
    const calls: JsonObject[] = [];
    const replies: JsonValue[] = [
      { task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_INPUT_REQUIRED", message: { parts: [{ text: "Which file?" }] } } } },
      { task: { id: "t2", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a", parts: [{ text: "done" }] }] } }
    ];
    const client = { async requestV1(_method: "SendMessage", params: JsonObject): Promise<JsonValue> { calls.push(params.message as JsonObject); return replies[calls.length - 1]!; } };
    let fail = true;
    const { runtime } = runtimeFor([{ name: "flaky", afterAgent: () => { if (fail) throw new Error("audit down"); return undefined; } }]);
    const spec = remoteA2aAgent({ id: "remote", client });
    await expect(runtime.run(spec, { input: "start", sessionId: "s" })).rejects.toThrow();
    fail = false;
    await runtime.run(spec, { input: "again", sessionId: "s" });
    expect(calls.map((message) => [message.contextId, message.taskId])).toEqual([[undefined, undefined], ["c1", undefined]]);
  });

  it("agent middleware observes the remote run, can replace its answer, and can answer instead of the peer", async () => {
    const client = stubClient(() => "remote answer");
    const seen: string[] = [];
    const audit: RuntimeMiddleware = {
      name: "audit",
      beforeAgent: ({ agentId, input }) => { seen.push(`before ${agentId} ${String(input)}`); return input === "cached?" ? { output: "from cache" } : undefined; },
      afterAgent: ({ agentId, output }) => { seen.push(`after ${agentId}`); return { output: `${String(output)} [audited]` }; }
    };
    const { runtime } = runtimeFor([audit]);
    const spec = remoteA2aAgent({ id: "remote", client });
    expect((await runtime.run(spec, { input: "hello" })).content).toBe("remote answer [audited]");
    expect((await runtime.run(spec, { input: "cached?" })).content).toBe("from cache [audited]");
    expect(client.calls).toHaveLength(1);
    expect(seen).toEqual(["before remote hello", "after remote", "before remote cached?", "after remote"]);
  });

  it("an image input part is sent as raw with its mediaType", async () => {
    const client = stubClient(() => "a bar chart");
    const { runtime } = runtimeFor();
    const output = await runtime.run(remoteA2aAgent({ id: "remote", client }), {
      input: [
        { type: "text", text: "What is in this chart?" },
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
        { type: "file", data: "JVBERi0=", mimeType: "application/pdf", filename: "q3.pdf" }
      ]
    });
    expect(output.content).toBe("a bar chart");
    expect((client.calls[0]!.params.message as JsonObject).parts).toEqual([
      { text: "What is in this chart?" },
      { raw: "iVBORw0KGgo=", mediaType: "image/png" },
      { raw: "JVBERi0=", mediaType: "application/pdf", filename: "q3.pdf" }
    ]);
  });

  it("a url or file_id input part is refused before calling the peer", async () => {
    const client = stubClient(() => "never");
    const { runtime } = runtimeFor();
    const spec = remoteA2aAgent({ id: "remote", client });
    const look = { type: "text" as const, text: "look" };
    const refused = [
      { type: "image", url: "https://img.example/private.png", mimeType: "image/png" },
      { type: "image", data: "data:image/png;base64,iVBORw0KGgo=", mimeType: "image/png" },
      { type: "file", data: "file-abc123", mimeType: "application/pdf" },
      { type: "file", data: "QUJDRA==", mimeType: "application/pdf", file_id: "file_9" },
      { type: "event", name: "clicked", payload: {} }
    ];
    for (const part of refused) {
      const error = await runtime.run(spec, { input: [look, part as never] }).then(() => undefined, (failure: unknown) => failure);
      expect(error).toBeInstanceOf(TypeError);
      // Named by its index only: the refusal never repeats the part's location or data.
      expect((error as Error).message).toMatch(/part 1 /);
      expect((error as Error).message).not.toMatch(/img\.example|base64|file-abc123|file_9/);
    }
    const many = [look, ...Array.from({ length: 32 }, () => ({ type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" }))];
    await expect(runtime.run(spec, { input: many })).rejects.toThrow(/at most 32 parts/);
    expect(client.calls).toHaveLength(0);
  });

  it("keeps the conversation's contextId when a message answer carries none", async () => {
    const calls: JsonObject[] = [];
    const replies: JsonValue[] = [
      { task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a", parts: [{ text: "one" }] }] } },
      { message: { messageId: "m", role: "ROLE_AGENT", parts: [{ text: "two" }] } },
      { message: { messageId: "m2", role: "ROLE_AGENT", parts: [{ text: "three" }] } }
    ];
    const client = { async requestV1(_method: "SendMessage", params: JsonObject): Promise<JsonValue> { calls.push(params.message as JsonObject); return replies[calls.length - 1]!; } };
    const app = createOmega({ providers: [local], agents: [remoteA2aAgent({ id: "remote", client })] });
    for (const text of ["one", "two", "three"]) await app.run("remote", text, { sessionId: "s" });
    expect(calls.map((message) => message.contextId)).toEqual([undefined, "c1", "c1"]);
  });

  it("a turn that fails after a concurrent turn of the same conversation answered leaves that turn's context in place", async () => {
    const calls: JsonObject[] = [];
    let failSecond!: (error: Error) => void;
    const client = {
      async requestV1(_method: "SendMessage", params: JsonObject): Promise<JsonValue> {
        calls.push(params.message as JsonObject);
        switch (calls.length) {
          case 1: return { task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_INPUT_REQUIRED", message: { parts: [{ text: "Which?" }] } } } };
          case 2: return new Promise((_resolve, reject) => { failSecond = reject; });
          case 3: return { task: { id: "t9", contextId: "c9", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a", parts: [{ text: "ok" }] }] } };
          default: return { task: { id: "t10", contextId: "c9", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a", parts: [{ text: "ok" }] }] } };
        }
      }
    };
    const app = createOmega({ providers: [local], agents: [remoteA2aAgent({ id: "remote", client })] });
    await app.run("remote", "start", { sessionId: "s" });
    const slow = app.run("remote", "slow", { sessionId: "s" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await app.run("remote", "fast", { sessionId: "s" });
    failSecond(new Error("peer went away"));
    await expect(slow).rejects.toThrow(/peer went away/);
    await app.run("remote", "next", { sessionId: "s" });
    expect([calls[3]!.contextId, calls[3]!.taskId]).toEqual(["c9", undefined]);
  });

  it("does not record a host-held header value in run.failed", async () => {
    const client = { async requestV1(): Promise<JsonValue> { throw new Error("401 from peer for Bearer host-secret-token"); } };
    const { runtime, trace } = runtimeFor();
    const spec = remoteA2aAgent({ id: "remote", client, requestOptions: () => ({ headers: { Authorization: "Bearer host-secret-token" } }) });
    await expect(runtime.run(spec, { input: "hi" })).rejects.toThrow();
    const failed = trace.events.find((event) => event.kind === "run.failed");
    expect(failed).toBeDefined();
    expect(JSON.stringify(trace.events)).not.toContain("host-secret-token");
  });
  it("an answer beforeAgent supplies keeps the redacted turn: afterAgent and the messages never see the raw input", async () => {
    const client = stubClient(() => "never");
    const seen: string[] = [];
    const cache: RuntimeMiddleware = {
      name: "cache",
      beforeAgent: ({ input }) => { seen.push(String(input)); return { output: "cached" }; },
      afterAgent: ({ input, output }) => { seen.push(String(input)); return { output }; }
    };
    const { runtime } = runtimeFor([cache], { guardrailChecks: [{ id: "mask-card", check: patternCheck(/\d{4}-\d{4}/, { action: "redact" }) }] });
    const spec: AgentSpec = { ...remoteA2aAgent({ id: "remote", client }),
      guardrails: [{ id: "mask-card", description: "Mask card numbers.", severity: "warn" }] };
    const output = await runtime.run(spec, { input: "card 1234-5678" });
    expect(output.content).toBe("cached");
    expect(client.calls).toHaveLength(0);
    expect(seen).toEqual(["card [REDACTED]", "card [REDACTED]"]);
    expect(JSON.stringify(output.messages)).not.toContain("1234-5678");
  });

  it("beforeAgent and afterAgent of one remote run share the run's middleware state", async () => {
    const client = stubClient(() => "remote answer");
    const paired: RuntimeMiddleware = {
      name: "paired",
      beforeAgent: ({ context }) => { context.state.set("paired", "begun"); return undefined; },
      afterAgent: ({ output, context }) => ({ output: `${String(output)} (${String(context.state.get("paired"))})` })
    };
    const { runtime } = runtimeFor([paired]);
    expect((await runtime.run(remoteA2aAgent({ id: "remote", client }), { input: "hi" })).content).toBe("remote answer (begun)");
  });

  it("a run aborted while beforeAgent answers rejects instead of returning the answer", async () => {
    const client = stubClient(() => "never");
    const controller = new AbortController();
    const slow: RuntimeMiddleware = { name: "slow", beforeAgent: async () => { controller.abort(); return { output: "late" }; } };
    const { runtime } = runtimeFor([slow]);
    await expect(runtime.run(remoteA2aAgent({ id: "remote", client }), { input: "hi", signal: controller.signal })).rejects.toThrow();
  });

  it("an interrupted task survives a turn refused before the peer was called", async () => {
    const calls: JsonObject[] = [];
    const replies: JsonValue[] = [
      { task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_INPUT_REQUIRED", message: { parts: [{ text: "Which file?" }] } } } },
      { task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a", parts: [{ text: "done" }] }] } }
    ];
    const client = { async requestV1(_method: "SendMessage", params: JsonObject): Promise<JsonValue> { calls.push(params.message as JsonObject); return replies[calls.length - 1]!; } };
    const app = createOmega({ providers: [local], agents: [remoteA2aAgent({ id: "remote", client })] });
    await app.run("remote", "start", { sessionId: "s" });
    await expect(app.run("remote", [{ type: "image", url: "https://img.example/a.png", mimeType: "image/png" }], { sessionId: "s" })).rejects.toThrow(TypeError);
    await app.run("remote", "report.pdf", { sessionId: "s" });
    expect(calls.map((message) => [message.contextId, message.taskId])).toEqual([[undefined, undefined], ["c1", "t1"]]);
  });

  /** A stubbed client answering every v1 call from `answer`; each call records whether its signal was already aborted. */
  function scriptedClient(answer: (method: string, index: number) => JsonValue) {
    const calls: (StubCall & { readonly abortedAtCall: boolean })[] = [];
    return {
      calls,
      async requestV1(method: "SendMessage" | "GetTask" | "CancelTask", params: JsonObject, options: A2AClientRequestOptions = {}): Promise<JsonValue> {
        calls.push({ method, params, options, abortedAtCall: options.signal?.aborted === true });
        return answer(method, calls.length);
      }
    };
  }
  const working = (state = "TASK_STATE_WORKING"): JsonObject => ({ id: "t1", contextId: "c1", status: { state } });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

  it("a WORKING answer is followed with GetTask until it completes and its text is the answer", async () => {
    const replies: JsonValue[] = [
      { task: working() },
      working(),
      { id: "t1", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a", parts: [{ text: "final report" }] }] }
    ];
    const client = scriptedClient((_method, index) => replies[index - 1]!);
    const { runtime, trace } = runtimeFor();
    const spec = remoteA2aAgent({ id: "remote", client, requestOptions: () => ({ headers: { Authorization: "Bearer host-held" } }) });
    const output = await runtime.run(spec, { input: "write the report" });
    expect(output.content).toBe("final report");
    expect(output.metadata?.remoteA2a).toEqual({ taskId: "t1", contextId: "c1", state: "TASK_STATE_COMPLETED" });
    expect(client.calls.map((call) => call.method)).toEqual(["SendMessage", "GetTask", "GetTask"]);
    expect(client.calls[1]!.params).toEqual({ id: "t1" });
    expect(client.calls[2]!.options.headers).toEqual({ Authorization: "Bearer host-held" });
    expect(JSON.stringify(trace.events)).not.toContain("host-held");
  }, 10_000);

  it("polling stops at INPUT_REQUIRED and keeps the task for the next turn", async () => {
    const replies: JsonValue[] = [
      { task: working("TASK_STATE_SUBMITTED") },
      { id: "t1", status: { state: "TASK_STATE_INPUT_REQUIRED", message: { parts: [{ text: "Which region?" }] } } },
      { task: { id: "t1", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a", parts: [{ text: "done" }] }] } }
    ];
    const client = scriptedClient((_method, index) => replies[index - 1]!);
    const app = createOmega({ providers: [local], agents: [remoteA2aAgent({ id: "remote", client })] });
    const first = await app.run("remote", "deploy it", { sessionId: "s" });
    expect(first.content).toBe("Which region?");
    expect(first.metadata?.remoteA2a).toEqual({ taskId: "t1", contextId: "c1", state: "TASK_STATE_INPUT_REQUIRED" });
    const second = await app.run("remote", "EU", { sessionId: "s" });
    expect(second.content).toBe("done");
    expect(client.calls.map((call) => call.method)).toEqual(["SendMessage", "GetTask", "SendMessage"]);
    const resumed = client.calls[2]!.params.message as JsonObject;
    expect([resumed.contextId, resumed.taskId]).toEqual(["c1", "t1"]);
  }, 10_000);

  it("an aborted run sends CancelTask once for its remote task and rejects with the abort reason", async () => {
    const controller = new AbortController();
    const client = scriptedClient((method) => {
      if (method === "SendMessage") {
        setTimeout(() => controller.abort(new Error("caller stopped")), 20);
        return { task: working() };
      }
      return method === "CancelTask" ? working("TASK_STATE_CANCELED") : working();
    });
    const { runtime } = runtimeFor();
    await expect(runtime.run(remoteA2aAgent({ id: "remote", client }), { input: "long job", signal: controller.signal })).rejects.toThrow("caller stopped");
    await settle();
    const cancels = client.calls.filter((call) => call.method === "CancelTask");
    expect(cancels).toHaveLength(1);
    expect(cancels[0]!.params).toEqual({ id: "t1" });
    // The cancel is sent on its own deadline, not on the run's aborted signal (which would stop it before the fetch).
    expect(cancels[0]!.abortedAtCall).toBe(false);
  }, 10_000);

  it("a failing CancelTask during abort still rejects with the abort reason and records no host header value", async () => {
    const controller = new AbortController();
    const client = scriptedClient((method) => {
      if (method === "SendMessage") {
        setTimeout(() => controller.abort(new Error("caller stopped")), 20);
        return { task: working() };
      }
      if (method === "CancelTask") throw new Error("cancel refused for Bearer host-secret-token");
      return working();
    });
    const { runtime, trace } = runtimeFor();
    const spec = remoteA2aAgent({ id: "remote", client, requestOptions: () => ({ headers: { Authorization: "Bearer host-secret-token" } }) });
    await expect(runtime.run(spec, { input: "long job", signal: controller.signal })).rejects.toThrow("caller stopped");
    await settle();
    expect(client.calls.filter((call) => call.method === "CancelTask")).toHaveLength(1);
    expect(trace.events.find((event) => event.kind === "run.failed")).toBeDefined();
    expect(JSON.stringify(trace.events)).not.toContain("host-secret-token");
  }, 10_000);

  it("a blocked input guardrail sends no SendMessage, GetTask or CancelTask", async () => {
    const replies: JsonValue[] = [
      { task: working() },
      { id: "t1", contextId: "c1", status: { state: "TASK_STATE_INPUT_REQUIRED", message: { parts: [{ text: "Which file?" }] } } }
    ];
    const client = scriptedClient((_method, index) => replies[index - 1] ?? working("TASK_STATE_CANCELED"));
    const spec: AgentSpec = { ...remoteA2aAgent({ id: "remote", client }),
      guardrails: [{ id: "no-password", description: "No passwords.", severity: "block", builtin: "pattern", pattern: "password" }] };
    const { runtime } = runtimeFor();
    expect((await runtime.run(spec, { input: "start", sessionId: "s" })).content).toBe("Which file?");
    const controller = new AbortController();
    const blocked = await runtime.run(spec, { input: "my password is hunter2", sessionId: "s", signal: controller.signal });
    controller.abort(new Error("caller stopped"));
    await settle();
    expect(blocked.content).toBe('The "no-password" guardrail blocked this request.');
    // The pending task t1 is neither polled, continued nor canceled by the refused turn.
    expect(client.calls.map((call) => call.method)).toEqual(["SendMessage", "GetTask"]);
  }, 10_000);

  it("a task still working when the client timeout passes fails the run", async () => {
    const client = scriptedClient((method) => (method === "SendMessage" ? { task: working() } : working()));
    const { runtime } = runtimeFor();
    const spec = remoteA2aAgent({ id: "remote", client, requestOptions: () => ({ timeoutMs: 400 }) });
    await expect(runtime.run(spec, { input: "long job" })).rejects.toThrow(/task t1 still TASK_STATE_WORKING after 400 ms/);
    const polls = client.calls.filter((call) => call.method === "GetTask");
    expect(polls.length).toBeGreaterThanOrEqual(1);
    expect(polls.length).toBeLessThanOrEqual(3);
  }, 10_000);
});

describe("remote A2A agent in an app with an adversarial verifier", () => {
  it("a handoff hop to the remote runs, and its run records the skipped verification with reason remote_agent", async () => {
    const client = stubClient(() => "remote answer");
    const trace = new InMemoryTraceSink();
    let verified = 0;
    const app = createOmega({
      providers: [local], trace,
      adversarialVerify: { verifier: { kind: "model_skeptic", async verify() { verified += 1; return { protocol: "omega.adversarial_verify.v1", verdict: "likely_correct", accept: true }; } } as never, maxRetries: 1 },
      agents: [
        agent({ id: "triage", name: "Triage", instructions: "Route.", model: local.id, handoffs: ["remote"] }),
        remoteA2aAgent({ id: "remote", name: "Remote", client })
      ]
    } as never);
    const output = await app.run("triage", "Please help.", { maxHandoffs: 1 });
    expect(output.agentId).toBe("remote");
    expect(output.content).toBe("remote answer");
    const skipped = trace.events.filter((event) => event.runId === output.id && event.kind === "model.adversarial_verify.skipped");
    expect(skipped.map((event) => event.data)).toEqual([{ reason: "remote_agent" }]);
    expect(verified).toBe(0);
  });
});

describe("remote A2A agent followTimeoutMs and best-effort CancelTask on failure", () => {
  it("sends returnImmediately: true and completes a task that outlasts the per-request timeoutMs when followTimeoutMs is longer", async () => {
    const calls: Array<{ method: string; params: JsonObject; options: A2AClientRequestOptions }> = [];
    let polls = 0;
    const client: RemoteA2aAgentClient = {
      async requestV1(method, params, options = {}) {
        calls.push({ method, params, options });
        if (method === "SendMessage") {
          return { task: { id: "t-long", contextId: "c-long", status: { state: "TASK_STATE_WORKING" } } };
        }
        if (method === "GetTask") {
          polls += 1;
          if (polls < 3) {
            return { id: "t-long", contextId: "c-long", status: { state: "TASK_STATE_WORKING" } };
          }
          return {
            id: "t-long",
            contextId: "c-long",
            status: { state: "TASK_STATE_COMPLETED" },
            artifacts: [{ artifactId: "a1", parts: [{ text: "long task finished" }] }]
          };
        }
        return { id: "t-long", status: { state: "TASK_STATE_CANCELED" } };
      }
    };
    const spec = remoteA2aAgent({
      id: "remote",
      client,
      requestOptions: () => ({ timeoutMs: 300 }),
      followTimeoutMs: 5_000
    });
    const app = createOmega({ providers: [local], agents: [spec] });
    const output = await app.run("remote", "run long analysis");
    expect(output.content).toBe("long task finished");
    expect(output.metadata?.remoteA2a).toEqual({ taskId: "t-long", contextId: "c-long", state: "TASK_STATE_COMPLETED" });
    expect((calls[0]!.params.configuration as JsonObject).returnImmediately).toBe(true);
    const getCalls = calls.filter((c) => c.method === "GetTask");
    expect(getCalls.length).toBe(3);
    expect(getCalls.every((c) => (c.options.timeoutMs ?? Infinity) <= 300)).toBe(true);
    expect(calls.filter((c) => c.method === "CancelTask")).toHaveLength(0);
  }, 10_000);

  it("sends best-effort CancelTask and attaches taskId when followTimeoutMs expires", async () => {
    const calls: Array<{ method: string; params: JsonObject }> = [];
    const client: RemoteA2aAgentClient = {
      async requestV1(method, params) {
        calls.push({ method, params });
        if (method === "SendMessage") {
          return { task: { id: "t-expire", contextId: "c-expire", status: { state: "TASK_STATE_WORKING" } } };
        }
        if (method === "CancelTask") {
          return { id: "t-expire", status: { state: "TASK_STATE_CANCELED" } };
        }
        return { id: "t-expire", contextId: "c-expire", status: { state: "TASK_STATE_WORKING" } };
      }
    };
    const spec = remoteA2aAgent({ id: "remote", client, followTimeoutMs: 350 });
    const app = createOmega({ providers: [local], agents: [spec] });
    let caught: unknown;
    try {
      await app.run("remote", "never finishes");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/task t-expire still TASK_STATE_WORKING after 350 ms/);
    expect((caught as { taskId?: string }).taskId).toBe("t-expire");
    const cancels = calls.filter((c) => c.method === "CancelTask");
    expect(cancels).toHaveLength(1);
    expect(cancels[0]!.params).toEqual({ id: "t-expire" });
  }, 10_000);

  it("sends best-effort CancelTask and attaches taskId when GetTask hits a transport error", async () => {
    const calls: Array<{ method: string; params: JsonObject }> = [];
    const client: RemoteA2aAgentClient = {
      async requestV1(method, params) {
        calls.push({ method, params });
        if (method === "SendMessage") {
          return { task: { id: "t-err", contextId: "c-err", status: { state: "TASK_STATE_WORKING" } } };
        }
        if (method === "GetTask") {
          throw new Error("socket hang up");
        }
        return { id: "t-err", status: { state: "TASK_STATE_CANCELED" } };
      }
    };
    const spec = remoteA2aAgent({ id: "remote", client, followTimeoutMs: 5_000 });
    const app = createOmega({ providers: [local], agents: [spec] });
    let caught: unknown;
    try {
      await app.run("remote", "flaky peer");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("socket hang up");
    expect((caught as { taskId?: string }).taskId).toBe("t-err");
    const cancels = calls.filter((c) => c.method === "CancelTask");
    expect(cancels).toHaveLength(1);
    expect(cancels[0]!.params).toEqual({ id: "t-err" });
  }, 10_000);
});

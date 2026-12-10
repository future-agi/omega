import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryMcpToolBridgeIntakeStore,
  McpHttpClient,
  createMcpClientBridgeExecutor,
  createMcpToolBridgeActivationPlan,
  createMcpToolBridgeActivationReceipt,
  createMcpToolBridgeRuntimeTools,
  importMcpTools,
  planMcpToolBridge,
  type McpCallToolResult,
  type McpClient,
  type McpToolBridgeExecutor,
  type McpToolBridgeExecutionRequest
} from "./mcp.js";
import { OmegaRuntime, ProviderRegistry, ToolRegistry } from "./index.js";
import { NoopSandbox } from "./sandbox.js";
import { oneKeyGatewayRoute } from "./one-key-gateway.js";
import { registerKnownSecretValuesSource } from "./provider-secret-mask.js";
import { registerTraceEventDetailConsumer, traceEventDetail } from "./trace-detail.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse, ToolDefinition, ToolExecutionContext, TraceEvent } from "./types.js";

// Synthetic credentials only. Non-key-shaped registered values make pattern-only screening insufficient.
const REGISTERED = 'gw200-registered-"back\\slash/+%value';
const PROVIDER_BEFORE = "gw200-provider-before-unshaped";
const PROVIDER_AFTER = "gw200-provider-after-unshaped";
const ONE_BEFORE = "sk-" + "agentcc-gw200-before-synthetic";
const ONE_AFTER = "sk-" + "agentcc-gw200-after-synthetic";
const AUTH = "gw200-route-auth/+%synthetic";
const HEADER = "gw200-private-material/+%synthetic";
const SESSION = "gw200-session/+%synthetic";
const SHORT_AUTH = "z7/Q";
const UNKNOWN = "sk-" + "unknown-gw200-genuine-keep-me";
const GENUINE = "genuine explanation remains";
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose();
});

// Independent spelling oracle: do not call the production masker to calculate expected redactions.
function spellings(value: string): string[] {
  const variants = new Set([value]);
  let escaped = value;
  for (let index = 0; index < 3; index += 1) {
    escaped = JSON.stringify(escaped).slice(1, -1);
    variants.add(escaped);
  }
  const encoded = encodeURIComponent(value);
  variants.add(encoded);
  variants.add(encoded.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase()));
  let index = 0;
  variants.add(encoded.replace(/%[0-9A-F]{2}/g, (escape) => index++ % 2 ? escape.toLowerCase() : escape));
  return [...variants];
}

function surfaces(value: unknown, seen = new Set<object>()): string[] {
  if (typeof value === "string") return [value, JSON.stringify(value)];
  if (value === null || typeof value !== "object" || seen.has(value)) return [];
  seen.add(value);
  const text = [String(value), JSON.stringify(value) ?? ""];
  // Error.message, stack and the full cause chain are non-enumerable and absent from ordinary JSON.
  for (const key of Object.getOwnPropertyNames(value)) {
    text.push(...surfaces((value as Record<string, unknown>)[key], seen));
  }
  return text;
}

function expectMasked(value: unknown, values: readonly string[]): void {
  const observed = surfaces(value);
  expect(observed.length).toBeGreaterThan(0);
  for (const secret of values) {
    for (const spelling of spellings(secret)) {
      for (const text of observed) expect(text).not.toContain(spelling);
    }
  }
}

function failure(values: readonly string[]): McpCallToolResult {
  const text = `${GENUINE}; ${UNKNOWN}; ${values.flatMap(spellings).join(" | ")}`;
  return {
    isError: true,
    content: [{ type: "text", text }],
    structuredContent: { message: text, nested: [{ diagnostic: text }], status: 429, retryable: false },
    _meta: { diagnostic: text, retryAfterMs: 125, requestDispatched: true },
    status: 429,
    retryable: false
  };
}

const toolRecord = {
  name: "gw200_lookup",
  description: "Read a synthetic diagnostic.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
};

function externalClient(call: McpClient["callTool"]): McpClient {
  return { listTools: async () => [toolRecord], callTool: call };
}

function toolContext(signal?: AbortSignal): ToolExecutionContext {
  return {
    runId: "run_gw200", traceId: "trace_gw200", sessionId: "session_gw200",
    agent: { id: "agent_gw200", name: "GW200", instructions: "Read the diagnostic.", model: "gw200-model" },
    sandbox: new NoopSandbox(),
    remember: async () => { throw new Error("unused test memory writer"); },
    learn: async () => undefined,
    ...(signal !== undefined ? { signal } : {})
  };
}

function bridgeRequest(): McpToolBridgeExecutionRequest {
  return {
    intakeId: "intake_gw200", receiptId: "receipt_gw200", source: "synthetic-gw200",
    mcpName: toolRecord.name, omegaName: toolRecord.name, bridgeTarget: "server",
    activationMode: "server_tool_registration", evidenceRefs: [], input: {}, context: toolContext()
  };
}

type Adapter = "imported" | "client-bridge" | "custom-bridge";
async function adapterTool(client: McpClient, adapter: Adapter): Promise<ToolDefinition> {
  if (adapter === "imported") return (await importMcpTools(client, { trustedServer: true }))[0]!;
  const plan = await planMcpToolBridge(client, { source: "synthetic-gw200", trustedServer: true, bridgeTarget: "server" });
  const store = new InMemoryMcpToolBridgeIntakeStore();
  const pending = await store.save({ plan });
  const intake = await store.accept(pending.id, { reviewerId: "synthetic-reviewer" });
  const activation = createMcpToolBridgeActivationPlan(intake, {
    bridgeAdapterId: "synthetic-adapter", permissionSurfaceReviewed: true, trustProviderReviewed: true
  });
  const receipt = createMcpToolBridgeActivationReceipt(activation);
  expect(receipt.status).toBe("activated");
  const executor: McpToolBridgeExecutor = adapter === "client-bridge"
    ? createMcpClientBridgeExecutor(client)
    : async (request) => client.callTool(request.mcpName, request.input);
  return createMcpToolBridgeRuntimeTools(intake, receipt, executor)[0]!;
}

function mockHttp(
  result: McpCallToolResult,
  format: "json" | "sse",
  onCall: () => void = () => undefined,
  authToken = AUTH
) {
  const calls: { method: string; headers: Headers; params: unknown }[] = [];
  const configuredHeaders = { "x-private-material": HEADER };
  const fetchMock: typeof fetch = async (_url, init) => {
    const message = JSON.parse(String(init?.body)) as { id?: number; method: string; params: unknown };
    calls.push({ method: message.method, headers: new Headers(init?.headers), params: message.params });
    if (message.method === "notifications/initialized" || message.method === "notifications/cancelled") {
      return new Response(null, { status: 204 });
    }
    let payload: unknown;
    if (message.method === "initialize") {
      payload = { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "mock", version: "1" } };
    } else if (message.method === "tools/list") {
      payload = { tools: [toolRecord] };
    } else {
      expect(message.method).toBe("tools/call");
      onCall();
      payload = result;
    }
    const wire = JSON.stringify({ jsonrpc: "2.0", id: message.id, result: payload });
    const isSse = format === "sse" && message.method === "tools/call";
    const body = isSse ? `event: message\ndata: ${wire}\n\n` : wire;
    const bytes = new TextEncoder().encode(body);
    // Split the JSON-RPC event across byte chunks, not just complete SSE events.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 19) controller.enqueue(bytes.slice(offset, offset + 19));
        controller.close();
      }
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": isSse ? "text/event-stream" : "application/json", "mcp-session-id": SESSION }
    });
  };
  const client = new McpHttpClient({ url: "https://mcp.invalid/gw200", authToken, headers: configuredHeaders, fetch: fetchMock });
  configuredHeaders["x-private-material"] = "caller-mutated-after-construction";
  return { client, calls };
}

async function thrown(operation: () => unknown | Promise<unknown>): Promise<Error> {
  let caught: unknown;
  try { await operation(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(Error);
  return caught as Error;
}

describe("GW200 F3 c26: MCP HTTP-200 isError exact-value boundaries", () => {
  it.each(["json", "sse"] as const)("masks raw %s results using sent, current, watched and route-header values", async (format) => {
    let values = [REGISTERED, PROVIDER_BEFORE];
    cleanups.push(registerKnownSecretValuesSource(() => values));
    const env = { AGENTCC_API_KEY: ONE_BEFORE, AGENTCC_BASE_URL: "https://gateway.invalid/v1" };
    expect(oneKeyGatewayRoute("futureagi:synthetic-model", { env }, () => [])).toBeDefined();
    cleanups.push(() => { env.AGENTCC_API_KEY = ""; });
    const secrets = [REGISTERED, PROVIDER_BEFORE, PROVIDER_AFTER, ONE_BEFORE, ONE_AFTER, AUTH, HEADER, SESSION];
    const original = failure(secrets);
    const originalBytes = JSON.stringify(original);
    const { client, calls } = mockHttp(original, format, () => {
      values = [PROVIDER_AFTER];
      env.AGENTCC_API_KEY = ONE_AFTER;
    });
    const result = await client.callTool(toolRecord.name, {});
    expectMasked(result, secrets);
    expect(JSON.stringify(result)).toContain(GENUINE);
    expect(JSON.stringify(result)).toContain(UNKNOWN);
    expect(result).toMatchObject({ isError: true, status: 429, retryable: false,
      structuredContent: { status: 429, retryable: false },
      _meta: { retryAfterMs: 125, requestDispatched: true } });
    expect(JSON.stringify(original)).toBe(originalBytes);
    const dispatched = calls.filter((call) => call.method === "tools/call");
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.headers.get("authorization")).toBe(`Bearer ${AUTH}`);
    expect(dispatched[0]!.headers.get("x-private-material")).toBe(HEADER);
    expect(dispatched[0]!.headers.get("mcp-session-id")).toBe(SESSION);
  });

  it("does not silently drop explicitly known short route credentials", async () => {
    const { client } = mockHttp(failure([SHORT_AUTH]), "json", undefined, SHORT_AUTH);
    const result = await client.callTool(toolRecord.name, {});
    expectMasked(result, [SHORT_AUTH]);
    expect(JSON.stringify(result)).toContain(GENUINE);
  });

  it("masks external-client raw bridge results without mutating the SDK-owned input", async () => {
    let values = [REGISTERED, PROVIDER_BEFORE];
    cleanups.push(registerKnownSecretValuesSource(() => values));
    const original = failure([REGISTERED, PROVIDER_BEFORE, PROVIDER_AFTER]);
    const originalBytes = JSON.stringify(original);
    const executor = createMcpClientBridgeExecutor(externalClient(async () => {
      values = [PROVIDER_AFTER];
      return original;
    }));
    const result = await executor(bridgeRequest());
    expectMasked(result, [REGISTERED, PROVIDER_BEFORE, PROVIDER_AFTER]);
    expect(result).not.toBe(original);
    expect(result).toMatchObject({ isError: true, status: 429, retryable: false });
    expect(JSON.stringify(result)).toContain(UNKNOWN);
    expect(JSON.stringify(original)).toBe(originalBytes);
  });

  it.each(["imported", "client-bridge", "custom-bridge"] as const)("masks %s Error, cause, toString, JSON and ToolResult before storage", async (adapter) => {
    cleanups.push(registerKnownSecretValuesSource(() => [REGISTERED, PROVIDER_BEFORE]));
    const controller = new AbortController();
    let calls = 0;
    const client = externalClient(async (_name, args, options) => {
      calls += 1;
      expect(args).not.toHaveProperty("callId");
      if (adapter === "imported") expect(options?.signal).toBe(controller.signal);
      return failure([REGISTERED, PROVIDER_BEFORE]);
    });
    const tool = await adapterTool(client, adapter);
    const context = toolContext(controller.signal);
    const error = await thrown(() => tool.execute({ callId: "direct" }, context));
    expectMasked(error, [REGISTERED, PROVIDER_BEFORE]);
    expect(error.message).toContain(GENUINE);
    expect(error.message).toContain(UNKNOWN);
    expect(error.name).toBe("Error");
    expect(error.cause).toBeUndefined();
    const stored = await new ToolRegistry().register(tool).execute(tool.name, { callId: "stored" }, context);
    expect(stored).toMatchObject({ id: "stored", name: tool.name, ok: false, content: null });
    expectMasked(stored, [REGISTERED, PROVIDER_BEFORE]);
    expect(stored.error).toContain(UNKNOWN);
    expect(calls).toBe(2); // No added retry or fallback dispatch.
  });

  it.each(["imported", "client-bridge", "custom-bridge"] as const)("keeps an in-flight credential snapshot at the %s adapter", async (adapter) => {
    let values = [PROVIDER_BEFORE];
    cleanups.push(registerKnownSecretValuesSource(() => values));
    const tool = await adapterTool(externalClient(async () => {
      values = [PROVIDER_AFTER];
      return failure([PROVIDER_BEFORE, PROVIDER_AFTER]);
    }), adapter);
    const error = await thrown(() => tool.execute({}, toolContext()));
    expectMasked(error, [PROVIDER_BEFORE, PROVIDER_AFTER]);
    expect(error.message).toContain(GENUINE);
  });

  it.each(["imported", "client-bridge", "custom-bridge"] as const)("masks secrets assembled by the %s error-text join", async (adapter) => {
    const secret = "gw200-join-left\ngw200-join-right";
    cleanups.push(registerKnownSecretValuesSource(() => [secret]));
    const tool = await adapterTool(externalClient(async () => ({ isError: true, content: [
      { type: "text", text: "gw200-join-left" }, { type: "text", text: "gw200-join-right" },
      { type: "text", text: GENUINE }
    ] })), adapter);
    const error = await thrown(() => tool.execute({}, toolContext()));
    expectMasked(error, [secret]);
    expect(error.message).toContain(GENUINE);
  });

  it.each(["imported", "client-bridge", "custom-bridge"] as const)("retains %s structured-only failure fallback semantics", async (adapter) => {
    cleanups.push(registerKnownSecretValuesSource(() => [REGISTERED]));
    const result: McpCallToolResult = { isError: true, structuredContent: { diagnostic: REGISTERED, status: 403 } };
    const tool = await adapterTool(externalClient(async () => result), adapter);
    const error = await thrown(() => tool.execute({}, toolContext()));
    expectMasked(error, [REGISTERED]);
    expect(error.message).toBe(`${adapter === "imported" ? "MCP tool" : "MCP bridge tool"} returned an error: ${toolRecord.name}`);
    expect(error.cause).toBeUndefined();
  });

  it.each([false, undefined])("preserves successful raw HTTP content (isError=%s), including genuine key-looking text", async (isError) => {
    cleanups.push(registerKnownSecretValuesSource(() => [REGISTERED]));
    const { isError: _failureFlag, ...successfulContent } = failure([REGISTERED, AUTH]);
    const original: McpCallToolResult = { ...successfulContent, ...(isError === undefined ? {} : { isError }) };
    const { client } = mockHttp(original, "sse");
    expect(await client.callTool(toolRecord.name, {})).toEqual(JSON.parse(JSON.stringify(original)));
  });

  it.each(["imported", "client-bridge", "custom-bridge"] as const)("does not mask %s successful content", async (adapter) => {
    cleanups.push(registerKnownSecretValuesSource(() => [REGISTERED]));
    const original = { ...failure([REGISTERED]), isError: false };
    const client = externalClient(async () => original);
    expect(await createMcpClientBridgeExecutor(client)(bridgeRequest())).toBe(original);
    const tool = await adapterTool(client, adapter);
    const result = await tool.execute({}, toolContext());
    expect(result).toEqual({ content: original.content, structuredContent: original.structuredContent, isError: false });
  });

  it.each(["throws", "incomplete"] as const)("fails closed when a known-value source %s without leaking its exception", async (mode) => {
    cleanups.push(registerKnownSecretValuesSource(() => {
      if (mode === "throws") throw new Error(REGISTERED, { cause: new Error(PROVIDER_BEFORE) });
      return { values: [REGISTERED], complete: false };
    }));
    const { client } = mockHttp(failure([REGISTERED]), "json");
    const rawError = await thrown(() => client.callTool(toolRecord.name, {}));
    expectMasked(rawError, [REGISTERED, PROVIDER_BEFORE]);
    const tool = await adapterTool(externalClient(async () => failure([REGISTERED])), "imported");
    const error = await thrown(() => tool.execute({}, toolContext()));
    expectMasked(error, [REGISTERED, PROVIDER_BEFORE]);
    expect(error.cause).toBeUndefined();
    const success = { ...failure([REGISTERED]), isError: false };
    const successful = await adapterTool(externalClient(async () => success), "imported");
    expect(await successful.execute({}, toolContext())).toMatchObject({ isError: false, content: success.content });
  });

  it.each(["imported", "client-bridge", "custom-bridge"] as const)("protects %s runtime trace details, transcript, ToolResults and committed copies before model egress", async (adapter) => {
    // Keep the payload short and unshaped so trace truncation and pattern screening cannot hide the gap.
    cleanups.push(registerKnownSecretValuesSource(() => [PROVIDER_BEFORE]));
    cleanups.push(registerTraceEventDetailConsumer());
    const tool = await adapterTool(externalClient(async () => ({ isError: true,
      content: [{ type: "text", text: `${GENUINE}: ${PROVIDER_BEFORE}` }],
      structuredContent: { diagnostic: PROVIDER_BEFORE }
    })), adapter);
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "gw200-model", supports: ["text"],
      async generate(request): Promise<ModelResponse> {
        requests.push(request);
        if (requests.length === 1) return { content: "Checking.", toolCalls: [{ id: "gw200-call", name: tool.name, arguments: {} }] };
        // This mock never calls provider-secret-mask: observations below must be clean already.
        return { content: "Finished." };
      }
    };
    const events: TraceEvent[] = [];
    const eventCopies: unknown[] = [];
    const detailCopies: unknown[] = [];
    const checkpoints: unknown[] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(tool),
      trace: { record(event) {
        events.push(event);
        eventCopies.push(JSON.parse(JSON.stringify(event)));
        const detail = traceEventDetail(event);
        if (event.kind === "tool.finished") {
          expect(detail?.error).toContain(GENUINE);
          detailCopies.push(JSON.parse(JSON.stringify(detail)));
        }
      } }
    });
    const agent: AgentSpec = { id: "gw200-agent", name: "GW200", instructions: "Use the lookup once, then answer.", model: provider.id, tools: [tool.name] };
    const output = await runtime.run(agent, { input: "go" }, {
      onTurnCommitted: async (turn) => {
        checkpoints.push(JSON.parse(JSON.stringify(turn)));
        expectMasked(turn, [PROVIDER_BEFORE]);
      }
    });
    expect(requests).toHaveLength(2);
    expect(output.toolResults).toHaveLength(1);
    expect(output.toolResults[0]).toMatchObject({ ok: false, content: null, id: "gw200-call" });
    expect(events.filter((event) => event.kind === "tool.finished")).toHaveLength(1);
    expect(detailCopies).toHaveLength(1);
    expect(checkpoints.length).toBeGreaterThan(0);
    expect(output.messages.some((message) => message.role === "tool")).toBe(true);
    for (const sink of [output, output.messages, output.toolResults, events, eventCopies, detailCopies, checkpoints, requests]) {
      expectMasked(sink, [PROVIDER_BEFORE]);
      expect(JSON.stringify(sink)).toContain(GENUINE);
    }
  });
});

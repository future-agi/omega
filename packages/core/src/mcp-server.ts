/**
 * Serve Omega tools to other MCP clients (Claude Desktop, Cursor, another agent framework).
 * `createMcpToolServer` turns tool definitions into an MCP server that keeps Omega's governance: each
 * tool's `inputSchema` is published as written and checked on every call, and a tool that needs
 * approval is not served unless the server has its own `approveTool` handler, because an MCP client
 * cannot answer Omega's approval prompt. `serveMcpStdio` and `serveMcpHttp`
 * (mcp-server-transports.ts) put a server on standard streams or on Streamable HTTP.
 */
import type { MemoryStore } from "@omega/memory/stores"; import { omegaVersion } from "./omega-version.js";
import { editedCallMessage, settleApprovalDecision, withNestedToolCallRunner } from "./approval-arguments.js";
import { approvalRefusal, nestedCallRegistry, nestedResultOutcome, type NestedToolCallOutcome } from "./nested-tool-call.js";
import { contentText } from "./futureagi-content.js";
import { createId } from "./id.js";
import type { ToolApprovalHandler } from "./runtime.js";
import { NoopSandbox } from "./sandbox.js";
import { ToolRegistry } from "./tools.js";
import type {
  AgentSpec,
  JsonObject,
  JsonValue,
  RunOutput,
  RuntimeContext,
  Sandbox,
  ToolApprovalDecision,
  ToolDefinition,
  ToolExecutionContext,
  ToolResult,
  ToolRiskLevel
} from "./types.js";

/** MCP sampling/createMessage parameters; the client chooses the model and may refuse the request. */
export type McpSamplingRequest = JsonObject & {
  messages: JsonObject[];
  maxTokens: number;
  systemPrompt?: string;
  modelPreferences?: JsonObject;
};
/** A connection's sampling transport, supplied only after the client advertises sampling. */
export type McpSamplingHandler = (request: McpSamplingRequest, signal?: AbortSignal) => Promise<JsonObject>;
declare module "./types.js" {
  /** Optional client sampling for tools served over an MCP connection. */
  interface ToolExecutionContext {
    /** Call as context.mcpSample(request) to use this tool's signal; absent on HTTP and unsupported clients. */
    mcpSample?(this: ToolExecutionContext, request: McpSamplingRequest): Promise<JsonObject>;
  }
}

/** A resource served by `createMcpToolServer`; `read` returns text or a base64-encoded blob. */
export interface McpServedResource {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
  read(signal?: AbortSignal): Promise<string | { text: string } | { blob: string }>;
}

/** A reusable prompt served by `createMcpToolServer`, with optional named string arguments. */
export interface McpServedPrompt {
  readonly name: string;
  readonly description?: string;
  readonly arguments?: readonly { name: string; description?: string; required?: boolean }[];
  get(args: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<{
    description?: string;
    messages: readonly { role: "user" | "assistant"; content: { type: "text"; text: string } }[];
  }>;
}

/** What `createMcpToolServer` serves and how it governs each call. */
export interface McpToolServerOptions {
  /** The tools to serve, read once when the server is created. Names must be unique. */
  readonly tools: readonly ToolDefinition[] | ToolRegistry;
  /** Resources to list and read, registered once at creation. URIs must be unique. */
  readonly resources?: readonly McpServedResource[];
  /** Prompts to list and get, registered once at creation. Prompt names and each prompt's argument names must be unique. */
  readonly prompts?: readonly McpServedPrompt[];
  /**
   * The server name reported to clients in `initialize`.
   *
   * @default "omega"
   */
  readonly name?: string;
  /**
   * The server version reported to clients in `initialize`.
   *
   * @default this Omega release
   */
  readonly version?: string;
  /** Text sent to clients in `initialize` as `instructions`, for example when to use these tools. */
  readonly instructions?: string;
  /**
   * Decides the calls of tools that need approval, like the runtime's `approveTool`, which can approve
   * with edited `arguments`. Without it, such tools are withheld: not listed, and a call to one is refused.
   */
  readonly approveTool?: ToolApprovalHandler;
  /**
   * Lowest tool risk (`low` < `medium` < `high` < `critical`) that needs approval, for tools whose
   * approval policy is `on-risk` or absent.
   *
   * @default "high"
   */
  readonly approvalRiskThreshold?: ToolRiskLevel;
  /**
   * What happens to a tool with no `annotations` at all, like the runtime's `unannotatedTools`.
   * `"allow"` serves it without asking. `"ask"` treats it as needing approval: withheld unless
   * `approveTool` is set, which then decides each of its calls.
   *
   * @default "allow"
   */
  readonly unannotatedTools?: "allow" | "ask";
  /** The longest one tool call may run, in milliseconds. A tool's own `annotations.timeoutMs` wins. No limit when absent. */
  readonly toolTimeoutMs?: number;
  /**
   * Called once with the original error when a request fails inside the server. The client is told only `Internal error.`;
   * read the cause here. An error thrown by this hook is ignored.
   */
  readonly onInternalError?: (error: unknown) => void;
  /** The sandbox tools receive as `context.sandbox`. When absent, a sandbox whose every operation throws. */
  readonly sandbox?: Sandbox;
  /** The store `context.remember` writes to. When absent, `remember` throws. */
  readonly memory?: MemoryStore;
}

/** A tool the server does not serve, and why. */
export interface McpWithheldTool {
  /** The tool's name. */
  readonly name: string;
  /** Why it is not served, such as the approval rule it falls under. */
  readonly reason: string;
}

/** An MCP server over a fixed set of Omega tools. Put it on a transport with `serveMcpStdio` or `serveMcpHttp`. */
export interface McpToolServer {
  /** The name reported in `initialize`. */
  readonly name: string;
  /** The version reported in `initialize`. */
  readonly version: string;
  /** The names of the tools clients can list and call, in registration order. */
  readonly tools: readonly string[];
  /** The tools that are registered but not served, with the reason for each. */
  readonly withheld: readonly McpWithheldTool[];
  /**
   * Answers one parsed JSON-RPC message, or a batch: resolves to the response, or `undefined` for a
   * notification. `signal` reaches tools as `context.signal` and resource/prompt callbacks directly. For a custom transport.
   * `sample` belongs to this connection and is supplied only after negotiating sampling; HTTP omits it.
   */
  handle(message: JsonValue, signal?: AbortSignal, sample?: McpSamplingHandler): Promise<JsonValue | undefined>;
}

/** What `mcpAgentTool` builds a tool from. */
export interface McpAgentToolOptions {
  /** The tool name clients call, such as `ask_support`. */
  readonly name: string;
  /** What the agent does, shown to the client's model so it knows when to call it. */
  readonly description: string;
  /**
   * Runs the agent once with the client's message, for example `(input, { signal }) =>
   * app.run(input, { signal })`. Its answer, or the `content` of the `RunOutput`, is the tool result.
   */
  readonly run: (input: string, options: { readonly signal?: AbortSignal }) => Promise<RunOutput | string> | RunOutput | string;
}

/** Protocol revisions the server implements, newest first. */
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

/**
 * Create an MCP server that serves `options.tools`. Each tool's name, description and `inputSchema`
 * are published as they are, with its `readOnly`, `destructive`, `idempotent` and `openWorld`
 * annotations as MCP hints. Every call is checked against the schema before the tool runs.
 * Optional `resources` and `prompts` add listing and read/get methods with the request's abort signal.
 *
 * A tool that needs approval (an `approval` policy of `always`, a `risk` at or above
 * `approvalRiskThreshold`, `destructive` with no policy, or no annotations when `unannotatedTools` is
 * `"ask"`, as in the runtime) is served only when `approveTool` is set, and then each call is sent to
 * it first. A tool that needs media results
 * (`annotations.resultMedia`) is not served. See `withheld` for what was left out. That rule, a call's `arguments` and an approval's edit count only what the tool, the request and the decision hold (or their class or base object), never `Object.prototype`.
 *
 * @throws Error when two tools share a name or a tool has no `inputSchema` object; TypeError when only a Proxy's traps answer a tool's `annotations` or an approval or `resultMedia` field of them.
 * @throws Error when resource URIs, prompt names or argument names within a prompt are duplicated.
 */
export function createMcpToolServer(options: McpToolServerOptions): McpToolServer {
  const registry = new ToolRegistry({
    validateInput: true,
    ...(options.toolTimeoutMs !== undefined ? { toolTimeoutMs: options.toolTimeoutMs } : {})
  });
  for (const tool of options.tools instanceof ToolRegistry ? options.tools.list() : options.tools) registry.register(tool);
  const name = options.name ?? "omega";
  const version = options.version ?? omegaVersion();
  const threshold = serverGateOption(options, "approvalRiskThreshold") ?? "high"; // the server's own options, by rule R (PPOLL-RUNTIME-OPTS-b)
  const unannotated = serverGateOption(options, "unannotatedTools") ?? "allow", approver = ownField(options, "approveTool"); // the server's own approver only: absent, a tool that needs approval is withheld
  const onInternalError = ownField(options, "onInternalError"); // an own hook only, never Object.prototype.onInternalError
  const sandbox = options.sandbox ?? new NoopSandbox();
  const agent: AgentSpec = { id: name, name, instructions: "", model: "none" };
  const sessionId = createId("mcp_session");

  const withheldReason = (tool: ToolDefinition): string | undefined => {
    if (resultMediaOf(tool)?.length) {
      return `Tool needs ${resultMediaOf(tool)!.join(", ")} results, which this server does not send.`;
    }
    const approval = approvalReason(tool, threshold, unannotated);
    return approval !== undefined && approver === undefined ? approval : undefined;
  };
  const all = registry.list();
  const served = all.filter((tool) => withheldReason(tool) === undefined);
  const resources = new Map<string, McpServedResource>();
  const prompts = new Map<string, McpServedPrompt>();
  for (const resource of ownMcpField(options, "resources") ?? []) {
    if (resources.has(resource.uri)) throw new Error(`Duplicate resource uri: ${resource.uri}`);
    resources.set(resource.uri, resource);
  }
  for (const prompt of ownMcpField(options, "prompts") ?? []) {
    if (prompts.has(prompt.name)) throw new Error(`Duplicate prompt name: ${prompt.name}`);
    const names = new Set<string>();
    for (const argument of ownMcpField(prompt, "arguments") ?? []) {
      if (names.has(argument.name)) throw new Error(`Duplicate argument ${argument.name} in prompt ${prompt.name}`);
      names.add(argument.name);
    }
    prompts.set(prompt.name, prompt);
  }
  const withheld = all.flatMap((tool) => {
    const reason = withheldReason(tool);
    return reason === undefined ? [] : [{ name: tool.name, reason }];
  });

  const runtimeContext = (signal?: AbortSignal, tool?: string, sample?: McpSamplingHandler): ToolExecutionContext => ({
    ...(sample === undefined ? {} : { mcpSample(this: ToolExecutionContext, request: McpSamplingRequest) { return sample(request, this.signal); } }),
    runId: createId("mcp_call"),
    traceId: createId("trace"),
    agent,
    sessionId,
    sandbox,
    remember: async (record) => {
      if (options.memory === undefined) throw new Error("This MCP server has no memory store: pass memory to createMcpToolServer.");
      const toStore = toolMemoryRecord(record, tool); // its tenancy ids as it declares them: one only a Proxy's traps answer is refused, naming the tool
      try {
        return await options.memory.put(toStore);
      } catch {
        // The store's own message may name a host path, SQL text or a record id, and a tool's error reaches the MCP client.
        throw new Error("The memory store could not save this record.");
      }
    },
    learn: async () => undefined,
    ...(signal !== undefined ? { signal } : {}), ...withNestedToolCallRunner((tool, args, sequence, context) => runNestedCall(options, registry, threshold, unannotated, tool, args, sequence, context))
  });

  async function callTool(id: string | number, params: JsonValue | undefined, signal?: AbortSignal, sample?: McpSamplingHandler): Promise<JsonObject> {
    if (!isObject(params) || typeof params.name !== "string") return fail(id, INVALID_PARAMS, "tools/call needs params.name.");
    const args = declaredField(params, "arguments") ?? {}; // the request's arguments, never Object.prototype's
    if (!isObject(args)) return fail(id, INVALID_PARAMS, "tools/call params.arguments must be an object.");
    const tool = registry.get(params.name);
    if (tool === undefined) return fail(id, INVALID_PARAMS, `Unknown tool: ${params.name}`);
    const withheldBecause = withheldReason(tool);
    if (withheldBecause !== undefined) {
      return toolError(id, resultMediaOf(tool)?.length
        ? `Tool ${tool.name} is not served: ${withheldBecause}`
        : `Tool ${tool.name} needs approval (${withheldBecause}), and an MCP client cannot answer Omega's approval prompt, ` +
          "so this server does not run it. The server can pass approveTool to decide such calls.");
    }
    const { callId: _clientCallId, ...others } = args; const input = takesGivenCallId(tool) ? args : others;
    const callId = `mcp_${String(id)}`;
    const invalid = registry.validateExecution(tool.name, inputOfCall(input, callId));
    if (invalid !== undefined) return toolError(id, invalid.error ?? `Invalid input for ${tool.name}.`);
    const context = runtimeContext(signal, params.name, sample);
    const reason = approvalReason(tool, threshold, unannotated);
    let approval: ToolApprovalDecision | undefined;
    if (reason !== undefined && approver !== undefined) {
      let decision;
      try {
        decision = await approver.call(options, {
          id: createId("approval"),
          toolName: tool.name,
          callId,
          arguments: structuredClone(input), // A copy, as in the runtime: a handler edits only by returning `arguments`.
          reason,
          ...(declaredRisk(tool) !== undefined ? { risk: declaredRisk(tool)! } : {}),
          ...(toolAnnotationsOf(tool) !== undefined ? { annotations: toolAnnotationsOf(tool)! } : {})
        }, context satisfies RuntimeContext);
      } catch (error) {
        return toolError(id, `Tool approval failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      // Approve with edits, by the runtime's rules (approval-arguments.ts): an edit that fails the schema refuses.
      approval = settleApprovalDecision(tool, input, decision).resolved;
      if (!approval.approved) return toolError(id, `Tool approval was refused${declaredField(approval, "reason") ? `: ${declaredField(approval, "reason")}` : "."}`);
    }
    const runArguments = editedArguments(approval) ?? input; // an approver's own edit, never Object.prototype.arguments
    const result = jsonToolResult(await registry.execute(tool.name, inputOfCall(runArguments, callId), context, { supportsResultMedia: () => false }));
    if (approval === undefined || editedArguments(approval) === undefined) return reply(id, mcpToolResult(result));
    // An edited call tells the client what ran, as the runtime tells the model: the envelope is the result.
    const output = result.ok ? result.content ?? null : { ok: false, error: result.error ?? `Tool ${result.name} failed.` };
    const ran = editedCallMessage(runArguments, output, declaredField(approval, "reason"));
    return reply(id, { content: [{ type: "text", text: JSON.stringify(ran) }], structuredContent: ran, isError: !result.ok });
  }

  async function dispatch(id: string | number, method: string, params: JsonValue | undefined, signal?: AbortSignal, sample?: McpSamplingHandler): Promise<JsonObject> {
    switch (method) {
      case "initialize": {
        const asked = isObject(params) ? params.protocolVersion : undefined;
        const protocolVersion = PROTOCOL_VERSIONS.find((supported) => supported === asked) ?? PROTOCOL_VERSIONS[0];
        return reply(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            ...(resources.size > 0 ? { resources: { listChanged: false } } : {}),
            ...(prompts.size > 0 ? { prompts: { listChanged: false } } : {})
          },
          serverInfo: { name, version },
          ...(options.instructions !== undefined ? { instructions: options.instructions } : {})
        });
      }
      case "ping":
        return reply(id, {});
      case "tools/list":
        return reply(id, { tools: served.map(describeTool) });
      case "tools/call":
        return callTool(id, params, signal, sample);
      case "resources/list":
        if (!resources.size) break;
        return reply(id, { resources: [...resources.values()].map((resource) => cleanObject({
          uri: resource.uri, name: resource.name,
          description: ownMcpField(resource, "description"), mimeType: ownMcpField(resource, "mimeType")
        })) });
      case "resources/read": {
        if (!resources.size) break;
        const uri = isObject(params) ? ownMcpField(params, "uri") : undefined;
        if (typeof uri !== "string") return fail(id, INVALID_PARAMS, "resources/read needs params.uri.");
        const resource = resources.get(uri);
        if (resource === undefined) return fail(id, -32002, `Resource not found: ${uri}`);
        try {
          const value: string | { text?: string; blob?: string } = await resource.read(signal);
          return reply(id, { contents: [cleanObject({
            uri, mimeType: ownMcpField(resource, "mimeType"),
            ...(typeof value === "string" ? { text: value } : { text: ownMcpField(value, "text"), blob: ownMcpField(value, "blob") })
          })] });
        } catch {
          return fail(id, INTERNAL_ERROR, "Resource read failed.");
        }
      }
      case "prompts/list":
        if (!prompts.size) break;
        return reply(id, { prompts: [...prompts.values()].map((prompt) => cleanObject({
          name: prompt.name, description: ownMcpField(prompt, "description"),
          arguments: ownMcpField(prompt, "arguments")?.map((argument) => cleanObject({
            name: argument.name, description: ownMcpField(argument, "description"), required: ownMcpField(argument, "required")
          }))
        })) });
      case "prompts/get": {
        if (!prompts.size) break;
        const promptName = isObject(params) ? ownMcpField(params, "name") : undefined;
        if (typeof promptName !== "string") return fail(id, INVALID_PARAMS, "prompts/get needs params.name.");
        const raw = isObject(params) ? ownMcpField(params, "arguments") : undefined;
        const input = raw === undefined ? {} : raw;
        if (!isObject(input)) return fail(id, INVALID_PARAMS, "prompts/get params.arguments must be an object of strings.");
        const args: Record<string, string> = Object.create(null) as Record<string, string>;
        for (const [key, value] of Object.entries(input)) {
          if (typeof value !== "string") return fail(id, INVALID_PARAMS, "prompts/get params.arguments must be an object of strings.");
          args[key] = value;
        }
        const prompt = prompts.get(promptName);
        if (prompt === undefined) return fail(id, INVALID_PARAMS, `Prompt not found: ${promptName}`);
        for (const argument of ownMcpField(prompt, "arguments") ?? []) {
          if (ownMcpField(argument, "required") && !Object.prototype.hasOwnProperty.call(args, argument.name)) {
            return fail(id, INVALID_PARAMS, `Missing required prompt argument: ${argument.name}`);
          }
        }
        try {
          const value = await prompt.get(args, signal);
          return reply(id, cleanObject({ description: ownMcpField(value, "description"), messages: [...value.messages] }));
        } catch {
          return fail(id, INTERNAL_ERROR, "Prompt get failed.");
        }
      }
    }
    return fail(id, METHOD_NOT_FOUND, `Method not found: ${method}`);
  }

  async function handleOne(message: JsonValue, signal?: AbortSignal, sample?: McpSamplingHandler): Promise<JsonObject | undefined> {
    if (!isObject(message) || message.jsonrpc !== "2.0") {
      return fail(isObject(message) ? requestId(message.id) : null, INVALID_REQUEST, "Invalid Request: expected a JSON-RPC 2.0 object.");
    }
    const hasId = Object.prototype.hasOwnProperty.call(message, "id");
    if (typeof message.method !== "string") {
      // Client responses are matched by the connection's transport, not by the stateless dispatcher.
      if (hasId && (Object.prototype.hasOwnProperty.call(message, "result") || Object.prototype.hasOwnProperty.call(message, "error"))) return undefined;
      return fail(hasId ? requestId(message.id) : null, INVALID_REQUEST, "Invalid Request: no method.");
    }
    if (!hasId) return undefined; // a notification is never answered
    const id = requestId(message.id);
    if (id === null) return fail(null, INVALID_REQUEST, "Invalid Request: id must be a string or a number.");
    try {
      return await dispatch(id, message.method, message.params, signal, sample);
    } catch (error) {
      // The client sees a fixed message; the original error goes to the server-side hook only.
      if (typeof onInternalError === "function") {
        try { onInternalError.call(options, error); } catch { /* a log sink that fails never changes the reply */ }
      }
      return fail(id, INTERNAL_ERROR, "Internal error.");
    }
  }

  return {
    name,
    version,
    tools: served.map((tool) => tool.name),
    withheld,
    async handle(message, signal, sample) {
      if (!Array.isArray(message)) return handleOne(message, signal, sample);
      if (message.length === 0) return fail(null, INVALID_REQUEST, "Invalid Request: empty batch.");
      const replies = (await Promise.all(message.map((entry) => handleOne(entry, signal, sample)))).filter((entry) => entry !== undefined);
      return replies.length > 0 ? replies : undefined;
    }
  };
}

/**
 * Wrap an agent as one tool, so an MCP server can offer the whole agent to a client. The tool takes
 * `{ input: string }`, runs `options.run`, and returns the answer as text. The agent's own tools stay
 * governed by the runtime that runs it. The tool is `medium` risk, open-world and not destructive: it
 * spends model calls, and at the default threshold it is served without approval.
 */
export function mcpAgentTool(options: McpAgentToolOptions): ToolDefinition<{ input: string }, string> {
  return {
    name: options.name,
    description: options.description,
    inputSchema: {
      type: "object",
      properties: { input: { type: "string", description: "The message for the agent." } },
      required: ["input"],
      additionalProperties: false
    },
    annotations: { readOnly: false, destructive: false, openWorld: true, risk: "medium" },
    async execute({ input }, context) {
      const output = await options.run(input, context.signal !== undefined ? { signal: context.signal } : {});
      return typeof output === "string" ? output : contentText(output.content);
    }
  };
}

/**
 * The runtime's approval rule (runtime.ts `toolApprovalReason`); mcp-server-approval-parity.test.ts keeps
 * them in step. The runtime's `approvalRequired` hook has no counterpart here.
 */
function approvalReason(tool: ToolDefinition, threshold: ToolRiskLevel, unannotatedTools: "allow" | "ask"): string | undefined {
  const annotations = toolAnnotationsOf(tool); // the tool's (its own, its class's or its base's), never Object.prototype's
  if (!annotations) return unannotatedTools === "ask" ? "Tool has no annotations, and unannotatedTools is \"ask\"." : undefined;
  const policy = annotationField(annotations, "approval"), mode = (): unknown => (policy == null ? undefined : policyField(policy, "mode")), reason = (): string | undefined => (policy == null ? undefined : policyField(policy, "reason"));
  if (mode() === "never") return undefined;
  if (mode() === "always") return reason() ?? "Tool policy requires approval for every call.";
  const risky = annotationField(annotations, "risk") !== undefined && RISK_RANK[annotationField(annotations, "risk")!] >= RISK_RANK[threshold];
  if (mode() === "on-risk" && risky) return reason() ?? `Tool risk is ${annotationField(annotations, "risk")}; approval threshold is ${threshold}.`;
  if (!policy && (annotationField(annotations, "destructive") || risky)) {
    return annotationField(annotations, "destructive")
      ? "Tool is marked destructive and requires approval."
      : `Tool risk is ${annotationField(annotations, "risk")}; approval threshold is ${threshold}.`;
  }
  return undefined;
}

const RISK_RANK: Record<ToolRiskLevel, number> = { low: 0, medium: 1, high: 2, critical: 3 };

function describeTool(tool: ToolDefinition): JsonObject {
  const annotations = handedOn(toolAnnotationsRead(tool)); // what the tool declares, never Object.prototype's (PPOLL-ANNOT)
  const hints = cleanObject({
    readOnlyHint: declaredHint(annotations, "readOnly"),
    destructiveHint: declaredHint(annotations, "destructive"),
    idempotentHint: declaredHint(annotations, "idempotent"),
    openWorldHint: declaredHint(annotations, "openWorld")
  });
  return cleanObject({
    name: tool.name,
    title: declaredHint(annotations, "title"),
    description: tool.description,
    // MCP requires an object schema; a tool written with only `properties` is one already.
    inputSchema: tool.inputSchema.type === undefined ? { type: "object", ...tool.inputSchema } : tool.inputSchema,
    annotations: Object.keys(hints).length > 0 ? hints : undefined
  });
}

/** A result as MCP content: text always, and the object itself as `structuredContent` when it is one. */
function mcpToolResult(result: ToolResult): JsonObject {
  if (!result.ok) return { content: [{ type: "text", text: result.error ?? `Tool ${result.name} failed.` }], isError: true };
  const text = typeof result.content === "string" ? result.content : JSON.stringify(result.content ?? null);
  return {
    content: [{ type: "text", text }],
    ...(isObject(result.content) ? { structuredContent: result.content } : {}),
    isError: false
  };
}

function toolError(id: string | number, text: string): JsonObject {
  return reply(id, { content: [{ type: "text", text }], isError: true });
}

function reply(id: string | number, result: JsonObject): JsonObject {
  return { jsonrpc: "2.0", id, result };
}

function fail(id: string | number | null, code: number, message: string): JsonObject {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function requestId(value: JsonValue | undefined): string | number | null {
  return typeof value === "string" || typeof value === "number" ? value : null;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read only this object's fields, never inherited request parameters or optional metadata. */
function ownMcpField<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined {
  return Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined;
}

function cleanObject(value: Record<string, JsonValue | undefined>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as JsonObject;
}

/**
 * The server's runner for a call one served tool makes to another (a composite's step): the checks of a client's
 * own call, under the inner tool's name and arguments. Its input is checked against the tool's schema, it is
 * approved by the server's rule and `approveTool` (with no `approveTool`, a call that needs approval is refused),
 * and it runs with the server's `toolTimeoutMs`.
 */
async function runNestedCall(
  options: McpToolServerOptions,
  registry: ToolRegistry,
  threshold: ToolRiskLevel,
  unannotated: "allow" | "ask",
  tool: ToolDefinition,
  args: JsonObject,
  sequence: number,
  context: ToolExecutionContext
): Promise<NestedToolCallOutcome> {
  const nestedRegistry = nestedCallRegistry(registry, tool);
  const invalid = nestedRegistry.validateExecution(tool.name, inputOfCall(args, `${context.runId}.${sequence}`));
  if (invalid !== undefined) return { ok: false, refused: true, error: invalid.error ?? `Invalid input for ${tool.name}.` };
  const approval = await approveNestedCall(options, threshold, unannotated, tool, args, sequence, context);
  if (!approval.approved) return { ok: false, refused: true, error: approvalRefusal(declaredField(approval, "reason")) }; // a refusal's own reason, never Object.prototype.reason
  const result = await nestedRegistry.execute(
    tool.name,
    inputOfCall(declaredField(approval, "arguments") ?? args, `${context.runId}.${sequence}`), // an approver's own edit, never Object.prototype.arguments
    context,
    { supportsResultMedia: () => false, ...(options.toolTimeoutMs !== undefined ? { timeoutMs: options.toolTimeoutMs } : {}) }
  );
  return nestedResultOutcome(result, context);
}

/** The server's approval of an inner call: the rule and the `approveTool` of a client's own call. */
async function approveNestedCall(
  options: McpToolServerOptions,
  threshold: ToolRiskLevel,
  unannotated: "allow" | "ask",
  tool: ToolDefinition,
  args: JsonObject,
  sequence: number,
  context: ToolExecutionContext
): Promise<ToolApprovalDecision> {
  const reason = approvalReason(tool, threshold, unannotated);
  if (reason === undefined) return { approved: true, reason: "Approval not required." };
  if (options.approveTool === undefined) {
    return { approved: false, reason: `Tool ${tool.name} needs approval (${reason}), and this server has no approveTool handler.` };
  }
  const decision = await options.approveTool({
    id: createId("approval"),
    toolName: tool.name,
    callId: `${context.runId}.${sequence}`,
    arguments: structuredClone(args),
    reason,
    ...(declaredField(tool, "annotations") != null && declaredField(declaredField(tool, "annotations")!, "risk") !== undefined ? { risk: declaredField(declaredField(tool, "annotations")!, "risk")! } : {}), // the step's own risk and annotations (its own, its class's or its base's), never Object.prototype's
    ...(declaredField(tool, "annotations") !== undefined ? { annotations: declaredField(tool, "annotations")! } : {})
  }, context satisfies RuntimeContext);
  return settleApprovalDecision(tool, args, decision).resolved;
}

// Reads that never take a field from Object.prototype (PPOLL-RUNTIME). At the end so that no line above it moves (the docs cite this file by line number).
import { declaredField, restrictingField } from "./declared-field.js";
/** A tool's `resultMedia` and `risk`, as the tool or its class declares its annotations, never `Object.prototype`'s. */
function resultMediaOf(tool: ToolDefinition): readonly string[] | undefined { const annotations = toolAnnotationsOf(tool); return annotations == null ? undefined : annotationField(annotations, "resultMedia"); }
function declaredRisk(tool: ToolDefinition): ToolRiskLevel | undefined { const annotations = toolAnnotationsOf(tool); return annotations == null ? undefined : annotationField(annotations, "risk"); }
/** An approver's edited arguments: what the settled decision holds itself (approval-arguments.ts), never `Object.prototype.arguments`. */
function editedArguments(approval: ToolApprovalDecision | undefined): JsonObject | undefined { return approval === undefined ? undefined : restrictingField(approval, "arguments", "The settled approval decision"); }
/**
 * A hint or the title of a tool's annotations as the tool declares it (tool-annotation-reads.ts), never Object.prototype's;
 * left out when a Proxy could answer it from Object.prototype (PPOLL-ANNOT).
 */
function declaredHint<K extends keyof ToolAnnotations>(annotations: ToolAnnotations | undefined, key: K): ToolAnnotations[K] | undefined { return annotations == null ? undefined : handedOn(annotationRead(annotations, key) as ToolAnnotations[K] | undefined | Undetermined); }
import type { ToolAnnotations } from "./types.js";
import { annotationRead, handedOn, toolAnnotationsRead, type Undetermined } from "./tool-annotation-reads.js";
// Lead ruling 192 (PPOLL-DECLARED): whether a call needs approval, and the arguments an approver edits, read by its rule R
// (declared-field.ts restrictingField): a field only a Proxy's get trap answers is refused, never read as absent.
/** A tool's annotations, by rule R. */
function toolAnnotationsOf(tool: ToolDefinition): ToolDefinition["annotations"] { const name = toolNameOf(tool); return readFromTool(restrictingField(tool, "annotations", "The tool definition", name), name); }
/** A field of a tool's annotations that decides whether a call needs approval or is served (`approval`, `risk`, `destructive`, `resultMedia`), by rule R. */
function annotationField<K extends keyof NonNullable<ToolDefinition["annotations"]>>(annotations: NonNullable<ToolDefinition["annotations"]>, key: K): NonNullable<ToolDefinition["annotations"]>[K] | undefined { const name = toolReadFrom(annotations); return readFromTool(restrictingField(annotations, key, "The tool's annotations object", name), name); }
/** A field of a tool's approval policy (`mode`, `reason`), by rule R. */
function policyField<K extends "mode" | "reason">(policy: NonNullable<NonNullable<ToolDefinition["annotations"]>["approval"]>, key: K): NonNullable<NonNullable<ToolDefinition["annotations"]>["approval"]>[K] | undefined { return restrictingField(policy, key, "The tool's approval policy", toolReadFrom(policy)); }
// Lead ruling 318 (PPOLL-DECLARED-c, Q1): a rule-R refusal of a tool's annotations or approval policy names the tool, as
// the runtime's does (runtime.ts `readFromTool`), without a change to the lines that read them (the docs cite them).
import { refusalToolName } from "./registered-tool-name.js";
/** The tool each annotations object and approval policy above was read from; read back in the same synchronous step. */
const toolOfReadValue = new WeakMap<object, string>();
/**
 * `value`, recorded as read from the tool named `tool` when it is an object (an annotations object or an approval
 * policy). With no `tool` (a definition that holds no own `name` and is registered under no single name) the record is
 * cleared, so an object that tools share never names another tool read from it before.
 */
function readFromTool<T>(value: T, tool: string | undefined): T {
  if (typeof value === "object" && value !== null) {
    if (tool !== undefined) toolOfReadValue.set(value, tool);
    else toolOfReadValue.delete(value);
  }
  return value;
}
/** The name of the tool `value` was read from, or `undefined`. */
function toolReadFrom(value: object): string | undefined { return toolOfReadValue.get(value); }
/** The tool a refusal names: its own `name`, else the one name it is registered under, as `registry.get(params.name)` finds it (registered-tool-name.ts, lead ruling 365 (4)). */
function toolNameOf(tool: ToolDefinition): string | undefined { return refusalToolName(tool); }
// Lead ruling 318 (PPOLL-DECLARED-c, Q3 and Q1): the record a served tool hands context.remember keeps the tenancy ids it
// declares, as in the runtime: one only a Proxy's traps answer is refused, naming the tool, whatever the store.
import { toolMemoryRecord } from "./tool-memory-record.js";
// PPOLL-RUNTIME-OPTS-b: the server's approval options read as the caller's options hold them,
// themselves or through their own class or base object, never `Object.prototype`'s, as the runtime reads its own.
import { ownField } from "./own-fields.js";
/**
 * `approvalRiskThreshold` or `unannotatedTools` of the server's options, by rule R (declared-field.ts
 * `restrictingField`): absent, the threshold is `high` and a tool with no annotations is served unasked, so absent can
 * widen, and one only a Proxy's traps answer throws a `TypeError` naming "The MCP tool server options". `approveTool` is
 * read with `ownField`: absent, a tool that needs approval is withheld, so absent only narrows. Before,
 * `Object.prototype.approvalRiskThreshold = "critical"`, which a JSON merge can write, served a high-risk tool and ran
 * its calls unasked, and an `Object.prototype.approveTool` served and approved every tool that needs approval.
 */
function serverGateOption<K extends "approvalRiskThreshold" | "unannotatedTools">(options: McpToolServerOptions, key: K): McpToolServerOptions[K] | undefined {
  return restrictingField(options, key, "The MCP tool server options");
}
import { jsonToolResult } from "./tool-result-json.js";
import { inputOfCall, takesGivenCallId } from "./given-call-id.js";

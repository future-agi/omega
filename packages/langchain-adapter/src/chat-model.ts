import { randomUUID } from "node:crypto";
import type { JsonObject, ModelProvider, ModelRequest, ToolCall } from "@omega/core";

/** Structural chat-model contract; no LangChain import or installation is required. */
export interface LangChainChatModelLike {
  /** Invoke a conversation using message-like objects and the caller's cancellation signal. */
  invoke(
    messages: Array<{
      role: ModelRequest["messages"][number]["role"];
      content: string | { type: string; [key: string]: unknown }[];
      tool_call_id?: string;
      tool_calls?: { id: string; name: string; args: Record<string, unknown> }[];
    }>,
    options?: { signal?: AbortSignal | undefined; tools?: unknown[]; tool_choice?: unknown }
  ): Promise<{
    content: string | unknown[];
    tool_calls?: { id?: string; name: string; args: Record<string, unknown> }[];
    /** Calls whose arguments LangChain could not parse; it reports them here instead of in `tool_calls`. */
    invalid_tool_calls?: { id?: string; name?: string; args?: string }[];
    usage_metadata?: { input_tokens?: number; output_tokens?: number };
  }>;
  /** Return a runnable with the supplied function-tool schemas bound to it. */
  bindTools?(tools: unknown[]): LangChainChatModelLike;
}

/** Provider identity and declarations for a wrapped LangChain chat model. */
export interface LangChainChatModelOptions {
  /** Unique provider id selected by an Omega agent's model field. */
  id: string;
  /** Accepted modalities; defaults to text. Content parts are not vendor-translated. */
  supports?: ModelProvider["supports"];
  /** Billing declaration; defaults to paid unless explicitly overridden. */
  billing?: ModelProvider["billing"];
}

type ChatModelResponse = Awaited<ReturnType<LangChainChatModelLike["invoke"]>>;

/** Stands in for a malformed call's missing name: a later request replays the call, and a name may not be empty there. */
const UNNAMED_TOOL_CALL = "unnamed_tool_call";

/**
 * The response's tool calls, malformed ones included. A malformed call carries `argumentsError`, so the runtime
 * refuses it and asks the model to send it again. LangChain's own `error` text quotes the raw arguments, so
 * neither it nor they are passed on. LangChain keeps the two lists apart, so malformed calls come last.
 */
function toolCallsOf(response: ChatModelResponse): ToolCall[] | undefined {
  const invalid = response.invalid_tool_calls ?? [];
  if (response.tool_calls === undefined && invalid.length === 0) return undefined;
  const calls: ToolCall[] = (response.tool_calls ?? []).map((call) => ({
    id: call.id ?? randomUUID(), name: call.name, arguments: call.args as JsonObject
  }));
  const ids = new Set(calls.map((call) => call.id));
  for (const call of invalid) {
    // Results are matched to calls by id, so a missing or repeated one gets its own.
    const id = call.id && !ids.has(call.id) ? call.id : randomUUID();
    ids.add(id);
    calls.push({
      id, name: call.name || UNNAMED_TOOL_CALL, arguments: {},
      argumentsError: `arguments could not be parsed as a JSON object (${call.args?.length ?? 0} characters)`
    });
  }
  return calls;
}

/** Wrap a chat model as an Omega provider, preserving invocation and tool-binding errors. */
export function fromLangChainChatModel(
  model: LangChainChatModelLike, options: LangChainChatModelOptions
): ModelProvider {
  return {
    id: options.id, supports: options.supports ?? ["text"], billing: options.billing ?? "paid",
    async generate(request) {
      const tools = request.tools.map(({ name, description, inputSchema }) => ({
        type: "function", function: { name, description, parameters: inputSchema }
      }));
      const bound = tools.length > 0 && model.bindTools ? model.bindTools(tools) : model;
      const messages = request.messages.map(({ role, content, toolCallId, name, toolCalls }) => ({
        role, content: typeof content === "string" ? content : content.map((part) => ({ ...part })),
        ...(role === "tool" && (toolCallId ?? name) !== undefined ? { tool_call_id: (toolCallId ?? name)! } : {}),
        ...(toolCalls === undefined ? {} : { tool_calls: toolCalls.map((call) => ({
          id: call.id, name: call.name, args: call.arguments
        })) })
      }));
      const response = await bound.invoke(messages, {
        signal: request.signal,
        ...(request.toolChoice === undefined ? {} : { tool_choice: request.toolChoice }),
        ...(tools.length > 0 && !model.bindTools ? { tools } : {})
      });
      const content = typeof response.content === "string" ? response.content : response.content.flatMap((part) => {
        if (part !== null && typeof part === "object" && "type" in part && part.type === "text" &&
          "text" in part && typeof part.text === "string") return [part.text];
        return [];
      }).join("");
      const toolCalls = toolCallsOf(response);
      return {
        content,
        ...(toolCalls === undefined ? {} : { toolCalls }),
        ...(response.usage_metadata === undefined ? {} : { usage: {
          ...(response.usage_metadata.input_tokens === undefined ? {} : { inputTokens: response.usage_metadata.input_tokens }),
          ...(response.usage_metadata.output_tokens === undefined ? {} : { outputTokens: response.usage_metadata.output_tokens })
        } })
      };
    }
  };
}

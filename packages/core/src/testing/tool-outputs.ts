/**
 * Read the tool results a model request carries, for scripted turns that answer from what the tools
 * returned (`(request) => ({ content: \`sum=${lastToolOutputs(request)[0].output.sum}\` })`).
 */
import type { ModelRequest } from "../types.js";

/** One tool result the model was shown. */
export interface ToolOutput<T = any> {
  /** The name of the tool that answered, when the message carries it. */
  readonly name: string | undefined;
  /** The id of the tool call this result answers. */
  readonly callId: string | undefined;
  /** The parsed JSON the runtime sent (a rejected call arrives as `{ ok: false, error }`), or the raw string when it is not JSON. */
  readonly output: T;
}

/** Every tool result in the request, oldest first. */
export function toolOutputs<T = any>(request: Pick<ModelRequest, "messages">): ToolOutput<T>[] {
  return request.messages
    .filter((message) => message.role === "tool")
    .map((message) => ({ name: message.name, callId: message.toolCallId, output: parseMaybeJson(message.content) as T }));
}

/** Only the tool results that answered the model's most recent tool calls: those after the last assistant message. */
export function lastToolOutputs<T = any>(request: Pick<ModelRequest, "messages">): ToolOutput<T>[] {
  const lastAssistant = request.messages.map((message) => message.role).lastIndexOf("assistant");
  return toolOutputs<T>({ messages: request.messages.slice(lastAssistant + 1) });
}

function parseMaybeJson(content: unknown): unknown {
  if (typeof content !== "string") return content;
  try {
    return JSON.parse(content);
  } catch {
    return content;
  }
}

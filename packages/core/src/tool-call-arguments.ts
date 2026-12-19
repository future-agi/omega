// A tool call's arguments as the JSON object a tool takes, read from what the provider returned: one concern,
// with no import beyond types, so every provider adapter can use it without an import cycle.

import type { JsonObject } from "./types.js";

const CONTROL_PROTOCOL_MARKERS = [
  "<|im_start|>", "<|im_end|>", "<|start_header_id|>", "<|end_header_id|>", "<|eot_id|>", "<|eom_id|>",
  "<|assistant|>", "<|user|>", "<|system|>", "<|tool|>", "<|start|>", "<|end|>", "<|channel|>",
  "<|message|>", "<|recipient|>", "<|call|>", "<|return|>", "<|python_tag|>", "<|constrain|>",
  "<|begin_of_text|>", "<|end_of_text|>", "<|endoftext|>", "<|tool_call|>", "<|tool_calls|>",
  "<|start_of_tool_call|>", "<|end_of_tool_call|>", "<|start_of_function_call|>", "<|end_of_function_call|>",
  "[INST]", "[/INST]", "<<SYS>>", "<</SYS>>", "[TOOL_CALL]", "[/TOOL_CALL]", "[TOOL_CALLS]", "[/TOOL_CALLS]", "[AVAILABLE_TOOLS]", "[/AVAILABLE_TOOLS]",
  "<tool_call>", "</tool_call>", "<function_call>", "</function_call>", "</function>",
  "<|START_OF_TURN_TOKEN|>", "<|END_OF_TURN_TOKEN|>", "<|CHATBOT_TOKEN|>", "<|USER_TOKEN|>", "<|SYSTEM_TOKEN|>",
  "<|START_OF_FUNCTION_CALL|>", "<|END_OF_FUNCTION_CALL|>", "<start_of_turn>", "<end_of_turn>",
  "<start_of_function_call>", "<end_of_function_call>", "<｜tool▁calls▁begin｜>", "<｜tool▁calls▁end｜>",
  "<｜tool▁call▁begin｜>", "<｜tool▁call▁argument▁begin｜>", "<｜tool▁call▁argument▁end｜>", "<｜tool▁call▁end｜>"
] as const;

const FUNCTION_MARKER = /<function=[^>\r\n]{1,128}>/u;
const CONTROL_PROTOCOL_ARGUMENTS_ERROR =
  "arguments contain chat-template or tool-protocol control text; re-send the call without protocol markers";

function containsControlProtocolMarker(value: unknown, seen = new Set<object>()): boolean {
  if (typeof value === "string") {
    return CONTROL_PROTOCOL_MARKERS.some((marker) => value.includes(marker)) || FUNCTION_MARKER.test(value);
  }
  if (value === null || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  return (Array.isArray(value) ? value : Object.values(value)).some((child) => containsControlProtocolMarker(child, seen));
}

function safeArguments(value: JsonObject): { arguments: JsonObject; argumentsError?: string } {
  return containsControlProtocolMarker(value)
    ? { arguments: {}, argumentsError: CONTROL_PROTOCOL_ARGUMENTS_ERROR }
    : { arguments: value };
}

/**
 * A tool call's arguments as a JSON object, plus `argumentsError` when the provider sent text that is not
 * one or when an otherwise-valid object contains leaked chat-template/tool-protocol text. An object
 * (Ollama's native API sends one) is kept as it is when it is safe. Empty or whitespace-only text means no
 * arguments and is not an error. The runtime answers a call that carries `argumentsError` with a tool error
 * naming the problem, so the model can re-issue the call; running the tool with `{}` instead used to surface
 * as a misleading "missing field" denial, or ran the tool on its defaults.
 */
export function toolCallArguments(value: unknown): { arguments: JsonObject; argumentsError?: string } {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return safeArguments(value as JsonObject);
  }
  if (typeof value !== "string" || value.trim() === "") {
    return { arguments: {} };
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return safeArguments(parsed as JsonObject);
    }
    return { arguments: {}, argumentsError: `arguments must be a JSON object, got ${Array.isArray(parsed) ? "an array" : typeof parsed}` };
  } catch (error) {
    return { arguments: {}, argumentsError: `arguments are not valid JSON (${(error as Error).message}; ${value.length} characters)` };
  }
}

/**
 * Tool history written out as text, shared by the Chat Completions provider (`toolChoiceNoneAsText`) and the
 * Groq tool_choice none recovery. Its own module so neither imports the other through models.ts.
 */
import { maskModelRequestForProvider, carryProviderRequestMask, composeProviderText, joinProviderText, providerExcludedText } from "./provider-secret-mask.js"; import type { Message, ModelRequest } from "./types.js";

/**
 * The request with its tool calls and tool results written out as text, for an endpoint that cannot answer
 * after a tool loop without tools (see `ChatCompletionsCompatibleOptions.toolChoiceNoneAsText` in models.ts). Each
 * run of tool results becomes one user message placed where the run was; an assistant message keeps its text. A reminder
 * can follow in that message, so a `<system-reminder` tag of a tool's own is written as `\u003csystem-reminder` there.
 */
export function foldToolHistoryIntoText(request: ModelRequest): ModelRequest { request = maskModelRequestForProvider(request);
  const calls = new Map<string, { name: string; args: string }>();
  const messages: Message[] = [];
  let results: ReturnType<typeof joinProviderText>[] = [];
  const flush = (): void => {
    if (results.length === 0) return;
    messages.push(deriveProviderTextMessage(request, { role: "user", content: "" }, ["Results of the tool calls you made:\n", joinProviderText(results, "\n")]));
    results = [];
  };
  for (const message of request.messages) {
    if (message.role === "tool") {
      const call = (message.toolCallId !== undefined ? calls.get(message.toolCallId) : undefined) ?? { name: message.name ?? "tool", args: "" };
      const text = composeProviderText(message, typeof message.content === "string" ? [message.content] : message.content.map((part) => part.type === "text" ? part.text : ""));
      results.push(joinProviderText(["- ", providerExcludedText(call.name), "(", providerExcludedText(call.args), ") returned ", toolResultWithoutReminderTags(text)], ""));
      continue;
    }
    flush();
    if (message.role === "assistant" && message.toolCalls !== undefined && message.toolCalls.length > 0) {
      for (const call of message.toolCalls) calls.set(call.id, { name: call.name, args: JSON.stringify(call.arguments ?? {}) });
      const { toolCalls: _toolCalls, ...rest } = message;
      const text = typeof rest.content === "string" ? rest.content : "";
      if (text.trim() !== "" || typeof rest.content !== "string") messages.push(rest);
      continue;
    }
    messages.push(message);
  }
  flush();
  const { toolChoice: _toolChoice, ...base } = request;
  return carryProviderRequestMask(request, { ...base, tools: [], messages });
}

// Imported last to keep the original source line positions. No import is read during module evaluation.
import { deriveProviderTextMessage } from "./provider-secret-mask.js"; import { toolResultWithoutReminderTags } from "./run-turn-context.js";

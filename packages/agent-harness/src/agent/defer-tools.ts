// Deferred loading of the harness's rarely-used built-in tools — one concern: which tool definitions are marked
// `deferLoading: true` when a profile asks for `toolLoading: "deferred"`.
//
// The mechanism is core's, not new: `ToolDefinition.deferLoading` is read by the providers that search tools (Anthropic
// Messages on the models that support tool search; OpenAI Responses with `toolSearch`), which leave a deferred tool's
// definition out of the prompt and load it when the model's tool search finds it. A provider without tool search sends
// the tool as a plain tool. Calling a deferred tool works as for any other: the registry still holds it.
//
// The list is by name and generic: it names built-in tools that a coding or shell loop seldom needs, not any task.

import { carryProviderRequestMask, keepInternalCallsOnGenerate, modelRouteTakesServerTools, type Message, type ModelProvider, type ModelRequest, type ModelToolSchema, type ToolDefinition } from "@omega/core";

/**
 * Built-in tools that are deferred: extract_spreadsheet (personal-tools.ts:802), extract_pdf (personal-tools.ts:719),
 * file_move (personal-tools.ts:1144) and file_delete (personal-tools.ts:1083). The web tools (`web_search`, `fetch_url`)
 * stay loaded, as do the core loop (shell, terminal_exec, file_read, file_write, file_list, edit_file, grep, find_files)
 * and `tool_search`.
 */
export const DEFERRED_BUILT_IN_TOOLS: readonly string[] = Object.freeze([
  "extract_spreadsheet",
  "extract_pdf",
  "file_move",
  "file_delete"
]);

/**
 * The tools with the rarely-used built-ins marked `deferLoading: true`. A tool the host injected (`hostSuppliedNames`)
 * is left as it is, even when it shares a built-in's name, and so is every tool outside {@link DEFERRED_BUILT_IN_TOOLS}.
 * Pure: the input tools are not changed.
 */
export function deferRarelyUsedTools(tools: readonly ToolDefinition[], hostSuppliedNames: readonly string[] = []): ToolDefinition[] {
  const deferred = new Set(DEFERRED_BUILT_IN_TOOLS);
  const hosted = new Set(hostSuppliedNames);
  return tools.map((tool) => (deferred.has(tool.name) && !hosted.has(tool.name) ? { ...tool, deferLoading: true } : tool));
}

/** The custom tool the model searches with; core's `tool_search`. */
const SEARCH_TOOL = "tool_search";

/** The tool names a `tool_search` result row lists, or none when the content is not that result. */
function searchResultNames(content: Message["content"]): string[] {
  const text = typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "")).join("");
  try {
    const parsed: unknown = JSON.parse(text);
    const rows = typeof parsed === "object" && parsed !== null ? (parsed as { results?: unknown }).results : undefined;
    return Array.isArray(rows) ? rows.flatMap((row) => (typeof row === "object" && row !== null && typeof (row as { name?: unknown }).name === "string" ? [(row as { name: string }).name] : [])) : [];
  } catch {
    return [];
  }
}

/**
 * The deferred tools the run has found so far, in the order it found them: every name a `tool_search` result listed, and
 * every deferred tool the model has called. Read from the messages, so the set only grows as the conversation does.
 */
function foundTools(messages: readonly Message[], deferred: ReadonlySet<string>): string[] {
  const found: string[] = [];
  const searchCalls = new Set<string>();
  const add = (name: string): void => {
    if (deferred.has(name) && !found.includes(name)) found.push(name);
  };
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) {
      if (call.name === SEARCH_TOOL) searchCalls.add(call.id);
      else add(call.name);
    }
    if (message.role === "tool" && message.toolCallId !== undefined && searchCalls.has(message.toolCallId)) {
      for (const name of searchResultNames(message.content)) add(name);
    }
  }
  return found;
}

/**
 * A client-side tool search for a route that refuses server tools (the H2H relay) and for Chat Completions: the deferred
 * tools are left out of `tools` until the model finds them with `tool_search`. The base tools keep their order and the
 * tools found are appended after them in the order found, as plain tools, so each request's tool prefix extends the last
 * one's. `tool_search`'s description names the deferred tools, the same text on every request. A request with no
 * `tool_search` tool is returned as it was: there would be no way to find a tool left out.
 */
function withClientSearch(request: ModelRequest): ModelRequest {
  const tools = request.tools ?? [];
  const search = tools.find((tool) => tool.name === SEARCH_TOOL);
  if (search === undefined) return request;
  const deferred = tools.filter((tool) => tool.deferLoading === true);
  const names = new Set(deferred.map((tool) => tool.name));
  const found = foundTools(request.messages, names);
  const strip = (tool: ModelToolSchema): ModelToolSchema => {
    const { deferLoading: _defer, ...plain } = tool as ModelToolSchema & { deferLoading?: boolean };
    return plain;
  };
  const note = ` Tools not loaded until you search for them: ${deferred.map((tool) => tool.name).join(", ")}. Search by capability, or by the tool's name, to load one.`;
  const base = tools.filter((tool) => tool.deferLoading !== true).map((tool) => (tool === search ? { ...tool, description: `${tool.description ?? ""}${note}` } : tool));
  const loaded = found.map((name) => strip(deferred.find((tool) => tool.name === name)!));
  return carryProviderRequestMask(request, { ...request, tools: [...base, ...loaded] });
}

/**
 * The provider with tool search for the main loop's requests that carry a deferred tool. On a route that takes server
 * tools (Anthropic's API, or a route trusted like it, as the provider says with `modelRouteTakesServerTools`) the request
 * asks for the server search, which core honours only on a model that supports it. On every other route (the H2H kit's
 * relay slot, Chat Completions, a provider that does not say) the harness searches on its own side, see `withClientSearch`.
 * A request with no deferred tool is sent as it was. Only the main loop's requests (the agent's own id) are edited.
 */
export function withToolSearchRequests(provider: ModelProvider, agentId: string): ModelProvider {
  const serverRoute = modelRouteTakesServerTools(provider);
  const ask = (request: ModelRequest): ModelRequest => {
    if (request.agent.id !== agentId || !(request.tools ?? []).some((tool) => tool.deferLoading === true)) return request;
    if (serverRoute) return Object.hasOwn(request, "toolSearch") ? request : carryProviderRequestMask(request, { ...request, toolSearch: "regex" });
    return withClientSearch(request);
  };
  return keepInternalCallsOnGenerate(provider, Object.create(provider, {
    generate: { value: (request: ModelRequest) => provider.generate(ask(request)) },
    ...(provider.stream !== undefined ? { stream: { value: (request: ModelRequest) => provider.stream!(ask(request)) } } : {})
  }) as ModelProvider);
}

/**
 * W1-08 — `/mcp enable|disable` made real. One concern: the pure logic behind the live MCP server
 * toggle — which live tools belong to a server (the bridge prefixes every imported tool
 * `${server}_`, normalized by core), the in-place unload from the live tool array, the
 * `tool_search` index rebuild so search never advertises an unloaded tool, and the honest receipt
 * copy. The live-controller seam calls these against its live state; App.tsx stays a thin shell
 * (`tuiMcpToggleOf` narrows the controller method back out, mirroring `tuiTurnQueueOf`). Config is
 * KEPT on disable — nothing here ever removes a server entry or guides toward `omega mcp remove`.
 */
import { createToolSearchTool, type ToolDefinition } from "@omega/core";
import { isToolOfMcpServer, markMcpServerDisabledLive, mcpServerToolPrefix } from "../mcp-bridge.js"; import { forgetSessionApprovalsOfServer } from "../session-tool-approvals.js";
import { CHAT_TOOL_SEARCH_OPTIONS, searchableChatTool, TOOL_SEARCH_TOOL_NAME } from "../tool-surface.js";
export { TOOL_SEARCH_TOOL_NAME };

/**
 * The live tool names bridged from `serverName`. Ownership = MCP-bridged (in `mcpToolNames`) AND
 * prefixed with the server's NORMALIZED bridge prefix (REVIEW-23: core rewrites characters outside
 * `[A-Za-z0-9_.-]` to `_`, so server "café" owns `caf__*`, never `café_*`) AND not more precisely
 * owned by another configured server whose normalized name is a longer prefix (server "gh" must
 * not claim tools of server "gh_enterprise"). For a tool of this session's bridge the server that gave
 * it is known, and decides: "my mail" and "my_mail" have the same prefix.
 */
export function mcpServerToolNames(
  serverName: string,
  liveToolNames: readonly string[],
  mcpToolNames: ReadonlySet<string>,
  allServerNames: readonly string[] = []
): readonly string[] {
  const prefix = mcpServerToolPrefix(serverName);
  const longerPrefixes = allServerNames
    .map((name) => mcpServerToolPrefix(name))
    .filter((rival) => rival !== prefix && rival.length > prefix.length);
  return liveToolNames.filter((name) =>
    mcpToolNames.has(name) &&
    isToolOfMcpServer(name, serverName, () => name.startsWith(prefix) && !longerPrefixes.some((rival) => name.startsWith(rival)))
  );
}

/**
 * Unload a disabled server's bridged tools from the LIVE session state, in place: splice them out
 * of the live tool array and drop them from the MCP-name set. Returns the removed names (empty when
 * the server had nothing bridged). The caller re-registers the agent and rebuilds the search index.
 * REVIEW-10 — the unload also flips the bridge's execution-layer gate: the core app registry keeps
 * every registered executor forever, so the splice alone only hides the schema. Marking the server
 * live-disabled makes those kept executors refuse at call time until a re-bridge (`/mcp enable`)
 * lifts it — "unloaded from this session" is then true at the execution layer, not just the menu.
 */
export function unloadMcpServerTools(
  serverName: string,
  tools: ToolDefinition[],
  mcpToolNames: Set<string>,
  allServerNames: readonly string[] = []
): readonly string[] {
  markMcpServerDisabledLive(serverName); forgetSessionApprovalsOfServer(serverName);
  const removed = mcpServerToolNames(serverName, tools.map((tool) => tool.name), mcpToolNames, allServerNames);
  if (removed.length === 0) {
    return removed;
  }
  const removedSet = new Set(removed);
  for (let index = tools.length - 1; index >= 0; index -= 1) {
    if (removedSet.has(tools[index]!.name)) {
      tools.splice(index, 1);
    }
  }
  for (const name of removed) {
    mcpToolNames.delete(name);
  }
  return removed;
}

/**
 * Rebuild the `tool_search` index to exactly the CURRENT live tool array: the old instance closes
 * over an index that still lists unloaded tools (or, after a rebuild, misses late-bridged ones), so
 * replace it in place with one built over every other live tool. No-op when no search tool exists.
 */
export function rebuildToolSearchIndex(tools: ToolDefinition[]): void {
  const at = tools.findIndex((tool) => tool.name === TOOL_SEARCH_TOOL_NAME);
  if (at === -1) {
    return;
  }
  const searchable = tools
    .filter((tool) => tool.name !== TOOL_SEARCH_TOOL_NAME)
    .map(searchableChatTool);
  tools.splice(at, 1, createToolSearchTool(searchable, CHAT_TOOL_SEARCH_OPTIONS));
}

/** Receipt for a disable that executed: real unload count, config kept, the exact re-enable command. */
export function formatMcpDisabledNote(serverName: string, unloadedCount: number): string {
  const toolsPart = unloadedCount > 0
    ? `${unloadedCount} tool${unloadedCount === 1 ? "" : "s"} unloaded from this session`
    : "no tools were loaded this session";
  return `✓ disabled "${serverName}" — ${toolsPart}; config kept. /mcp enable ${serverName} re-loads them.`;
}

/** What the hot re-bridge behind an enable reported (the live controller's reconnect result). */
export interface McpEnableReconnectResult {
  readonly ok: boolean;
  readonly note: string;
  /** How many tools the re-bridge actually added (absent/0 when it could not connect). */
  readonly added?: number;
}

/**
 * Receipt for an enable: the config write always happened; the tool delta is only claimed when the
 * hot re-bridge really added tools — otherwise the reconnect's own honest note is surfaced.
 */
export function formatMcpEnabledNote(serverName: string, reconnect: McpEnableReconnectResult): string {
  const added = reconnect.added ?? 0;
  if (reconnect.ok && added > 0) {
    return `✓ enabled "${serverName}" — +${added} tool${added === 1 ? "" : "s"} loaded. Callable now — no restart.`;
  }
  return `✓ enabled "${serverName}" in config — ${reconnect.note}`;
}

/** The controller's live toggle: flip `enabled` in the kept config and apply it to THIS session. */
export type TuiMcpToggle = (serverName: string, enabled: boolean) => Promise<{ readonly ok: boolean; readonly note: string }>;

/**
 * Narrow a controller's `/mcp enable|disable` toggle back out (the live controller attaches it as
 * `setMcpServerEnabled`, keeping the shared controller interface unchanged — same pattern as
 * `tuiTurnQueueOf`). Returns undefined for controllers without one (mock/demo).
 */
export function tuiMcpToggleOf(controller: unknown): TuiMcpToggle | undefined {
  if (typeof controller !== "object" || controller === null) {
    return undefined;
  }
  const candidate = (controller as { setMcpServerEnabled?: unknown }).setMcpServerEnabled;
  return typeof candidate === "function"
    ? (candidate as TuiMcpToggle).bind(controller)
    : undefined;
}

/**
 * Omega 1.9.0 read `mcpServers` in the user's config only as a list. The map that other tools write is read since then, so
 * its servers start with the chat. The first full-screen chat that finds such servers says which ones, once per Omega home.
 */
import path from "node:path";
import { connectHomeDir } from "../../connect/store.js";
import { maskEchoedSpan } from "../../environment-variable-name.js";
import { changeHomeRecord, readHomeRecord } from "../../home-record.js";
import type { ChatMcpServerConfig } from "../config.js";
import type { TuiEventHandlers } from "./types.js";

const PROTOCOL = "omega-mcp-map-servers/v1";

export function sayMapServersOnce(
  servers: readonly ChatMcpServerConfig[],
  env: NodeJS.ProcessEnv,
  handlers: Pick<TuiEventHandlers, "onMessage">,
): void {
  const starting = servers.filter(({ fromMap, enabled }) => fromMap === true && enabled !== false);
  if (starting.length === 0) return;
  const file = path.join(connectHomeDir(env), "mcp-map-servers.json");
  if (readHomeRecord(file, ({ protocol }) => protocol === PROTOCOL || undefined, false) === true)
    return;
  const trusted = starting.some((server) => server.trusted === true);
  handlers.onMessage({
    id: "sys-mcp-map",
    role: "system",
    text: [
      `Omega now starts these MCP servers from your user chat config: ${starting.map(({ name }) => maskEchoedSpan(name)).join(", ")}.`,
      'Versions up to 1.9.0 did not read "mcpServers" when it is written as a map from a name to its settings.',
      `Their tools ask before they run${trusted ? ', except read-only tools of a server with "trusted": true' : ""}. To keep one from starting: omega mcp disable <name>`,
    ].join("\n"),
  });
  try {
    changeHomeRecord(file, () => ({ protocol: PROTOCOL }));
  } catch {
    // Said again at the next start: better twice than never.
  }
}

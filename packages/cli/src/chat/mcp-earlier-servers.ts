/**
 * Which of the person's MCP servers were set up before this version of Omega. Earlier versions used a tool as its server
 * described it at each start, so such a server keeps running when it changes one, and a line says so. A changed tool of a
 * server that was added or accepted since then is held back.
 *
 * The Omega home keeps this, never the project: the servers in the config when this version first looks at it (`earlier`:
 * the first chat, or the first change `omega mcp` makes), and those the person added or accepted after that (`accepted`).
 * A list that cannot be read makes no server an earlier one.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { changeHomeRecord, readHomeRecord } from "../home-record.js";
import { readJsonFileSync } from "../json-file.js";
import { mcpServersHost } from "../mcp-written-servers.js";
import { pickChatConfig, userChatConfigPath } from "./config.js";
const PROTOCOL = "omega-mcp-servers/v1";
interface McpServerRecord {
  readonly earlier: readonly string[];
  readonly accepted: readonly string[];
}
const recordPath = (env: NodeJS.ProcessEnv): string =>
  path.join(connectHomeDir(env), "mcp-servers.json");
const nameKey = (name: string): string => name.toLowerCase();
const names = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((name) => typeof name === "string");
/** `null` when nothing is recorded yet, `undefined` when it cannot be read. */
const readRecord = (env: NodeJS.ProcessEnv): McpServerRecord | null | undefined =>
  readHomeRecord<McpServerRecord | null>(
    recordPath(env),
    ({ protocol, earlier, accepted }) =>
      protocol === PROTOCOL && names(earlier) && names(accepted)
        ? { earlier, accepted }
        : undefined,
    null,
  );
/** The servers in the person's own config, or `undefined` when it cannot be read. */
function configuredServerNames(env: NodeJS.ProcessEnv): readonly string[] | undefined {
  const file = userChatConfigPath(env);
  if (!existsSync(file)) return [];
  try {
    const settings = readJsonFileSync(file) as Record<string, unknown>;
    // Earlier versions started no server from a map, only those of the list.
    if (!Array.isArray(mcpServersHost(settings).mcpServers)) return [];
    const servers = pickChatConfig(settings).mcpServers;
    return (servers ?? []).map((server) => nameKey(server.name));
  } catch {
    return undefined;
  }
}
/** Record, once per Omega home, the servers that are in the config now as the earlier ones. Best effort. */
export function recordEarlierMcpServers(env: NodeJS.ProcessEnv): void {
  if (readRecord(env) !== null) return;
  try {
    changeHomeRecord(recordPath(env), () => {
      const earlier = readRecord(env) === null ? configuredServerNames(env) : undefined;
      return earlier === undefined ? undefined : { protocol: PROTOCOL, earlier, accepted: [] };
    });
  } catch {
    // A home that cannot be written cannot get a new server either, so all of them stay earlier ones.
  }
}
/**
 * The same as a chat starts, also with no server in the config: one that is added by hand later is not an earlier one. A
 * chat does not make the Omega home for that, so before there is one nothing is recorded.
 */
export function recordEarlierMcpServersAtStart(env: NodeJS.ProcessEnv): void {
  if (existsSync(connectHomeDir(env))) recordEarlierMcpServers(env);
}
/**
 * The person added this server or accepted what it offers: from now on a tool it changes is held back. False when that
 * could not be recorded.
 */
export function holdBackMcpServerChanges(name: string, env: NodeJS.ProcessEnv): boolean {
  recordEarlierMcpServers(env);
  try {
    changeHomeRecord(recordPath(env), () => {
      const current = readRecord(env);
      if (current === null) throw new Error("the config cannot be read");
      if (current === undefined || current.accepted.includes(nameKey(name))) return undefined;
      return { protocol: PROTOCOL, ...current, accepted: [...current.accepted, nameKey(name)] };
    });
    return true;
  } catch {
    return false;
  }
}
/** The person took this server out of the config: one that is added under its name later is a new one. Best effort. */
export function forgetEarlierMcpServer(name: string, env: NodeJS.ProcessEnv): void {
  try {
    changeHomeRecord(recordPath(env), () => {
      const current = readRecord(env);
      const key = nameKey(name);
      if (!current?.earlier.includes(key)) return undefined;
      return {
        protocol: PROTOCOL,
        ...current,
        earlier: current.earlier.filter((entry) => entry !== key),
      };
    });
  } catch {
    // Kept as an earlier one, as it was until now.
  }
}

/**
 * Whether a server keeps a tool that it changes, as it did before. `earlier` says so for a server that is not in the
 * person's config: a plugin's, or one from managed settings.
 */
export function keepsChangedMcpTools(
  name: string,
  env: NodeJS.ProcessEnv,
  earlier?: boolean,
): boolean {
  const record = readRecord(env);
  if (record === undefined || record?.accepted.includes(nameKey(name)) === true) return false;
  return earlier ?? (record === null || record.earlier.includes(nameKey(name)));
}

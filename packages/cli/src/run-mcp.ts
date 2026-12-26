import {
  connectOmegaMcpServers,
  loadOmegaMcpServers,
  type AgentSpec,
  type OmegaMcpServerConfig,
  type OmegaMcpTools,
  type ToolRegistry
} from "@omega/core";
import { userChatConfigPath } from "./chat/config.js"; import { runsInTurn } from "./mcp-call-order.js";

/** How `omega run` and `omega worker` treat the user-scope MCP servers: not at all (`--no-mcp`), when the spec needs them (default), or always (`--mcp config`). */
export type RunMcpMode = "off" | "auto" | "config";

/** Reads `--mcp config` and `--no-mcp`. Throws for another `--mcp` value, and for both flags together. */
export function runMcpMode(args: readonly string[]): RunMcpMode {
  const index = args.indexOf("--mcp");
  const off = args.includes("--no-mcp");
  if (index >= 0 && off) throw new Error("--mcp and --no-mcp cannot be used together.");
  if (off) return "off";
  if (index < 0) return "auto";
  if (args[index + 1] !== "config") {
    throw new Error("--mcp takes `config`: bridge the user-scope servers `omega mcp add` recorded (see `omega mcp list`).");
  }
  return "config";
}

/** The tools a spec names that the registry cannot resolve: such a run fails with an unknown-tool error unless something provides them. */
export function missingTools(agent: AgentSpec, tools: ToolRegistry): string[] {
  return (agent.tools ?? []).filter((name) => tools.get(name) === undefined);
}

/** A spec needs MCP when it names a tool the registry cannot resolve. */
export function needsMcp(agent: AgentSpec, tools: ToolRegistry): boolean {
  return missingTools(agent, tools).length > 0;
}

/** Imported MCP tools are named `<server>_<tool>`, so only a server whose name prefixes a missing tool could provide it. */
function couldProvide(server: OmegaMcpServerConfig, missing: readonly string[]): boolean {
  return server.enabled !== false && missing.some((name) => name.startsWith(`${server.name}_`));
}

type McpIo = { readonly env?: NodeJS.ProcessEnv; readonly stderr?: (text: string) => void };

/** Loads the user-scope servers `omega mcp add` recorded and connects them, with the client chat builds. */
async function connectUserScope(env: NodeJS.ProcessEnv, stderr: (text: string) => void, announceEmpty: boolean, only?: (server: OmegaMcpServerConfig) => boolean, json = false, needed: readonly string[] = []): Promise<OmegaMcpTools> {
  let blocked = false; const configured = await userScopeServers(env, (server, reason) => { if (only?.(server) ?? true) { blocked = true; stderr(blockedLine(server, reason)); } });
  const servers = only === undefined ? configured : configured.filter(only);
  if (only !== undefined && servers.length === 0 && announceEmpty && !blocked) {
    stderr(`mcp: no user-scope server in ${userChatConfigPath(env)} provides the tool the spec names (see \`omega mcp list\`)\n`);
  }
  const { createChatMcpClient, latchMcpCredentialAdmissionRefusal } = await import("./chat/mcp-bridge.js"); (await import("./own-programs.js")).askTrustOfFolder(() => true); // the chat's MCP client: only for a run that needs a server. A run asks nothing: who starts it here trusts this folder
  // The same client chat builds: empty env placeholders and http tokens are filled from the shell, the
  // stored MCP secrets and `omega mcp login` tokens.
  const connection = await connectOmegaMcpServers(servers, {
    env,
    clientFactory: ({ transport, ...server }: OmegaMcpServerConfig) => answersInTime(server, couldProvide(server, needed), createChatMcpClient({
      ...server,
      // Chat config has no "websocket" value: a ws:// or wss:// URL picks that transport by itself.
      ...(transport !== undefined && transport !== "websocket" ? { transport } : {}),
      ...(server.env !== undefined ? { env: { ...server.env } } : {}),
      ...(server.headers !== undefined ? { headers: { ...server.headers } } : {})
    }, env))
  }).catch((error: unknown) => { latchMcpCredentialAdmissionRefusal(error); throw error; });
  if (configured.length === 0 && announceEmpty && !blocked) {
    stderr(`mcp: no user-scope servers in ${userChatConfigPath(env)} (add one with \`omega mcp add\`)\n`);
  }
  for (const server of connection.servers) {
    const detail = server.status === "connected"
      ? `${server.toolNames.length} tool(s): ${server.toolNames.join(", ")}`
      : server.status === "failed" ? `failed: ${server.error ?? "unknown error"}` : "disabled";
    stderr(`mcp: ${server.name} ${server.status === "connected" ? "connected, " : ""}${detail}\n`); const config = servers.find((entry) => entry.name === server.name); if (server.status === "connected" && config !== undefined) writeShortMcpCredentialWarnings("omega run", config, env, json, stderr);
  }
  return connection;
}

/**
 * `omega run`: bridge the user-scope MCP servers `omega mcp add` recorded (the ones `omega chat` loads) into this
 * run. On by default when the spec names a tool nothing else provides (`--mcp config` always, `--no-mcp` never).
 * Project-scope servers are never started. Each server is reported on stderr; one that fails to start is skipped
 * and the run goes on.
 *
 * The servers live only while this command runs. A `--durable --queued` or `--paused` run executes later in
 * `omega worker`, which starts them itself, so nothing starts here and a note says so.
 *
 * Returns `undefined` when the mode is off, when the spec needs no MCP (auto), or for a queued/paused run. Throws
 * for a `--mcp` value other than `config` and for `--mcp` with `--no-mcp`.
 */
export async function connectRunMcpServers(
  args: readonly string[],
  io: McpIo & { readonly missing?: readonly string[] } = {}
): Promise<OmegaMcpTools | undefined> {
  const mode = runMcpMode(args);
  if (mode === "off") return undefined;
  const env = io.env ?? process.env;
  const stderr = io.stderr ?? ((text: string) => process.stderr.write(text));
  const needed = true;
  if (args.includes("--durable") && (args.includes("--queued") || args.includes("--paused"))) {
    if (needed) stderr(`mcp: not started here; the queued run's servers start in the \`omega worker\` that runs it (user scope, ${userChatConfigPath(env)})\n`);
    return undefined;
  }
  const missing = mode === "auto" ? io.missing : undefined; // auto: only servers that could provide a missing tool; config: all
  return connectUserScope(env, stderr, needed, missing === undefined ? undefined : (server) => couldProvide(server, missing), args.includes("--json"), io.missing);
}

/**
 * `omega run`'s side of the bridge: connect the servers and register their tools in the run's tool registry. The
 * agent is offered only the bridged tools its spec already names in `tools` (registering them is what lets those
 * names resolve); the rest are named on stderr and not offered, so the bridge never widens the spec's tool
 * surface. `close()` stops the servers; call it when the run is over.
 */
export async function bridgeRunMcpServers(
  args: readonly string[],
  tools: ToolRegistry,
  agent: AgentSpec,
  io: McpIo = {}
): Promise<{ readonly agent: AgentSpec; readonly refusals: RunMcpRefusals; close(): Promise<void> } | undefined> {
  const mode = runMcpMode(args);
  const missing = missingTools(agent, tools);
  if (mode === "off" || (mode === "auto" && missing.length === 0)) return undefined;
  const connection = await connectRunMcpServers(args, { ...io, missing });
  if (connection === undefined) return undefined;
  if (mode === "auto" && connection.tools.length === 0) { await connection.close(); return undefined; }
  for (const tool of connection.tools) { // one after another, unless the spec says how many calls may run at once
    if (tools.get(tool.name) === undefined) tools.register(agent.toolConcurrency === undefined ? runsInTurn(tool) : tool);
  }
  const named = new Set(agent.tools ?? []);
  const notOffered = connection.tools.map((tool) => tool.name).filter((name) => !named.has(name));
  if (notOffered.length > 0) {
    const stderr = io.stderr ?? ((text: string) => process.stderr.write(text));
    stderr(`mcp: not offered to the agent (its spec does not name them): ${notOffered.join(", ")}\n`);
  }
  for (const hint of gatewayNameHints(missing, connection.tools.map((tool) => tool.name))) (io.stderr ?? ((text: string) => process.stderr.write(text)))(`${hint}\n`);
  return { agent, refusals: await gatedServerRefusals(connection, io.env ?? process.env), close: () => connection.close() };
}

/**
 * `omega worker`'s side: connect the user-scope servers once, the first time a claimed run's spec names a tool
 * nothing else provides, and keep them for the worker's life. A failed connection (for example a credential
 * refusal) fails only that run, with its cause, and the next run tries again. `undefined` for the worker's `--no-mcp`.
 *
 * A run saved with `omega run --durable --no-mcp` (`storedRunMcpOff` on its record) gets no server: the caller
 * skips `ensure` for it and calls `refuseBridged`, which fails the run when its spec names a tool this worker
 * bridged for an earlier run. A stored mode only narrows the worker's own mode; nothing on the record widens it.
 */
export function bridgeWorkerMcpServers(
  args: readonly string[],
  tools: ToolRegistry,
  io: McpIo = {}
): { ensure(agent: AgentSpec): Promise<void>; refuseBridged(agent: AgentSpec): void; close(): Promise<void> } | undefined {
  const mode = runMcpMode(args);
  if (mode === "off") return undefined;
  const env = io.env ?? process.env;
  const stderr = io.stderr ?? ((text: string) => process.stderr.write(text));
  const connecting = new Map<string, Promise<OmegaMcpTools>>(); // by server name, for the worker's life
  const bridged = new Set<string>(); // the tool names `ensure` registered, for the worker's life
  return {
    async ensure(agent) {
      const missing = missingTools(agent, tools);
      if (missing.length === 0) return;
      let blocked = false; const configured = await userScopeServers(env, (server, reason) => { if (couldProvide(server, missing)) { blocked = true; stderr(blockedLine(server, reason)); } });
      const wanted = configured.filter((server) => couldProvide(server, missing));
      if (wanted.length === 0) {
        if (!blocked) stderr(`mcp: no user-scope server in ${userChatConfigPath(env)} provides ${missing.join(", ")} (see \`omega mcp list\`)\n`);
        return;
      }
      for (const server of wanted) {
        if (!connecting.has(server.name)) connecting.set(server.name, connectUserScope(env, stderr, true, (candidate) => candidate.name === server.name, false, missing));
        let connection: OmegaMcpTools;
        try {
          connection = await connecting.get(server.name)!;
        } catch (error) {
          connecting.delete(server.name);
          throw error;
        }
        for (const tool of connection.tools) {
          if (tools.get(tool.name) === undefined) { tools.register(tool); bridged.add(tool.name); }
        }
      }
    },
    refuseBridged(agent) {
      const named = (agent.tools ?? []).filter((name) => bridged.has(name));
      if (named.length > 0) {
        throw new Error(`mcp: the run was submitted with --no-mcp, so it gets no MCP server; its spec names ${named.join(", ")}, which only an MCP server this worker connected for an earlier run provides.`);
      }
      // A tool nothing in this worker provides fails the run here, so its stored error names the flag that left it out.
      const missing = missingTools(agent, tools);
      if (missing.length > 0) {
        throw new Error(`mcp: the run was saved with --no-mcp, so its worker started no MCP server; its spec names ${missing.join(", ")}, which no tool in this worker provides. Queue it again without --no-mcp, or remove the tool from the spec.`);
      }
    },
    async close() {
      const pending = [...connecting.values()];
      connecting.clear();
      for (const connection of pending) await (await connection.catch(() => undefined))?.close();
    }
  };
}

import type { DurableRunStore, JsonObject } from "@omega/core";

/** The run-record metadata key `omega run --durable --no-mcp` writes (value `"off"`); a run submitted without `--no-mcp` carries no such key. */
export const RUN_MCP_MODE_METADATA_KEY = "omegaRunMcpMode";

/** `true` only when the metadata holds `RUN_MCP_MODE_METADATA_KEY` as an own property whose value is the string `"off"`. */
export function storedRunMcpOff(metadata: JsonObject | undefined): boolean {
  if (metadata === undefined || metadata === null || typeof metadata !== "object") return false;
  return Object.hasOwn(metadata, RUN_MCP_MODE_METADATA_KEY) && metadata[RUN_MCP_MODE_METADATA_KEY] === "off";
}

/**
 * `omega worker`: whether the claimed run (by its `durableRunId` input metadata) was submitted with `--no-mcp`.
 * `false` for a missing id or a missing record. A store read that throws propagates: that fails the run, and the
 * worker does not fall back to connecting.
 */
export async function storedRunMcpOffFor(store: DurableRunStore, input: { readonly metadata?: JsonObject }): Promise<boolean> {
  const metadata = input.metadata;
  if (metadata === undefined || metadata === null || typeof metadata !== "object" || !Object.hasOwn(metadata, "durableRunId")) return false;
  const id = metadata.durableRunId;
  if (typeof id !== "string") return false;
  const record = await store.get(id);
  return record !== undefined && storedRunMcpOff(record.metadata);
}

import { homedir } from "node:os";
import type { InMemoryTraceSink, ToolDefinition, TraceEvent } from "@omega/core";
import { maskEchoedSpan, maskEchoedValue } from "./environment-variable-name.js";
import { writeShortMcpCredentialWarnings } from "./mcp-credential-floor.js";

/** A refusal line's fields: a stable code, a one-sentence cause and a one-sentence next step. */
export interface RunMcpRefusal { readonly code: string; readonly cause: string; readonly next: string }

/** The code of a call `omega run` refused because its MCP server is gated (recorded without `--trusted`). */
export const MCP_SERVER_GATED = "MCP_SERVER_GATED";

/** What `omega run` says about calls it refused to a bridged MCP server's tools. */
export interface RunMcpRefusals {
  /** The refusal code for a call to `toolName` refused at the approval gate, or `undefined` for a tool no gated server provides. */
  reason(toolName: string): string | undefined;
  /** The refusal for a `tool.finished` event of a call refused at the approval gate, the first time per server; else `undefined`. */
  first(event: TraceEvent): RunMcpRefusal | undefined;
}

/** `omega run` has no approval prompt: a call that needs approval finishes with `ok: false` and `approval.approved: false`. */
export function refusedAtApprovalGate(data: TraceEvent["data"]): boolean {
  const approval = Object.hasOwn(data, "approval") ? data.approval : undefined;
  return data.ok === false && approval !== null && typeof approval === "object" && !Array.isArray(approval) && approval.approved === false;
}

/** The line `omega run` writes on stderr for a refusal: `{ code, cause, next }` with `--json`, otherwise the cause then `Next:`. */
export function runMcpRefusalLine(refusal: RunMcpRefusal, json: boolean): string {
  return json ? JSON.stringify({ code: refusal.code, cause: refusal.cause, next: refusal.next }) : `omega run: [${refusal.code}] ${refusal.cause} Next: ${refusal.next}`;
}

/**
 * `omega run`'s tap on its trace for {@link RunMcpRefusals}: `use` takes the bridge's refusals, `tap` (or a sink `tee`
 * wraps) writes the line for the first refused call per gated server, and `reason` gives `--events` the code.
 */
export function runMcpRefusalTap(json: boolean, write: (text: string) => void = (text) => { process.stderr.write(text); }, tools?: Pick<ToolRegistry, "get">) {
  let refusals: RunMcpRefusals | undefined; const said = new Set<string>();
  const tap = (event: TraceEvent): void => {
    const refusal = refusals?.first(event) ?? ungatedToolRefusal(event, said, (name) => refusals?.reason(name) !== undefined, tools);
    if (refusal !== undefined) write(`${runMcpRefusalLine(refusal, json)}\n`);
  };
  return {
    use(next: RunMcpRefusals | undefined): void { refusals = next; },
    reason: (toolName: string): string | undefined => refusals?.reason(toolName),
    tap,
    tee(sink: Pick<InMemoryTraceSink, "record" | "list">): Pick<InMemoryTraceSink, "record" | "list"> {
      return { record(event) { const recorded = sink.record(event); tap(event); return recorded; }, list: (traceId) => sink.list(traceId) };
    }
  };
}

/** Whether the server marks the tool read-only and not destructive, so `--trusted` lets it run without approval (`mcpToolHints` in core). */
function markedReadOnly(tool: ToolDefinition | undefined): boolean {
  const hints = tool?.annotations?.metadata?.mcpAnnotations;
  if (hints === null || typeof hints !== "object" || Array.isArray(hints)) return false;
  return hints.readOnlyHint === true && hints.destructiveHint !== true;
}

/** The refusals for the run's tools from servers recorded without `--trusted`, each server's said once. */
async function gatedServerRefusals(connection: OmegaMcpTools, env: NodeJS.ProcessEnv): Promise<RunMcpRefusals> {
  const configured = await userScopeServers(env);
  const gated = new Map<string, OmegaMcpServerConfig>(); // tool name -> its gated server
  for (const server of connection.servers) {
    const config = configured.find((entry) => entry.name === server.name);
    if (config === undefined || config.trusted === true) continue;
    for (const name of server.toolNames) gated.set(name, config);
  }
  const said = new Set<string>();
  const home = env.HOME ?? homedir();
  return {
    reason: (toolName) => (gated.has(toolName) ? MCP_SERVER_GATED : undefined),
    first(event) {
      const name = event.data.name;
      const server = typeof name === "string" ? gated.get(name) : undefined;
      if (event.kind !== "tool.finished" || server === undefined || said.has(server.name) || !refusedAtApprovalGate(event.data)) return undefined;
      if (permissionApprovalMetadata(event.data)?.permissionRequestId !== undefined) return undefined;
      said.add(server.name);
      const command = mcpTrustCommand(server, home);
      const fill = command.includes("<value>") ? ", filling in each <value>," : "";
      const next = markedReadOnly(connection.tools.find((tool) => tool.name === name))
        ? `Re-add it as trusted${fill} so its read-only tools run without approval: ${command}`
        : `Run it in omega chat, which asks before each call; --trusted (${command}) lets only tools the server marks read-only run here.`;
      return {
        code: MCP_SERVER_GATED,
        cause: `omega run refused ${maskEchoedSpan(name)} because MCP server '${maskEchoedSpan(server.name)}' is gated (added without --trusted) and omega run has no approval prompt.`,
        next: maskEchoedValue(next)
      };
    }
  };
}

/** `value` with a leading home directory written as `~`, quoted when it needs quotes. */
function shellWord(value: string, home: string | undefined): string {
  // The shell reads each word back as it is written.
  const quote = (text: string) => argumentToCopy(text) ?? "VALUE";
  if (home !== undefined && home !== "" && home !== "/" && (value === home || value.startsWith(`${home}/`))) {
    const rest = value.slice(home.length + 1);
    return rest === "" ? "~" : `~/${quote(rest)}`;
  }
  return quote(value);
}

/**
 * The `omega mcp add … --trusted` command that records `server` again as trusted (`add` replaces the entry of the same
 * name). A granted env or header value is written `<value>`, an empty env value (filled from the shell) as empty, and
 * the home directory as `~`, so the line holds no credential value and no home path.
 */
export function mcpTrustCommand(server: OmegaMcpServerConfig, home: string | undefined): string {
  const word = (value: string) => shellWord(value, home);
  const head = ["omega mcp add", quotedToCopy(server.name) ?? "NAME"];
  if (server.url !== undefined) {
    const flags = ["--url", word(server.url)];
    if (server.transport === "sse" || server.transport === "auto") flags.push("--transport", server.transport);
    if (server.authTokenEnv !== undefined && server.authTokenEnv !== "") flags.push("--auth-token-env", word(server.authTokenEnv));
    for (const key of Object.keys(server.headers ?? {})) flags.push("--header", `${word(key)}=<value>`);
    return [...head, ...flags, "--trusted"].join(" ");
  }
  const flags = Object.entries(server.env ?? {}).flatMap(([key, value]) => ["--env", `${word(key)}=${value === "" ? "" : "<value>"}`]);
  const command = [server.command ?? "", ...(server.args ?? [])];
  // PowerShell drops a bare one.
  const dashes = process.platform === "win32" ? '"--"' : "--";
  return command.some((part) => part.startsWith("-"))
    ? [...head, ...flags, "--trusted", dashes, ...command.map(word)].join(" ")
    : [...head, ...command.map(word), ...flags, "--trusted"].join(" ");
}

/** A warning or refusal in the CLI's envelope shape: a stable code, a one-sentence cause and a one-sentence next step. */
export interface RunNotice {
  readonly code: string;
  readonly cause: string;
  readonly next: string;
}

/** Human output is the cause, then `Next: <next>`; `--json` output is one `{ code, cause, next }` line. */
export function formatRunNotice(notice: RunNotice, json: boolean): string {
  return json ? `${JSON.stringify({ code: notice.code, cause: notice.cause, next: notice.next })}\n` : `${notice.cause}\nNext: ${notice.next}\n`;
}

/**
 * `omega run --durable --queued|--paused --no-mcp`: the run is stored as asked and its worker starts no MCP server,
 * so a spec tool that only a user-scope server recorded with `omega mcp add` provides (`<server>_<tool>`) makes it
 * fail when a worker claims it. Returns that warning, or `undefined` when the mode is not off, the run is not
 * queued or paused, or no recorded server's name prefixes a missing tool. An unreadable MCP config gives no warning.
 */
export async function noMcpQueueWarning(args: readonly string[], tools: ToolRegistry, agent: AgentSpec, io: McpIo = {}): Promise<RunNotice | undefined> {
  if (runMcpMode(args) !== "off" || !args.includes("--durable") || !(args.includes("--queued") || args.includes("--paused"))) return undefined;
  const missing = missingTools(agent, tools);
  if (missing.length === 0) return undefined;
  const env = io.env ?? process.env;
  const configured = await userScopeServers(env).catch(() => [] as OmegaMcpServerConfig[]);
  const servers = configured.filter((server) => couldProvide(server, missing));
  if (servers.length === 0) return undefined;
  const named = missing.filter((name) => servers.some((server) => name.startsWith(`${server.name}_`)));
  const serverNames = servers.map((server) => server.name).join(", ");
  return {
    code: "RUN_NO_MCP_TOOLS_MISSING",
    cause: `The run is saved with --no-mcp, so its worker starts no MCP server, and its spec names ${named.join(", ")}, which only the user-scope MCP server ${serverNames} provides; the worker fails it on that tool.`,
    next: `Queue it again without --no-mcp, or remove ${named.join(", ")} from the spec's tools.`
  };
}

/**
 * The FutureAGI gateway names an MCP tool `<server>__<tool>` (two underscores); a local import names it
 * `<server>_<tool>` (one). For each name a spec gives in the gateway form whose local form a connected server
 * provides, one line saying which name a local spec takes. The tool is not renamed or aliased.
 */
export function gatewayNameHints(names: readonly string[], bridged: readonly string[]): string[] {
  const local = new Set(bridged);
  const hints: string[] = [];
  for (const name of names) {
    if (local.has(name)) continue;
    const separator = name.indexOf("__");
    if (separator <= 0) continue;
    const candidate = `${name.slice(0, separator)}_${name.slice(separator + 2)}`;
    if (local.has(candidate)) {
      hints.push(`mcp: the spec names ${name}, the gateway's <server>__<tool> form; a local spec names this tool ${candidate} (<server>_<tool>, one underscore)`);
    }
  }
  return hints;
}

import {
  FilePermissionStore,
  PermissionController,
  type PermissionGrantRecord,
  type PermissionStore,
  type RuntimeContext,
  type ToolApprovalDecision,
  type ToolApprovalRequest
} from "@omega/core";
import { TRUST_DIRECTORY_COMMAND } from "./chat/unattended-trust-gate.js";

/** The code of a call `omega run` queued in the permission store when review is enabled (`--review` or `--permission-store`). */
export const MCP_APPROVAL_REQUESTED = "MCP_APPROVAL_REQUESTED";
/** The code of a call `omega run` refused because its queued permission request was rejected. */
export const MCP_APPROVAL_REJECTED = "MCP_APPROVAL_REJECTED";
export const DEFAULT_RUN_PERMISSION_STORE = ".omega/tool-permissions.json";
const MAX_APPROVAL_WAIT_MS = 300_000;

export interface RunMcpApprovalOptions {
  readonly storePath: string;
  readonly waitMs: number;
  /** The person named the store with `--permission-store`. */
  readonly storeNamed?: boolean;
}

function permissionApprovalMetadata(data: TraceEvent["data"]): { readonly permissionRequestId?: string; readonly permissionStatus?: string } | undefined {
  const approval = Object.hasOwn(data, "approval") ? data.approval : undefined;
  if (approval === null || typeof approval !== "object" || Array.isArray(approval)) return undefined;
  const metadata = Object.hasOwn(approval, "metadata") ? (approval as Record<string, unknown>).metadata : undefined;
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  const requestId = Object.hasOwn(metadata, "permissionRequestId") && typeof (metadata as Record<string, unknown>).permissionRequestId === "string"
    ? (metadata as Record<string, unknown>).permissionRequestId as string : undefined;
  const status = Object.hasOwn(metadata, "permissionStatus") && typeof (metadata as Record<string, unknown>).permissionStatus === "string"
    ? (metadata as Record<string, unknown>).permissionStatus as string : undefined;
  return requestId === undefined && status === undefined ? undefined : { ...(requestId !== undefined ? { permissionRequestId: requestId } : {}), ...(status !== undefined ? { permissionStatus: status } : {}) };
}

/**
 * Parses `--review`, `--permission-store <path>`, and `--approval-wait <ms>` for `omega run`.
 * Returns `undefined` when review is not enabled (so plain `omega run` keeps its immediate `MCP_SERVER_GATED` refusal path).
 */
export function runMcpApprovalOptions(args: readonly string[]): RunMcpApprovalOptions | undefined {
  const storeIndex = args.indexOf("--permission-store");
  const review = args.includes("--review");
  const waitIndex = args.indexOf("--approval-wait");
  if (storeIndex < 0 && !review && waitIndex < 0) return undefined;
  let storePath = DEFAULT_RUN_PERMISSION_STORE;
  if (storeIndex >= 0) {
    const given = args[storeIndex + 1];
    if (given === undefined || given.trim() === "" || given.startsWith("--")) {
      throw new Error("--permission-store requires a file path (for example .omega/tool-permissions.json).");
    }
    storePath = given;
  }
  let waitMs = 0;
  if (waitIndex >= 0) {
    const raw = args[waitIndex + 1];
    if (raw === undefined || !/^[0-9]+$/.test(raw)) {
      throw new Error(`--approval-wait must be a whole number of milliseconds from 0 to ${MAX_APPROVAL_WAIT_MS}.`);
    }
    waitMs = Number(raw);
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > MAX_APPROVAL_WAIT_MS) {
      throw new Error(`--approval-wait must be a whole number of milliseconds from 0 to ${MAX_APPROVAL_WAIT_MS}.`);
    }
  }
  return { storePath, waitMs, storeNamed: storeIndex >= 0 };
}

/** `store` showing only the grants `keep` admits, read afresh on every lookup, and joining a call only to a pending request that `asksToo` admits; the rest passes straight through. */
function grantsWhere(store: FilePermissionStore, keep: (grant: PermissionGrantRecord) => boolean, asksToo: (request: PermissionRequestRecord) => boolean = () => true): PermissionStore {
  return {
    createRequest: (input) => store.createRequest(input),
    getRequest: (id) => store.getRequest(id),
    listRequests: (filter) => store.listRequests(filter),
    updateRequest: (id, patch) => store.updateRequest(id, patch),
    upsertPendingRequest: (choose) => store.upsertPendingRequest((pending) => choose(pending.filter(asksToo))),
    createGrant: (input) => store.createGrant(input),
    listGrants: async (filter) => (await store.listGrants(filter)).filter(keep),
    updateGrant: (id, patch) => store.updateGrant(id, patch)
  };
}

/**
 * `approveTool` handler for `omega run` when review is enabled (`--review` / `--permission-store`):
 * - Approves immediately when an active grant in `storePath` covers the call (including a one-shot CLI `per-call` grant created from a prior `omega run` request, which is consumed once).
 * - Otherwise creates/reuses a pending permission request in `storePath`, prints its request id and `omega permissions approve|reject` commands to stderr, and optionally polls for up to `waitMs` milliseconds.
 * - Directory trust: a STANDING grant (`workflow`, `session`, `until-revoked`) is a remembered approval, so it covers a
 *   call only while the run's directory is trusted. The store is an unsigned file in the workspace by default, and a
 *   reduced or undecided directory replays no remembered approval; the call is queued instead, and the request line says
 *   which grant was withheld and how to trust the directory.
 */
export function createRunMcpApprovalHandler(options: {
  readonly storePath: string;
  /**
   * `true` only when the run's directory is trusted: `directoryTrustAutoApprovalGate` over the run's cwd. Read on every
   * call. A `per-call` grant still answers its one queued call when it was given in this folder on this computer, and the
   * grant made for this run's own request while it waits (`--approval-wait`) still covers that call, whatever its duration:
   * that is a person's answer, not a memory.
   */
  readonly trustAllowsAutoApprovals: () => boolean;
  /** The person named the store: every grant in it is theirs to use, also one this computer did not sign. */
  readonly storeNamed?: boolean;
  readonly waitMs?: number;
  readonly json?: boolean;
  readonly stderr?: (text: string) => void;
  readonly pollIntervalMs?: number;
}) {
  const store = new FilePermissionStore(options.storePath);
  const trusted = options.trustAllowsAutoApprovals;
  // Asked anew for each gated call: a run without one does not load it.
  let yesOf: ((grant: PermissionGrantRecord) => PermissionYes) | undefined;
  // Whose yes it is: one given for another folder never counts here, one this computer did not sign only in a trusted folder.
  const yes = (grant: PermissionGrantRecord): PermissionYes => (options.storeNamed === true ? "here" : yesOf?.(grant) ?? "elsewhere");
  const given = (grant: PermissionGrantRecord): boolean => { const whose = yes(grant); return whose === "here" || (whose === "unknown" && trusted()); };
  // Every grant lookup sees only what the directory's trust admits; `standing` and `notGiven` find what is withheld, to say so.
  const counts = (grant: PermissionGrantRecord): boolean => (grant.duration === "per-call" || trusted()) && given(grant);
  // A question of another folder in the same file is not this one's.
  let note: { readonly folder: string | undefined; readonly of: (request: PermissionRequestRecord) => string | undefined } | undefined;
  const controller = new PermissionController(grantsWhere(store, counts, (request) => note?.of(request) === note?.folder));
  const standing = new PermissionController(grantsWhere(store, (grant) => grant.duration !== "per-call" && ["here", "unknown"].includes(yes(grant))));
  const notGiven = new PermissionController(grantsWhere(store, (grant) => !given(grant)));
  const waitMs = options.waitMs ?? 0;
  const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? 50);
  const stderr = options.stderr ?? ((text: string) => { process.stderr.write(text); });
  const json = options.json === true;
  const storeArg = options.storePath === DEFAULT_RUN_PERMISSION_STORE ? "" : ` --permission-store ${shellWord(options.storePath, undefined)}`;

  const consumeQueuedGrant = async (
    approval: ToolApprovalRequest,
    context: RuntimeContext,
    requiredRequestId?: string,
    admits: (grant: PermissionGrantRecord) => boolean = given,
    refused?: (grant: PermissionGrantRecord) => void
  ): Promise<ToolApprovalDecision | undefined> => {
    const userId = Object.hasOwn(context, "userId") ? context.userId : undefined;
    const workspaceId = Object.hasOwn(context, "workspaceId") ? context.workspaceId : undefined;
    const consumed = await store.consumePerCallGrant({
      toolName: approval.toolName,
      agentId: context.agent.id,
      arguments: approval.arguments,
      ...(userId !== undefined ? { userId } : {}),
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      reason: "Consumed by omega run CLI approval.",
      match: (grant, reqRecord) => {
        const metadata = reqRecord !== undefined && Object.hasOwn(reqRecord, "metadata") ? reqRecord.metadata : undefined;
        const covers = requiredRequestId !== undefined
          ? grant.requestId === requiredRequestId
          : metadata !== undefined && Object.hasOwn(metadata, "omegaRunMcpReview") && metadata.omegaRunMcpReview === true;
        if (covers && !admits(grant)) refused?.(grant);
        return covers && admits(grant);
      }
    });
    if (consumed === undefined) return undefined;
    const approvedArguments = Object.hasOwn(consumed, "approvedArguments") ? consumed.approvedArguments : undefined;
    return {
      approved: true,
      reason: "Approved via queued CLI permission grant.",
      ...(consumed.reviewerId !== undefined ? { reviewerId: consumed.reviewerId } : {}),
      metadata: {
        permissionGrantId: consumed.id,
        permissionRequestId: consumed.requestId,
        duration: consumed.duration
      },
      ...(approvedArguments !== undefined ? { arguments: approvedArguments } : {})
    };
  };

  return async (approval: ToolApprovalRequest, context: RuntimeContext): Promise<ToolApprovalDecision> => {
    if (options.storeNamed !== true) {
      const { askedIn, folderToNote, permissionYesIn } = await import("./permission-yes.js");
      yesOf = permissionYesIn(options.storePath);
      note = { folder: folderToNote(options.storePath), of: askedIn };
    }
    const activeGrant = await controller.activeGrantForToolApproval(approval, context);
    if (activeGrant !== undefined) {
      if (activeGrant.duration !== "per-call") {
        return controller.resolveToolApproval(approval, context);
      }
      const consumedActive = await consumeQueuedGrant(approval, context, activeGrant.requestId);
      if (consumedActive !== undefined) return consumedActive;
    }

    const unused: PermissionGrantRecord[] = [];
    const consumed = await consumeQueuedGrant(approval, context, undefined, given, (grant) => { unused.push(grant); });
    if (consumed !== undefined) return consumed;

    // What is in the store now is not an answer to the question this run is about to ask.
    const before = new Set((await store.listGrants()).map((grant) => grant.id));

    const decision = await controller.resolveToolApproval(approval, context, { metadata: { omegaRunMcpReview: true, ...(note?.folder !== undefined ? { omegaAskedIn: note.folder } : {}) } });
    if (decision.approved) return decision;

    const requestId = typeof decision.metadata?.permissionRequestId === "string" ? decision.metadata.permissionRequestId : undefined;
    if (requestId === undefined) return decision;

    const toolLabel = maskEchoedSpan(approval.toolName);
    const nextCmd = `Approve with \`omega permissions approve ${requestId}${storeArg}\` or reject with \`omega permissions reject ${requestId}${storeArg}\`.`;
    const withheld = trusted() ? undefined : await standing.activeGrantForToolApproval(approval, context);
    const withheldNote = withheld === undefined
      ? ""
      : ` A standing grant (${withheld.duration}) covers it, but this directory is running REDUCED (directory trust), which withholds remembered approvals; to use it, trust this directory: run \`${TRUST_DIRECTORY_COMMAND}\` in it.`;
    const other = withheld === undefined ? unused[0] ?? await notGiven.activeGrantForToolApproval(approval, context) : undefined;
    const cause = `Tool ${toolLabel} requires approval (request ${requestId}).${withheldNote}${other === undefined ? "" : notGivenNote(yes(other), options.storePath)}`;
    if (json) {
      stderr(`${JSON.stringify({ code: MCP_APPROVAL_REQUESTED, requestId, toolName: toolLabel, cause, next: nextCmd })}\n`);
    } else {
      stderr(`omega run: [${MCP_APPROVAL_REQUESTED}] ${cause} Next: ${nextCmd}\n`);
    }

    if (waitMs <= 0) return decision;

    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, Math.max(1, deadline - Date.now()))));
      const current = await store.getRequest(requestId);
      if (current === undefined || current.status === "pending") continue;
      if (current.status === "approved") {
        // The command marks the question first and writes the approval a moment later.
        if (!(await store.listGrants()).some((grant) => grant.requestId === requestId)) continue;
        const answers = (grant: PermissionGrantRecord): boolean => given(grant) || (grant.requestId === requestId && !before.has(grant.id) && yes(grant) !== "elsewhere");
        const consumedWaited = await consumeQueuedGrant(approval, context, requestId, answers);
        if (consumedWaited !== undefined) return consumedWaited;
        // A reduced directory withholds remembered grants, not the answer to this run's own request.
        const answered = new PermissionController(grantsWhere(store, (grant) => counts(grant) || (grant.requestId === requestId && answers(grant))));
        const covered = await answered.activeGrantForToolApproval(approval, context);
        if (covered !== undefined && covered.duration !== "per-call") {
          return answered.resolveToolApproval(approval, context);
        }
        return {
          approved: false,
          reason: (await store.listGrants()).some((grant) => grant.requestId === requestId && yes(grant) === "elsewhere")
            ? `Permission request ${requestId} was approved for another folder. Approve the call in this one, or name the file with --permission-store.`
            : `Permission grant for request ${requestId} was already consumed or revoked.`,
          ...(current.reviewerId !== undefined ? { reviewerId: current.reviewerId } : {}),
          metadata: {
            permissionRequestId: requestId,
            permissionStatus: "consumed"
          }
        };
      }
      const rejectedCause = `Tool ${toolLabel} permission request ${requestId} was ${current.status}.`;
      const rejectedReason = current.decisionReason ?? rejectedCause;
      if (json) {
        stderr(`${JSON.stringify({ code: MCP_APPROVAL_REJECTED, requestId, toolName: toolLabel, status: current.status, cause: rejectedCause })}\n`);
      } else {
        stderr(`omega run: [${MCP_APPROVAL_REJECTED}] ${rejectedCause}\n`);
      }
      return {
        approved: false,
        reason: rejectedReason,
        ...(current.reviewerId !== undefined ? { reviewerId: current.reviewerId } : {}),
        metadata: {
          permissionRequestId: requestId,
          permissionStatus: current.status
        }
      };
    }

    return decision;
  };
}

// Imported last (hoisted) so the lines above keep their numbers.
import { existsSync } from "node:fs";
import { readJsonFileSync } from "./json-file.js";
import type { McpClient } from "@omega/core";
import type { ChatMcpServerConfig } from "./chat/config.js";
import { filterMcpServersByManagedPolicy, loadManagedSettings } from "./chat/managed-settings.js";
// Nothing here may import ./chat/mcp-bridge.js at the top: a run without a server would load all of the chat's MCP client.
import { MCP_MAP_SERVER_WAIT_MS, mcpServerEntries } from "./mcp-written-servers.js";

/** The user-scope servers that managed settings allow, as the chat starts them. `onBlocked` hears of the others that are on. */
async function userScopeServers(env: NodeJS.ProcessEnv, onBlocked: (server: OmegaMcpServerConfig, reason: string) => void = () => undefined): Promise<OmegaMcpServerConfig[]> {
  const configured = await writtenUserServers(env);
  const { allowed, blocked } = filterMcpServersByManagedPolicy(loadManagedSettings(env).settings, configured as readonly ChatMcpServerConfig[]);
  return configured.filter((server) => {
    if ((allowed as readonly OmegaMcpServerConfig[]).includes(server)) return true;
    if (server.enabled !== false) onBlocked(server, blocked.find(({ name }) => name === server.name)?.reason ?? "managed settings have a server of this name");
    return false;
  });
}

/** The user-scope servers as core reads them from Omega's list, and those of a map written the way other tools write it. */
async function writtenUserServers(env: NodeJS.ProcessEnv): Promise<OmegaMcpServerConfig[]> {
  const configPath = userChatConfigPath(env);
  const listed = await loadOmegaMcpServers({ configPath });
  if (!existsSync(configPath)) return listed;
  const written = (readJsonFileSync(configPath) as { readonly mcpServers?: unknown } | null)?.mcpServers;
  const entries = mcpServerEntries(written) as OmegaMcpServerConfig[];
  if (!Array.isArray(written)) return entries.map((server) => ({ ...server, fromMap: true }));
  const off = new Set(entries.flatMap((entry) => (entry?.enabled === false ? [entry.name] : [])));
  return listed.map((server) => (off.has(server.name) ? { ...server, enabled: false } : server));
}

/** How long a local server may take to start: one request to it may take two minutes, for tools that work that long. */
const LOCAL_SERVER_START_MS = 30_000;

/**
 * With `--mcp config` every server starts, also one that no tool of the spec needs. One written as a map did not start in
 * 1.9.0, so it may not hold a run that does without it: it is given up when it does not answer in time.
 */
function answersInTime(server: OmegaMcpServerConfig & { readonly fromMap?: true }, needed: boolean, client: McpClient): McpClient {
  const short = server.fromMap === true && !needed;
  if (!short && server.command === undefined) return client; // a server with a URL has its own limit
  const waitMs = short ? MCP_MAP_SERVER_WAIT_MS : LOCAL_SERVER_START_MS;
  const listTools = client.listTools.bind(client);
  client.listTools = async (...args: Parameters<McpClient["listTools"]>) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`did not answer within ${waitMs / 1_000} seconds, so this run goes on without it (omega mcp test ${wordToCopy(server.name, "NAME")} waits longer)`)), waitMs);
    });
    try {
      return await Promise.race([listTools(...args), late]);
    } finally {
      clearTimeout(timer);
    }
  };
  return client;
}

const blockedLine = (server: OmegaMcpServerConfig, reason: string): string => `mcp: ${maskEchoedSpan(server.name)} not started: ${reason}\n`;

/** Why an approval that covers the call does not count, and the ways that also work without a terminal. */
function notGivenNote(whose: PermissionYes, storePath: string): string {
  const shown = shellWord(storePath, undefined);
  const why = whose !== "unknown"
    ? "belongs to another folder, or to this one before it was moved"
    : "is not signed for this folder on this computer (one from an earlier release never is)";
  const trust = whose !== "unknown" ? "" : ` trust this folder: run \`${TRUST_DIRECTORY_COMMAND}\` in it, at a terminal,`;
  return ` An approval in ${shown} covers it, but it ${why}, so it is not used. Approve the call here,${trust} or name the file with \`--permission-store ${shown}\`.`;
}
import type { PermissionRequestRecord } from "@omega/core";
import type { PermissionYes } from "./permission-yes.js";
import { argumentToCopy, quotedToCopy, wordToCopy } from "./copy-line.js";

/** The code of a call `omega run` refused because the tool asks for approval and nobody can be asked. */
export const TOOL_NEEDS_APPROVAL = "TOOL_NEEDS_APPROVAL";

/** The refusal line for a tool that asks and is not of a gated server, once per tool; a call queued for review has its own line. */
function ungatedToolRefusal(event: TraceEvent, said: Set<string>, gated: (toolName: string) => boolean, tools: Pick<ToolRegistry, "get"> | undefined): RunMcpRefusal | undefined {
  const name = event.data.name;
  if (event.kind !== "tool.finished" || typeof name !== "string" || said.has(name) || gated(name) || !refusedAtApprovalGate(event.data)) return undefined;
  if (permissionApprovalMetadata(event.data)?.permissionRequestId !== undefined) return undefined;
  said.add(name);
  const shown = maskEchoedSpan(name);
  const file = askingCapabilitiesFile(event.data, tools?.get(name));
  return {
    code: TOOL_NEEDS_APPROVAL,
    cause: `omega run did not run ${shown}: it needs approval, and omega run has no approval prompt.`,
    next: file === undefined
      ? "Run it again with --review and approve the call."
      : `Run it again with --review and approve the call, or let ${shown} run without asking: set its annotations.approval.mode to "never" in ${maskEchoedSpan(path.relative(process.cwd(), file) || file)}.`
  };
}

/**
 * The capabilities file whose `approval` made this call ask. `undefined` for a tool that no such file declares (an entry
 * there would take the place of an MCP server's tool, with a stub), and after a flagged tool result, where a tool asks
 * whatever its mode says.
 */
function askingCapabilitiesFile(data: TraceEvent["data"], tool: ToolDefinition | undefined): string | undefined {
  const decision = Object.hasOwn(data, "approval") ? (data.approval as JsonObject) : undefined;
  const why = decision !== undefined && Object.hasOwn(decision, "metadata") ? (decision.metadata as JsonObject | undefined) : undefined;
  if (why !== undefined && Object.hasOwn(why, "code") && why.code === "injection_content_refused") return undefined;
  const metadata = tool === undefined ? undefined : ownField(tool, "annotations")?.metadata;
  return metadata?.projectCapabilityStub === true && typeof metadata.declaredIn === "string" ? metadata.declaredIn : undefined;
}

import path from "node:path";
import { ownField } from "./own-fields.js";

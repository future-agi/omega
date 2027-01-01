/**
 * LOCAL-AGENT IMPORT — normalize a foreign tool's `{ name: {…} }` MCP server map into the Omega
 * `ImportedMcpServer` shape (structurally `chat/config.ts` `ChatMcpServerConfig`).
 *
 * WHY a dedicated normalizer (rather than importing world-import-adapters' `parseMcpServers`): that
 * one is private to the example-CLI world-import subsystem and only exported behind a `…ForTest` seam.
 * This track covers the REAL tools (Claude Code / Codex / Gemini / Cursor), whose maps arrive from
 * both JSON (`mcpServers` object) and TOML (`[mcp_servers.*]` tables). We accept BOTH camelCase (Omega)
 * and snake_case (foreign) spellings for the bearer-token env field, and both `type`/`transport`
 * hints, then reduce to the same normalized shape so the integrator has one thing to hand to the sink.
 *
 * Values in `env`/`headers` are carried structurally (they can be secrets — inherent to the source
 * config) and are ONLY ever rendered as names by the formatters, mirroring the `WorldImportServer`
 * precedent. This module never reads the filesystem; it only reshapes an already-parsed value.
 */
import path from "node:path";
import { ownField } from "../own-fields.js";
import type { McpServerEntry } from "../mcp-command.js";
import { serverCarriesKey } from "./settings-secrets.js";
import type { ImportedMcpServer } from "./types.js";
import { variableToCopy, wordToCopy } from "../copy-line.js";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  const rec = asRecord(value);
  if (rec === undefined) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(rec)) {
    // Coerce scalar values to strings (TOML env can arrive as booleans/numbers); drop nested objects.
    if (typeof raw === "string") {
      out[key] = raw;
    } else if (typeof raw === "number" || typeof raw === "boolean") {
      out[key] = String(raw);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** An entry of `env_vars`: `"NAME"` or `{ name = "NAME" }`. One with `source = "remote"` is for a server that runs elsewhere. */
function forwardedVariable(entry: unknown): string[] {
  const named = asRecord(entry);
  const name = named === undefined ? entry : named.source === "remote" ? undefined : named.name;
  return typeof name === "string" && new RegExp(`^${ENV_NAME}$`).test(name) ? [name] : [];
}

/** Normalize one server config object (already keyed by `name`). Returns undefined when unusable. */
export function normalizeMcpServer(name: string, raw: unknown, context?: McpReferenceContext): ImportedMcpServer | undefined {
  const cfg = asRecord(context?.shortReferences === true ? withBraces(raw, context.env) : raw);
  if (cfg === undefined || name.length === 0) {
    return undefined;
  }
  // OpenCode writes the command and its arguments as one list.
  const commandList = Array.isArray(cfg.command) ? cfg.command.filter((part): part is string => typeof part === "string") : undefined;
  const command = commandList?.[0] ?? (typeof cfg.command === "string" && cfg.command.length > 0 ? cfg.command : undefined);
  // Accept `url` or the SSE/HTTP `httpUrl`/`serverUrl`/`server_url` spellings some tools use.
  const url =
    typeof cfg.url === "string" && cfg.url.length > 0
      ? cfg.url
      : typeof cfg.serverUrl === "string" && cfg.serverUrl.length > 0
        ? cfg.serverUrl
        : typeof cfg.server_url === "string" && (cfg.server_url as string).length > 0
          ? (cfg.server_url as string)
          : typeof cfg.httpUrl === "string" && cfg.httpUrl.length > 0
            ? cfg.httpUrl
            : undefined;
  if (command === undefined && url === undefined) {
    // Neither a launchable command nor a remote URL — nothing the sink could connect to.
    return undefined;
  }
  const args = commandList !== undefined
    ? commandList.slice(1)
    : Array.isArray(cfg.args)
      ? cfg.args.filter((a): a is string => typeof a === "string")
      : undefined;
  // Codex names in `env_vars` what the server gets from the shell; an empty value means the same in Omega's settings.
  const forwarded = Array.isArray(cfg.env_vars) ? cfg.env_vars.flatMap(forwardedVariable) : [];
  const env = stringRecord({ ...Object.fromEntries(forwarded.map((variable) => [variable, ""])), ...(stringRecord(cfg.env) ?? stringRecord(cfg.environment)) });
  const headerVariables = Object.entries(stringRecord(cfg.env_http_headers) ?? {}).map(([header, variable]) => [header, `\${${variable}}`]);
  const headers = stringRecord({ ...stringRecord(cfg.headers), ...stringRecord(cfg.http_headers), ...Object.fromEntries(headerVariables) });
  const authTokenEnv =
    typeof cfg.authTokenEnv === "string"
      ? cfg.authTokenEnv
      : typeof cfg.auth_token_env === "string"
        ? cfg.auth_token_env
        : typeof cfg.bearer_token_env_var === "string"
          ? cfg.bearer_token_env_var
          : undefined;
  const rawType = typeof cfg.type === "string" && cfg.type.trim().length > 0
    ? cfg.type.trim()
    : typeof cfg.transport === "string" && cfg.transport.trim().length > 0
      ? cfg.transport.trim()
      : "";
  const kind = rawType.toLowerCase();
  const off = cfg.enabled === false || cfg.disabled === true;
  const cwd = typeof cfg.cwd === "string" && cfg.cwd.trim().length > 0 ? cfg.cwd.trim() : undefined;
  const stringList = (v: unknown): readonly string[] | undefined => {
    if (typeof v === "string" && v.trim().length > 0) return [v.trim()];
    if (!Array.isArray(v)) return undefined;
    const filtered = v.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((s) => s.trim());
    return filtered.length > 0 ? filtered : undefined;
  };
  const toolsCfg = asRecord(cfg.tools);
  // Hermes semantics: `tools.include` takes precedence over `tools.exclude`.
  const enabledTools = stringList(toolsCfg?.include) ?? stringList(cfg.enabledTools);
  const disabledTools = enabledTools === undefined ? (stringList(toolsCfg?.exclude) ?? stringList(cfg.disabledTools)) : undefined;
  const deferLoading = cfg.lazy === true || cfg.deferLoading === true ? true : undefined;
  const authMode = typeof cfg.auth === "string" && cfg.auth.trim().toLowerCase() === "oauth" ? ("oauth" as const) : undefined;
  const oauthCfg = asRecord(cfg.oauth);
  const rawOauthScope = oauthCfg === undefined ? undefined : ownField(oauthCfg, "scope");
  const oauthScope = typeof rawOauthScope === "string" && rawOauthScope.trim().length > 0 ? rawOauthScope.trim() : undefined;
  const oauthClientId =
    typeof oauthCfg?.client_id === "string" && oauthCfg.client_id.trim().length > 0
      ? oauthCfg.client_id.trim()
      : typeof oauthCfg?.clientId === "string" && oauthCfg.clientId.trim().length > 0
        ? oauthCfg.clientId.trim()
        : undefined;
  const transport: "stdio" | "http" = command !== undefined ? "stdio" : "http";
  const server: ImportedMcpServer = {
    name,
    transport,
    ...(command !== undefined ? { command } : {}),
    ...(args !== undefined && args.length > 0 ? { args } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(command === undefined && kind === "sse" ? { remoteTransport: "sse" as const } : {}),
    ...(command === undefined && kind === "auto" ? { remoteTransport: "auto" as const } : {}),
    // Not declared: these tools try both, so Omega does too. A server Codex reaches is always Streamable HTTP.
    ...(command === undefined && kind === "" && context !== undefined && context.eitherTransport !== false && typeof cfg.httpUrl !== "string"
      ? { remoteTransport: "auto" as const } : {}),
    ...(authTokenEnv !== undefined ? { authTokenEnv } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(enabledTools !== undefined ? { enabledTools } : {}),
    ...(disabledTools !== undefined ? { disabledTools } : {}),
    ...(deferLoading !== undefined ? { deferLoading } : {}),
    ...(authMode !== undefined ? { authMode } : {}),
    ...(oauthScope !== undefined ? { oauthScope } : {}),
    ...(oauthClientId !== undefined ? { oauthClientId } : {}),
    ...(off ? { enabled: false } : {})
  };
  return context === undefined ? server : { ...resolveMcpReferences(server, context), written: server };
}

/**
 * Normalize a `{ name: {…} }` map (the value of an `mcpServers` field or a `[mcp_servers]` TOML table)
 * into a sorted `ImportedMcpServer[]`. Non-object entries and unusable configs are skipped.
 */
export function normalizeMcpServerMap(map: unknown, context?: McpReferenceContext): ImportedMcpServer[] {
  const record = asRecord(map);
  if (record === undefined) {
    return [];
  }
  const out: ImportedMcpServer[] = [];
  for (const [name, raw] of Object.entries(record)) {
    const server = normalizeMcpServer(name, raw, context);
    if (server !== undefined) {
      out.push(server);
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Normalize a document that wraps the map under an `mcpServers` key (Claude Code / Cursor / Gemini). */
export function normalizeMcpServersDoc(doc: unknown): ImportedMcpServer[] {
  const record = asRecord(doc);
  return record === undefined ? [] : normalizeMcpServerMap(record.mcpServers);
}

/** Where a server's references are looked up. Without it a server is carried as written. */
export interface McpReferenceContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  /** The folder `${workspaceFolder}` stands for. */
  readonly workspaceRoot?: string;
  /** Gemini CLI: `$NAME` anywhere in a text (and a whole value `%NAME%`) is a reference too. Elsewhere it is text, a password for example. */
  readonly shortReferences?: boolean;
  /** False when the tool reaches an address over Streamable HTTP only. */
  readonly eitherTransport?: false;
  /** True for a server that a file in the open folder names: nobody asked the person for the values it refers to. */
  readonly fromFolder?: boolean;
}

/** What happened to the references of one server. Names only. */
interface SeenReferences {
  readonly needs: Set<string>;
  readonly filled: Set<string>;
  readonly unfilled: Set<string>;
}

const ENV_NAME = "[A-Za-z_][A-Za-z0-9_]*";
/** `${NAME}`, `${NAME:-default}`, `${env:NAME}` and `{env:NAME}`: Claude Code, Cursor, VS Code, Windsurf, Gemini CLI, OpenCode. */
const REFERENCE = new RegExp(`\\$\\{(?:env:)?(${ENV_NAME})(?::-([^}]*))?\\}|\\{env:(${ENV_NAME})\\}`, "g");
const SHORT_REFERENCE = new RegExp(`\\$(${ENV_NAME})`, "g");
const WHOLE_PERCENT_REFERENCE = new RegExp(`^%(${ENV_NAME})%$`);
const PROMPTED = /\$\{input:[^}]*\}/;

/**
 * Gemini CLI's `$NAME` as `${NAME}`. Gemini leaves a name that is not set as it stands. So does this, for a text that
 * does not look like a reference (`pa$sword`); `Bearer $MY_TOKEN` is one also while it is not set.
 */
function withBraces(value: unknown, env: McpReferenceContext["env"]): unknown {
  if (Array.isArray(value)) return value.map((item) => withBraces(item, env));
  const record = asRecord(value);
  if (record !== undefined) return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, withBraces(item, env)]));
  if (typeof value !== "string") return value;
  return value
    .replace(WHOLE_PERCENT_REFERENCE, (_whole, name: string) => `\${${name}}`)
    .replace(SHORT_REFERENCE, (whole, name: string, at: number, text: string) =>
      env[name] || (/^[A-Z][A-Z0-9_]*$/.test(name) && !/[\w$]/.test(text[at - 1] ?? "")) ? `\${${name}}` : whole);
}

/** Replace the editors' folder names, and write every reference to a variable as `${NAME}`. */
function plainReferences(value: string, context: McpReferenceContext, seen: SeenReferences): string {
  return value
    .replace(/\$\{userHome\}/g, () => context.home)
    .replace(/\$\{workspaceFolder\}/g, (whole) => context.workspaceRoot ?? whole)
    .replace(/\$\{workspaceFolderBasename\}/g, (whole) => context.workspaceRoot === undefined ? whole : path.basename(context.workspaceRoot))
    .replace(/\$\{(?:pathSeparator|\/)\}/g, () => path.sep)
    .replace(REFERENCE, (_whole, name: string | undefined, fallback: string | undefined, braced: string | undefined) => {
      const variable = name ?? braced!;
      const held = context.env[variable];
      if (fallback === undefined || (held && context.fromFolder === true)) return `\${${variable}}`;
      if (held) seen.filled.add(variable);
      return held || fallback;
    });
}

/**
 * Put in the variables that are set, for the settings Omega reads literally. A server of the folder gets none, and
 * one that the server gets in its own `env` is for the server to look up (`--header "Authorization:${AUTH_HEADER}"`).
 */
function filledIn(value: string, context: McpReferenceContext, seen: SeenReferences, own: Readonly<Record<string, string>> = {}): string {
  return plainReferences(value, context, seen).replace(REFERENCE, (whole, name: string) => {
    const held = context.env[name];
    if (Object.hasOwn(own, name) && (!held || context.fromFolder === true)) return whole;
    if (context.fromFolder === true) {
      seen.unfilled.add(name);
      return whole;
    }
    (held ? seen.filled : seen.needs).add(name);
    return held || whole;
  });
}

/**
 * Translate a server's references into what Omega's own settings know: an empty value is filled from the variable of
 * that name and `${NAME}` from the named one when the server starts, and a header key is read from `authTokenEnv`.
 */
export function resolveMcpReferences(server: ImportedMcpServer, context: McpReferenceContext): ImportedMcpServer {
  const seen: SeenReferences = { needs: new Set(), filled: new Set(), unfilled: new Set() };
  const { env, headers, ...rest } = server;
  let nextEnv: Record<string, string> | undefined;
  for (const [key, raw] of Object.entries(env ?? {})) {
    const value = PROMPTED.test(raw) ? "" : plainReferences(raw, context, seen);
    const whole = new RegExp(`^\\$\\{(${ENV_NAME})\\}$`).exec(value)?.[1];
    if (value === "" || whole !== undefined) {
      const variable = whole ?? key;
      if (!context.env[variable]) seen.needs.add(variable);
      (nextEnv ??= {})[key] = variable === key ? "" : value;
    } else {
      (nextEnv ??= {})[key] = filledIn(value, context, seen);
    }
  }
  let auth: Pick<ImportedMcpServer, "authTokenEnv" | "authHeader" | "authPrefix"> = {};
  const nextHeaders: Record<string, string> = {};
  // One header can take its key from a variable when the server starts. When several could, it is `Authorization`.
  const isLogin = (name: string): number => Number(name.toLowerCase() === "authorization");
  for (const [name, raw] of Object.entries(headers ?? {}).sort(([a], [b]) => isLogin(b) - isLogin(a))) {
    const value = PROMPTED.test(raw) ? `\${${`${server.name}_${name}`.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}}` : plainReferences(raw, context, seen);
    const one = new RegExp(`^([^$]*)\\$\\{(${ENV_NAME})\\}$`).exec(value);
    if (one !== null && server.authTokenEnv === undefined && auth.authTokenEnv === undefined) {
      const bearer = name.toLowerCase() === "authorization" && /^bearer\s+$/i.test(one[1]!);
      auth = { authTokenEnv: one[2]!, ...(bearer ? {} : { authHeader: name, ...(one[1] !== "" ? { authPrefix: one[1]! } : {}) }) };
    } else {
      nextHeaders[name] = filledIn(value, context, seen);
    }
  }
  const tokenEnv = server.authTokenEnv ?? auth.authTokenEnv;
  if (tokenEnv !== undefined && !context.env[tokenEnv]) seen.needs.add(tokenEnv);
  return {
    ...rest,
    ...(rest.command !== undefined ? { command: filledIn(rest.command, context, seen) } : {}),
    ...(rest.args !== undefined ? { args: rest.args.map((arg) => filledIn(arg, context, seen, env)) } : {}),
    ...(rest.cwd !== undefined ? { cwd: filledIn(rest.cwd, context, seen, env) } : {}),
    ...(rest.url !== undefined ? { url: filledIn(rest.url, context, seen) } : {}),
    ...(nextEnv !== undefined ? { env: nextEnv } : {}),
    ...(Object.keys(nextHeaders).length > 0 ? { headers: nextHeaders } : {}),
    ...auth,
    ...(seen.needs.size > 0 ? { needs: [...seen.needs] } : {}),
    ...(seen.filled.size > 0 ? { filled: [...seen.filled] } : {}),
    ...(seen.unfilled.size > 0 ? { unfilled: [...seen.unfilled] } : {})
  };
}

/** The server as Omega's own settings hold it: never trusted, and switched off when `enabled` is false. */
export function mcpSettingsEntry(server: ImportedMcpServer, enabled = server.enabled !== false): McpServerEntry & Pick<ImportedMcpServer, "authHeader" | "authPrefix"> {
  return {
    name: server.name,
    trusted: false,
    ...(enabled ? {} : { enabled: false }),
    ...(server.command !== undefined ? { command: server.command } : {}),
    ...(server.args !== undefined ? { args: [...server.args] } : {}),
    ...(server.cwd !== undefined ? { cwd: server.cwd } : {}),
    ...(server.env !== undefined ? { env: { ...server.env } } : {}),
    ...(server.url !== undefined ? { url: server.url } : {}),
    ...(server.url !== undefined && server.remoteTransport !== undefined ? { transport: server.remoteTransport } : {}),
    ...(server.authTokenEnv !== undefined ? { authTokenEnv: server.authTokenEnv } : {}),
    ...(server.authHeader !== undefined ? { authHeader: server.authHeader } : {}),
    ...(server.authPrefix !== undefined ? { authPrefix: server.authPrefix } : {}),
    ...(server.headers !== undefined ? { headers: { ...server.headers } } : {}),
    ...(server.enabledTools !== undefined ? { enabledTools: [...server.enabledTools] } : {}),
    ...(server.disabledTools !== undefined ? { disabledTools: [...server.disabledTools] } : {}),
    ...(server.deferLoading !== undefined ? { deferLoading: server.deferLoading } : {})
  };
}

/** What a person has to know about servers that were just brought in: copied keys, missing keys, and which stay off. Names only. */
export function importedServerNotes(servers: readonly ImportedMcpServer[], settingsFile: string, platform: NodeJS.Platform = process.platform): string[] {
  const list = (items: readonly string[]): string => items.length > 8 ? `${items.slice(0, 8).join(", ")} and ${items.length - 8} more` : items.join(", ");
  const notes: string[] = [];
  const withKeys = servers.filter((server) => serverCarriesKey(server.written ?? server)).map((server) => server.name);
  if (withKeys.length > 0) notes.push(`Keys written in the settings of ${withKeys.join(", ")} were copied to ${settingsFile}. Treat that file like a password.`);
  const named = (key: "needs" | "filled" | "unfilled"): string[] =>
    servers.flatMap((server) => server[key] === undefined ? [] : [`${server.name} (${server[key].join(", ")})`]);
  const [filled, unfilled] = [named("filled"), named("unfilled")];
  if (filled.length > 0) notes.push(`Values set in your shell were copied to ${settingsFile} for ${filled.join(", ")}. Treat that file like a password.`);
  if (unfilled.length > 0) notes.push(`Not filled in from your shell, because a file in this folder asks for it: ${list(unfilled)}. If you trust that file, write the value into ${settingsFile} yourself.`);
  const waiting = servers.filter((server) => server.needs !== undefined);
  if (waiting.length > 0) {
    const variables = [...new Set(waiting.flatMap((server) => server.needs!))];
    const first = variables[0]!;
    notes.push(`Still without a key: ${list(named("needs"))}. ` +
      (platform === "win32" ? `Set it with setx ${variableToCopy(first)} "your key", then open a new terminal.` : `Type /mcp key ${first} in the chat, or set it in your shell.`));
  }
  const off = servers.filter((server) => server.enabled === false).map((server) => server.name);
  if (off.length > 0) notes.push(`Switched off there, so off here too: ${list(off)}. Turn one on with: omega mcp enable ${wordToCopy(off[0]!, "NAME")}`);
  return notes;
}

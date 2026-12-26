/**
 * Zero-dependency MCP client configuration and one-line setup generators
 * for Claude Code, Cursor, Codex, Antigravity, Windsurf, and VS Code.
 */

export type McpClientId =
  | "claude-code"
  | "cursor"
  | "codex"
  | "antigravity"
  | "windsurf"
  | "vscode";

export type McpTransportMode = "stdio" | "http";

export interface SwarmMcpClientConfigOptions {
  readonly serverName?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly httpUrl?: string;
  readonly authTokenEnvVar?: string;
  readonly transport?: McpTransportMode;
}

export interface GeneratedMcpClientConfig {
  readonly client: McpClientId;
  readonly displayName: string;
  readonly transport: McpTransportMode;
  readonly configPath: string;
  readonly format: "shell" | "json" | "toml";
  readonly oneLineCommand: string;
  readonly configText: string;
  readonly installLink?: string;
}

const DEFAULT_SERVER_NAME = "omega-swarm";
const DEFAULT_COMMAND = "npx";
const DEFAULT_ARGS = Object.freeze(["-y", "@future-agi/omega-swarm", "mcp", "--stdio"]);
const DEFAULT_HTTP_URL = "http://127.0.0.1:4318/mcp";
const DEFAULT_AUTH_ENV_VAR = "OMEGA_SWARM_MCP_TOKEN";

function ownField<T extends object, K extends keyof T>(obj: T, key: K): T[K] | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function quoteShellArg(arg: string): string {
  if (/^[A-Za-z0-9_./:@=-]+$/.test(arg)) return arg;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function encodeBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

function buildStdioServerEntry(command: string, args: readonly string[]): Record<string, unknown> {
  return {
    command,
    args: [...args],
  };
}

function buildHttpServerEntry(
  httpUrl: string,
  authTokenEnvVar: string,
): Record<string, unknown> {
  return {
    type: "http",
    url: httpUrl,
    headers: {
      Authorization: `Bearer \${${authTokenEnvVar}}`,
    },
  };
}

/** Generate setup config, 1-line CLI command, and deep-link for one MCP client. */
export function generateMcpClientConfig(
  client: McpClientId,
  options: SwarmMcpClientConfigOptions = {},
): GeneratedMcpClientConfig {
  const serverName = ownField(options, "serverName") ?? DEFAULT_SERVER_NAME;
  const command = ownField(options, "command") ?? DEFAULT_COMMAND;
  const args = ownField(options, "args") ?? DEFAULT_ARGS;
  const httpUrl = ownField(options, "httpUrl") ?? DEFAULT_HTTP_URL;
  const authTokenEnvVar = ownField(options, "authTokenEnvVar") ?? DEFAULT_AUTH_ENV_VAR;
  const transport = ownField(options, "transport") ?? "stdio";

  const stdioEntry = buildStdioServerEntry(command, args);
  const httpEntry = buildHttpServerEntry(httpUrl, authTokenEnvVar);
  const activeEntry = transport === "http" ? httpEntry : stdioEntry;
  const stdioShell = [command, ...args].map(quoteShellArg).join(" ");

  switch (client) {
    case "claude-code": {
      const oneLineCommand =
        transport === "http"
          ? `claude mcp add --transport http -s user ${quoteShellArg(serverName)} ${quoteShellArg(httpUrl)} --header "Authorization: Bearer $${authTokenEnvVar}"`
          : `claude mcp add -s user ${quoteShellArg(serverName)} -- ${stdioShell}`;
      const configText = `${JSON.stringify({ mcpServers: { [serverName]: activeEntry } }, null, 2)}\n`;
      return {
        client,
        displayName: "Claude Code",
        transport,
        configPath: ".mcp.json",
        format: "json",
        oneLineCommand,
        configText,
      };
    }

    case "cursor": {
      const configText = `${JSON.stringify({ mcpServers: { [serverName]: activeEntry } }, null, 2)}\n`;
      const deepLinkPayload = encodeBase64(JSON.stringify(activeEntry));
      const installLink = `cursor://anysphere.cursor-deeplink/mcp/install?name=${encodeURIComponent(serverName)}&config=${encodeURIComponent(deepLinkPayload)}`;
      const oneLineCommand = `mkdir -p .cursor && cat > .cursor/mcp.json <<'EOF'\n${configText}EOF`;
      return {
        client,
        displayName: "Cursor",
        transport,
        configPath: ".cursor/mcp.json",
        format: "json",
        oneLineCommand,
        configText,
        installLink,
      };
    }

    case "codex": {
      const tomlArgs = args.map((item) => JSON.stringify(item)).join(", ");
      const configText =
        transport === "http"
          ? [
              `[mcp_servers.${JSON.stringify(serverName)}]`,
              `url = ${JSON.stringify(httpUrl)}`,
              `bearer_token_env_var = ${JSON.stringify(authTokenEnvVar)}`,
              "",
            ].join("\n")
          : [
              `[mcp_servers.${JSON.stringify(serverName)}]`,
              `command = ${JSON.stringify(command)}`,
              `args = [${tomlArgs}]`,
              "",
            ].join("\n");
      const oneLineCommand =
        transport === "http"
          ? `codex mcp add ${quoteShellArg(serverName)} --url ${quoteShellArg(httpUrl)} --bearer-token-env-var ${quoteShellArg(authTokenEnvVar)}`
          : `codex mcp add ${quoteShellArg(serverName)} -- ${stdioShell}`;
      return {
        client,
        displayName: "Codex",
        transport,
        configPath: "~/.codex/config.toml",
        format: "toml",
        oneLineCommand,
        configText,
      };
    }

    case "antigravity": {
      const entry =
        transport === "http"
          ? {
              serverUrl: httpUrl,
              headers: {
                Authorization: `Bearer \${${authTokenEnvVar}}`,
              },
            }
          : stdioEntry;
      const configText = `${JSON.stringify({ mcpServers: { [serverName]: entry } }, null, 2)}\n`;
      const oneLineCommand = `mkdir -p "$HOME/.gemini/antigravity" && cat > "$HOME/.gemini/antigravity/mcp_config.json" <<'EOF'\n${configText}EOF`;
      return {
        client,
        displayName: "Antigravity",
        transport,
        configPath: "~/.gemini/antigravity/mcp_config.json",
        format: "json",
        oneLineCommand,
        configText,
      };
    }

    case "windsurf": {
      const entry =
        transport === "http"
          ? {
              serverUrl: httpUrl,
              headers: {
                Authorization: `Bearer \${${authTokenEnvVar}}`,
              },
            }
          : stdioEntry;
      const configText = `${JSON.stringify({ mcpServers: { [serverName]: entry } }, null, 2)}\n`;
      const oneLineCommand = `mkdir -p "$HOME/.codeium/windsurf" && cat > "$HOME/.codeium/windsurf/mcp_config.json" <<'EOF'\n${configText}EOF`;
      return {
        client,
        displayName: "Windsurf",
        transport,
        configPath: "~/.codeium/windsurf/mcp_config.json",
        format: "json",
        oneLineCommand,
        configText,
      };
    }

    case "vscode": {
      const serverDef =
        transport === "http"
          ? {
              name: serverName,
              type: "http",
              url: httpUrl,
              headers: {
                Authorization: `Bearer \${env:${authTokenEnvVar}}`,
              },
            }
          : {
              name: serverName,
              type: "stdio",
              command,
              args: [...args],
            };
      const configText = `${JSON.stringify({ servers: { [serverName]: serverDef } }, null, 2)}\n`;
      const installLink = `vscode:mcp/install?${encodeURIComponent(JSON.stringify(serverDef))}`;
      const oneLineCommand = `mkdir -p .vscode && cat > .vscode/mcp.json <<'EOF'\n${configText}EOF`;
      return {
        client,
        displayName: "VS Code",
        transport,
        configPath: ".vscode/mcp.json",
        format: "json",
        oneLineCommand,
        configText,
        installLink,
      };
    }
  }
}

export const ALL_MCP_CLIENTS: readonly McpClientId[] = Object.freeze([
  "claude-code",
  "cursor",
  "codex",
  "antigravity",
  "windsurf",
  "vscode",
]);

/** Generate setup configurations for every supported MCP client. */
export function generateAllMcpClientConfigs(
  options: SwarmMcpClientConfigOptions = {},
): readonly GeneratedMcpClientConfig[] {
  return ALL_MCP_CLIENTS.map((client) => generateMcpClientConfig(client, options));
}

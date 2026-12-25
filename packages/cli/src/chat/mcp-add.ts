/**
 * Pure parser for the in-chat `/mcp add` command (Phase MCP slice 1). Turns the raw arg list (everything
 * after `/mcp add`) into a real `McpServerEntry`, OR a friendly error string. Kept pure + standalone so it
 * is unit-testable without the TUI: the live controller calls this, then writes the entry through the SAME
 * `addMcpServer` writer the `omega mcp add` CLI uses.
 *
 * Supported forms:
 *   /mcp add <name> <command> [args…] [--cwd DIR] [--env K=V …]  → stdio transport
 *   /mcp add <name> --url <url> [--header K=V …] [--token-env VAR]  → http (Streamable-HTTP) transport
 *
 * Governance: the caller forces `trusted:false` (gated) — an arbitrary server typed in-chat must NOT inherit
 * a permissive default; its tools require approval.
 */
import { addressWithoutScheme, remoteTransport, splitKeyVal, type McpServerEntry } from "../mcp-command.js";
import { isValidMcpAuthHeader, isValidMcpAuthPrefix, type ChatMcpServerConfig } from "./config.js";

export type McpAddParse =
  | { readonly ok: true; readonly entry: McpServerEntry & Pick<ChatMcpServerConfig, "authHeader" | "authPrefix"> }
  | { readonly ok: false; readonly error: string };

const USAGE =
  "usage: /mcp add <name> <command> [args…] [--cwd DIR] [--env K=V] [-- <args…>] | /mcp add <name> --url <url> [--header K=V] [--token-env VAR [--token-header <name>] [--token-prefix <text>]]";

/** Parse `typed` = the tokens AFTER `/mcp add`, as the chat split them at blanks. */
export function parseMcpAddArgs(typed: readonly string[]): McpAddParse {
  const argv = joinQuotedValues(typed);
  if (argv === undefined) return fail('a value starts with a quote that is not closed. Write it as --header "Name: value".');
  const positional: string[] = [];
  let commandAsTyped = false;
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  let cwd: string | undefined;
  let url: string | undefined;
  let authTokenEnv: string | undefined;
  let authHeader: string | undefined;
  let authPrefix: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      // Everything after a literal `--` is positional passthrough (server args that start with `--`).
      commandAsTyped = positional.length < 2;
      positional.push(...argv.slice(i + 1));
      break;
    }
    // `--json` is the chat surface's output flag, not an MCP server argument. It is handled by
    // the surrounding slash-command registry; accept it here so line mode and TUI share a parser.
    if (arg === "--json") continue;
    if (arg === "--url") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return fail(`--url needs a URL. ${USAGE}`);
      url = value;
      i += 1;
      continue;
    }
    if (arg === "--cwd") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return fail(`${arg} needs a directory. ${USAGE}`);
      cwd = value;
      i += 1;
      continue;
    }
    if (arg === "--token-env") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return fail(`--token-env needs a variable name. ${USAGE}`);
      authTokenEnv = value;
      i += 1;
      continue;
    }
    if (arg === "--token-header" || arg === "--token-prefix") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return fail(`${arg} needs a value. ${USAGE}`);
      if (!(arg === "--token-header" ? isValidMcpAuthHeader(value) : isValidMcpAuthPrefix(value))) {
        return fail(`${arg} is invalid: use a permitted HTTP header name or a printable ASCII prefix of at most 32 characters.`);
      }
      if (arg === "--token-header") authHeader = value;
      else authPrefix = value;
      i += 1;
      continue;
    }
    if (arg === "--env" || arg === "--header") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return fail(`${arg} needs K=V. ${USAGE}`);
      const pair = splitKeyVal(value, arg);
      if (pair === undefined) return fail(arg === "--header" ? `--header expects "Name: value" or Name=value.` : `${arg} expects K=V, got "${value}".`);
      const { key, value: val } = pair;

      if (arg === "--env") env[key] = val;
      else headers[key] = val;
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) return fail(`unknown flag ${arg}. ${USAGE}`);
    positional.push(arg);
  }

  const name = positional[0];
  if (name === undefined || name.trim().length === 0) return fail(`a server name is required. ${USAGE}`);
  const rest = positional.slice(1);
  if ((authHeader !== undefined || authPrefix !== undefined) && (!url || !authTokenEnv)) {
    return fail("--token-header / --token-prefix require both --url and --token-env.");
  }

  if (url === undefined && rest.length === 1 && /^https?:\/\//i.test(rest[0]!)) url = rest.pop(); // a bare address is the server
  if (url !== undefined) {
    if (rest.length > 0) return fail('a --url (http) server takes no command; remove the extra arguments, or put a header that has a blank in quotes: --header "Name: value".');
    if (cwd !== undefined) return fail("--cwd applies to local stdio servers, not --url servers.");
    const entry: McpServerEntry = {
      name,
      url,
      trusted: false, ...remoteTransport(url, undefined),
      ...(authTokenEnv !== undefined ? { authTokenEnv } : {}),
      ...(authHeader !== undefined ? { authHeader } : {}),
      ...(authPrefix !== undefined ? { authPrefix } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {})
    };
    return { ok: true, entry };
  }

  const command = rest[0];
  if (command === undefined) return fail(`a command (or --url) is required. ${USAGE}`);
  if (authTokenEnv !== undefined || Object.keys(headers).length > 0) {
    return fail("--header / --token-env apply to --url (http) servers only.");
  }
  const address = commandAsTyped ? undefined : addressWithoutScheme(command, cwd);
  if (address !== undefined) {
    return fail(`there is no program ${command}${cwd === undefined ? "" : " below --cwd"}, and it reads like a web address. For a remote server write the whole address: /mcp add ${name} ${address}`);
  }
  const args = rest.slice(1);
  const entry: McpServerEntry = {
    name,
    command,
    trusted: false,
    ...(args.length > 0 ? { args } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {})
  };
  return { ok: true, entry };
}

function fail(error: string): McpAddParse {
  return { ok: false, error };
}

/**
 * Put a quoted `--header` or `--url` value together again: the chat splits the typed line at blanks and keeps the
 * quotes. Every other word stays as typed, because a local server's command may need its quotes. Undefined when a
 * quote is not closed.
 */
function joinQuotedValues(typed: readonly string[]): string[] | undefined {
  const argv: string[] = [];
  for (let i = 0; i < typed.length; i += 1) {
    const arg = typed[i]!;
    if (arg === "--") return [...argv, ...typed.slice(i)];
    argv.push(arg);
    const quote = typed[i + 1]?.[0];
    if ((arg !== "--header" && arg !== "--url") || (quote !== "\"" && quote !== "'")) continue;
    let value = typed[(i += 1)]!;
    while (value.length < 2 || !value.endsWith(quote)) {
      const next = typed[(i += 1)];
      if (next === undefined) return undefined;
      value += ` ${next}`;
    }
    argv.push(value.slice(1, -1));
  }
  return argv;
}

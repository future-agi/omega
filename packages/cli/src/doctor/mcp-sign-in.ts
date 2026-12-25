/**
 * What `omega doctor` says about the remote MCP servers of the user config: which one waits for a sign-in and which
 * one has no key. The plain run reads only what is saved; `--online` asks each server, as `omega mcp test` does.
 */
import type { McpClient } from "@omega/core";
import type { McpProbeTarget } from "../chat/mcp-probe.js";
import { resolveMcpServerBinding, type McpOAuthServerEntry } from "../chat/mcp-oauth.js";
import { getMcpSecret } from "../chat/mcp-secrets.js";
import { PrivateFileWriteError } from "../chat/private-file-write.js";
import { getMcpBearerToken } from "../chat/mcp-token-store.js";
import { mcpSignInCommand } from "../chat/mcp-auth-state.js";
import { ownField } from "../own-fields.js";
import type { DoctorCheckResult, DoctorMcpEntry } from "./checks.js";

/** Names, and variable names, only: no key or token value is ever returned. */
export interface DoctorMcpRemoteState {
  /** Servers whose sign-in is missing or over. */
  readonly signIn: readonly string[];
  /** Servers that refused the key they were sent. */
  readonly refused: readonly string[];
  /** Servers whose key variable is not set. */
  readonly missingKeys: readonly { readonly name: string; readonly variable: string }[];
  /** Why the file with the saved keys may not be used, in the words the chat shows. */
  readonly unreadable?: string;
}

/** The enabled remote entries, as the chat would connect to them. */
function remoteEntries(
  entries: readonly DoctorMcpEntry[] | undefined,
): (McpProbeTarget & McpOAuthServerEntry)[] {
  return (entries ?? []).filter(
    (entry): entry is DoctorMcpEntry & McpProbeTarget & McpOAuthServerEntry =>
      typeof ownField(entry, "name") === "string" &&
      typeof ownField(entry, "url") === "string" &&
      ownField(entry, "enabled") !== false,
  );
}

function missingKeys(
  servers: readonly McpProbeTarget[],
  env: NodeJS.ProcessEnv,
): Pick<DoctorMcpRemoteState, "missingKeys" | "unreadable"> {
  const wanted = servers.flatMap((server) => {
    const variable = ownField(server, "authTokenEnv");
    return typeof variable === "string" && !env[variable] ? [{ name: server.name, variable }] : [];
  });
  try {
    return { missingKeys: wanted.filter(({ variable }) => !getMcpSecret(variable, env)) };
  } catch (error) {
    if (!(error instanceof PrivateFileWriteError)) throw error;
    return { missingKeys: wanted, unreadable: error.message };
  }
}

function savedState(
  servers: readonly (McpProbeTarget & McpOAuthServerEntry)[],
  env: NodeJS.ProcessEnv,
): DoctorMcpRemoteState {
  const signedOut = servers.filter(
    (server) =>
      ownField(server, "oauth") !== undefined &&
      getMcpBearerToken(server.name, env, resolveMcpServerBinding(server)) === undefined,
  );
  return {
    signIn: signedOut.map((server) => server.name),
    refused: [],
    ...missingKeys(servers, env),
  };
}

/** Rewrite the config row of a healthy config; a malformed or ignored config keeps its own row. */
function withState(
  results: readonly DoctorCheckResult[],
  entries: readonly DoctorMcpEntry[] | undefined,
  state: DoctorMcpRemoteState,
  asked: string,
): readonly DoctorCheckResult[] {
  const configured = `${entries?.length ?? 0} server(s) configured`;
  const problems = [
    ...(state.signIn.length > 0 ? [`waiting for a sign-in: ${state.signIn.join(", ")}`] : []),
    ...(state.refused.length > 0 ? [`key refused: ${state.refused.join(", ")}`] : []),
    ...(state.missingKeys.length > 0
      ? [
          `key not set: ${state.missingKeys.map(({ name, variable }) => `${name} (${variable})`).join(", ")}`,
        ]
      : []),
    ...(state.unreadable !== undefined ? [`saved keys cannot be read: ${state.unreadable}`] : []),
  ];
  return results.map((result) => {
    if (result.id !== "mcp-config" || !result.measured.startsWith(configured)) return result;
    const { id, group, label } = result;
    return problems.length === 0
      ? {
          id,
          group,
          label,
          expected: result.expected,
          status: "ok",
          measured: `${configured} · ${asked}`,
        }
      : {
          id,
          group,
          label,
          expected:
            "every remote server signed in or given its key — set the variable in the shell that starts omega",
          status: "warn",
          measured: `${configured} · ${problems.join(" · ")}`,
          ...(state.signIn.length > 0 ? { fixCommand: mcpSignInCommand(state.signIn[0]!) } : {}),
        };
  });
}

/** Add what the saved config and sign-ins already show; nothing is sent. */
export function applyDoctorMcpRemoteState(
  results: readonly DoctorCheckResult[],
  entries: readonly DoctorMcpEntry[] | undefined,
  env: NodeJS.ProcessEnv,
): readonly DoctorCheckResult[] {
  const servers = remoteEntries(entries);
  if (servers.length === 0) return results;
  return withState(
    results,
    entries,
    savedState(servers, env),
    `${servers.length} remote, not contacted (omega doctor --online asks)`,
  );
}

/** Ask every enabled remote server (connect and list its tools), and report what each one wants. */
export async function applyDoctorOnlineMcpChecks(
  results: readonly DoctorCheckResult[],
  entries: readonly DoctorMcpEntry[] | undefined,
  env: NodeJS.ProcessEnv,
  mcpClientFactory?: (server: McpProbeTarget) => McpClient,
): Promise<readonly DoctorCheckResult[]> {
  const servers = remoteEntries(entries);
  if (servers.length === 0) return results;
  const { probeMcpServer } = await import("../chat/mcp-probe.js"); // brings the chat's MCP client: only when a server is asked
  const probes = await Promise.all(
    servers.map(async (server) => ({
      name: server.name,
      // A server whose key cannot be used safely is refused before it is contacted: no answer.
      probe: await probeMcpServer(server, {
        env,
        surface: "line",
        ...(mcpClientFactory !== undefined ? { mcpClientFactory } : {}),
      }).catch(() => undefined),
    })),
  );
  const unset = missingKeys(servers, env);
  const failed = (kind: string): string[] =>
    probes.flatMap(({ name, probe }) =>
      probe?.connected === false && probe.failure === kind ? [name] : [],
    );
  const reached = probes.filter(({ probe }) => probe?.connected === true).length;
  const down = probes
    .filter(
      ({ probe }) =>
        probe?.connected !== true &&
        probe?.failure !== "needs-oauth" &&
        probe?.failure !== "needs-key",
    )
    .map(({ name }) => name);
  return withState(
    results,
    entries,
    {
      signIn: failed("needs-oauth"),
      refused: failed("needs-key").filter(
        (name) => !unset.missingKeys.some((key) => key.name === name),
      ),
      ...unset,
    },
    `${reached} of ${servers.length} remote answered${down.length > 0 ? `, no answer: ${down.join(", ")} (omega mcp test ${wordToCopy(down[0]!, "NAME")})` : ""}`,
  );
}
import { wordToCopy } from "../copy-line.js";

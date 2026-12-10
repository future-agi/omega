import { isSensitiveSecretFieldName, KNOWN_SECRET_ENV_MIN_LENGTH } from "@omega/core";
import { maskEchoedSpan } from "./environment-variable-name.js";

/** The code of the warning for a granted MCP credential whose value is too short to be masked. */
export const MCP_CREDENTIAL_TOO_SHORT_TO_MASK = "MCP_CREDENTIAL_TOO_SHORT_TO_MASK";

/** A warning's fields: a stable code, a one-sentence cause and a one-sentence next step. */
export interface McpCredentialWarning { readonly code: string; readonly cause: string; readonly next: string }

/** The parts of a recorded MCP server that grant it a credential. */
export interface McpCredentialGrants {
  readonly name: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly authTokenEnv?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * The names of the credentials `server` is granted whose value is set and shorter than core's masking minimum
 * (`KNOWN_SECRET_ENV_MIN_LENGTH`), so the masking code leaves them as they are. A credential is a credential-named `env`
 * grant (its value, or the shell's for an empty one), the variable `authTokenEnv` names, and a credential-named header.
 */
export function shortMcpCredentialNames(server: McpCredentialGrants, env: NodeJS.ProcessEnv): string[] {
  const short = (value: string | undefined): boolean => typeof value === "string" && value !== "" && value.length < KNOWN_SECRET_ENV_MIN_LENGTH;
  const credential = (name: string): boolean => isSensitiveSecretFieldName(name, [], { passphrase: true });
  const names: string[] = [];
  for (const [name, value] of Object.entries(server.env ?? {})) {
    if (credential(name) && short(value === "" ? env[name] : value)) names.push(name);
  }
  if (server.authTokenEnv !== undefined && server.authTokenEnv !== "" && short(env[server.authTokenEnv])) names.push(server.authTokenEnv);
  for (const [name, value] of Object.entries(server.headers ?? {})) {
    if (credential(name) && short(value)) names.push(name);
  }
  return [...new Set(names)];
}

/** One warning per short credential of `server`. It names the credential, not its value or its length. */
export function shortMcpCredentialWarnings(server: McpCredentialGrants, env: NodeJS.ProcessEnv): McpCredentialWarning[] {
  return shortMcpCredentialNames(server, env).map((name) => ({
    code: MCP_CREDENTIAL_TOO_SHORT_TO_MASK,
    cause: `The credential ${maskEchoedSpan(name)} granted to MCP server '${maskEchoedSpan(server.name)}' is shorter than ${KNOWN_SECRET_ENV_MIN_LENGTH} characters, and values that short are not masked in model input or run output.`,
    next: `Use a longer secret for ${maskEchoedSpan(name)}, of ${KNOWN_SECRET_ENV_MIN_LENGTH} characters or more.`
  }));
}

/**
 * Writes the warnings for `server` (stderr by default): `{ code, cause, next }` per line with `json`, otherwise
 * `<command>: [<code>] <cause> Next: <next>`.
 */
export function writeShortMcpCredentialWarnings(
  command: string,
  server: McpCredentialGrants,
  env: NodeJS.ProcessEnv,
  json: boolean,
  write: (text: string) => void = (text) => { process.stderr.write(text); }
): void {
  for (const warning of shortMcpCredentialWarnings(server, env)) {
    write(`${json ? JSON.stringify({ code: warning.code, cause: warning.cause, next: warning.next }) : `${command}: [${warning.code}] ${warning.cause} Next: ${warning.next}`}\n`);
  }
}

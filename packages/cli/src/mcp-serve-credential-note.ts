import { isAuthError } from "./chat/auth-error-hint.js";

/** Where `omega mcp serve --backend <vendor>` got its credential, for the startup line and 401 hints. */
export interface CredentialSource {
  readonly vendor: string;
  /** The stored credential's mode, or undefined when none is stored. */
  readonly stored: "oauth" | "api-key" | undefined;
  readonly envKeyName: string;
  readonly envKeySet: boolean;
}

export function credentialSourceNote(source: CredentialSource): string {
  if (source.stored === "oauth") {
    const outranks = source.envKeySet ? ` It outranks ${source.envKeyName}, which is set.` : "";
    return `credential: stored ${source.vendor} subscription login.${outranks} If it is rejected, run \`omega auth logout --${source.vendor}\` to use the key instead, or \`omega login\` to sign in again.`;
  }
  if (source.stored === "api-key") return `credential: ${source.vendor} key stored by \`omega login\` (or ${source.envKeyName} when set).`;
  return `credential: ${source.envKeyName}${source.envKeySet ? "" : " (not set)"}.`;
}

/** Append the credential source to an authentication failure; leave every other error alone. */
export function withCredentialSourceHint(message: string, hint: string): string {
  return isAuthError(message) ? `${message}\n${hint}` : message;
}

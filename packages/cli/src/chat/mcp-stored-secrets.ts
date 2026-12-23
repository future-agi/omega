/**
 * The in-chat secret store as the MCP connect, test and list paths read it. Omega cannot save a secret on Windows in
 * this release, so the store refuses every read there before it looks for a file: that refusal means "nothing stored",
 * and must not replace the real reason a server did not connect. Any other unreadable store still throws.
 */
import { getMcpSecret, mcpSecretNames } from "./mcp-secrets.js";
import { PrivateFileUnsafePathError } from "./private-file-write.js";

function unlessWindowsRefuses<T>(read: () => T, nothingStored: T): T {
  try {
    return read();
  } catch (error) {
    if (process.platform !== "win32" || !(error instanceof PrivateFileUnsafePathError)) throw error;
    return nothingStored;
  }
}

/** The stored secret for `envVarName`, or undefined. */
export function storedMcpSecret(
  envVarName: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return unlessWindowsRefuses(() => getMcpSecret(envVarName, env), undefined);
}

/** The names of the stored secrets, never the values. */
export function storedMcpSecretNames(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  return unlessWindowsRefuses(() => mcpSecretNames(env), []);
}

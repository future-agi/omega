import { accessSync, constants, statSync } from "node:fs";

export const VERTEX_CREDENTIAL_ENV_KEYS = [
  "OMEGA_VERTEX_CREDS",
  "OMEGA_VERTEX_SA",
  "GOOGLE_APPLICATION_CREDENTIALS"
] as const;

type VertexCredentialEnvironment = Readonly<Record<string, string | undefined>>;

/** Returns the first configured Vertex service-account path without opening the credential file. */
export function resolveVertexCredentialsPath(env: VertexCredentialEnvironment = process.env): string | undefined {
  for (const key of VERTEX_CREDENTIAL_ENV_KEYS) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

/**
 * Resolves a configured service-account file and verifies it can be read. Credential bytes are deliberately
 * never loaded here; callers that authenticate may parse the returned path themselves.
 */
export function requireVertexCredentialsPath(env: VertexCredentialEnvironment = process.env): string {
  const filePath = resolveVertexCredentialsPath(env);
  if (filePath === undefined) {
    throw new Error(`Vertex credentials are required; set one of ${VERTEX_CREDENTIAL_ENV_KEYS.join(", ")}.`);
  }
  try {
    if (!statSync(filePath).isFile()) throw new Error("not a file");
    accessSync(filePath, constants.R_OK);
  } catch {
    throw new Error(`Vertex credentials file is not readable: ${filePath}`);
  }
  return filePath;
}

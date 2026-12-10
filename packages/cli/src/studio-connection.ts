import { readFile } from "node:fs/promises";
import { captureProfileRequester, loadProfileRegistry, profileConnection, profileHome, type ProfileConnection } from "./chat/profiles.js";
import { ownField } from "./own-fields.js";
import { ProfileTokenFileError, readProfileTokenFile } from "./profile-token-file.js";

type Family = "DATASETS" | "EXPERIMENTS" | "EVALUATORS";
export class StudioUsageError extends Error {}

/** Select a complete pair from the first declared tier. Never fill a partial pair from a lower tier. */
function selectConnection(family: Family, flagServer: string | undefined, flagToken: string | undefined,
  envServer: string | undefined, envToken: string | undefined): { server: string; tokenFile: string } | undefined {
  if (flagServer !== undefined || flagToken !== undefined) {
    if (flagToken === undefined) throw new StudioUsageError("--server needs --token-file. Environment and profile tokens cannot be used with a flag server.");
    if (flagServer === undefined) throw new StudioUsageError("--token-file needs --server. A flag token cannot be used with an environment or profile server.");
    return { server: flagServer, tokenFile: flagToken };
  }
  if (envServer === undefined && envToken === undefined) return undefined; // Only now may the profile be consulted.
  if (envServer === "" || envToken === "") throw missingConnection(family);
  if (envServer === undefined) throw new StudioUsageError(`Set OMEGA_${family}_SERVER to use OMEGA_${family}_TOKEN_FILE. An environment token cannot be used with a profile server.`);
  if (envToken === undefined) throw new StudioUsageError(`OMEGA_${family}_SERVER needs OMEGA_${family}_TOKEN_FILE. A profile token cannot be used with an environment server.`);
  return { server: envServer, tokenFile: envToken };
}

function missingConnection(family: Family): StudioUsageError {
  return new StudioUsageError(`Set --server and --token-file, or OMEGA_${family}_SERVER and OMEGA_${family}_TOKEN_FILE.`);
}

/** Resolve the destination now; read its bound token only after the caller validates the URL and other options. */
export function studioConnection(family: Family, flags: ReadonlyMap<string, string>): { server: string; readToken: () => Promise<string> } {
  const envValue = (key: string) => Object.hasOwn(process.env, key) ? ownField(process.env, key) : undefined;
  // Literal names keep scripts/docs/generate-env-reference.mjs able to see each variable this helper reads.
  const envPair: Record<Family, () => [string | undefined, string | undefined]> = {
    DATASETS: () => [envValue("OMEGA_DATASETS_SERVER"), envValue("OMEGA_DATASETS_TOKEN_FILE")],
    EXPERIMENTS: () => [envValue("OMEGA_EXPERIMENTS_SERVER"), envValue("OMEGA_EXPERIMENTS_TOKEN_FILE")],
    EVALUATORS: () => [envValue("OMEGA_EVALUATORS_SERVER"), envValue("OMEGA_EVALUATORS_TOKEN_FILE")]
  };
  const [envServer, envToken] = envPair[family]();
  const pair = selectConnection(family, flags.get("--server"), flags.get("--token-file"), envServer, envToken);
  if (pair !== undefined) return { server: pair.server, readToken: async () => (await readFile(pair.tokenFile, "utf8")).trim() };

  const env = { ...process.env }, requester = captureProfileRequester(env);
  let connection: ProfileConnection | undefined;
  try { connection = profileConnection(env, requester.name, requester); } catch { throw missingConnection(family); }
  const server = connection && Object.hasOwn(connection, "studioServer") ? ownField(connection, "studioServer") : undefined;
  const tokenFile = connection && Object.hasOwn(connection, "tokenFile") ? ownField(connection, "tokenFile") : undefined;
  if (!server || !tokenFile) throw missingConnection(family);
  const names = new Set(["default", requester.name]);
  for (const record of loadProfileRegistry(env).profiles) {
    const name = Object.hasOwn(record, "name") ? ownField(record, "name") : undefined;
    if (typeof name === "string") names.add(name.toLowerCase());
  }
  const profileHomes = [...names].map(name => ({ home: profileHome(env, name), active: name === requester.name, isDefault: name === "default" }));
  return { server, readToken: async () => {
    try { return (await readProfileTokenFile(tokenFile, { profileHomes })).trim(); }
    catch (error) { if (error instanceof ProfileTokenFileError) throw new StudioUsageError(error.message); throw error; }
  } };
}

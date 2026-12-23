import { readFileSync } from "node:fs";
import { CONNECT_VENDORS } from "../../connect/backend.js";
import { customProvidersPath } from "./path.js";
import { normalizeCustomProvider } from "./normalize.js";
import type { CustomProviderDef } from "./types.js";

/** The file's JSON, or why a file that is there gives none. A missing file gives neither. */
function readProvidersFile(
  env: NodeJS.ProcessEnv,
  read: (path: string) => string,
): { readonly parsed?: unknown; readonly problem?: string } {
  let text: string;
  try {
    text = read(customProvidersPath(env));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? {} : { problem: `cannot be read (${code ?? "unknown error"})` };
  }
  try {
    // Some editors start a file with a byte order mark, which JSON does not allow.
    return { parsed: JSON.parse(text.replace(/^\uFEFF/u, "")) as unknown };
  } catch {
    return { problem: "is not valid JSON" };
  }
}

/** Why the person's own providers.json, though it is there, does not say which providers are theirs. */
export function customProvidersProblem(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return readProvidersFile(env, (p) => readFileSync(p, "utf8")).problem;
}

export type CustomProviderLoadNotice = (line: string) => void;

const defaultNotice: CustomProviderLoadNotice = (line) => process.stderr.write(`${line}\n`);

/** The files a warning was given for: a chat reads the catalog many times and says it once. */
const warnedFiles = new Set<string>();

/**
 * The custom providers of `providers.json`. The same file holds the stored provider keys (`providers/provider-store.ts`), so
 * this read never moves, copies or rewrites it, and a file without a `providers` list is a key store, not a damaged catalog.
 */
export function loadCustomProviders(
  env: NodeJS.ProcessEnv = process.env,
  read?: (path: string) => string,
  notice: CustomProviderLoadNotice = defaultNotice,
): readonly CustomProviderDef[] {
  const file = customProvidersPath(env);
  const { parsed, problem: unread } = readProvidersFile(env, read ?? ((p) => readFileSync(p, "utf8")));
  const list = (parsed as { providers?: unknown } | null | undefined)?.providers;
  const problem = unread !== undefined ? `it ${unread}` : list !== undefined && !Array.isArray(list) ? "`providers` is not a list" : undefined;
  if (problem !== undefined && read === undefined && !warnedFiles.has(file)) {
    warnedFiles.add(file);
    notice(`Warning: no custom provider was read from ${file}: ${problem}. The file was left as it is; stored provider keys are in it too, so fix it rather than remove it.`);
  }
  if (!Array.isArray(list)) return [];
  const reserved = new Set<string>(CONNECT_VENDORS.map((v) => v.toLowerCase()));
  const out: CustomProviderDef[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const def = normalizeCustomProvider(raw, reserved);
    if (def !== null && !seen.has(def.id.toLowerCase())) {
      seen.add(def.id.toLowerCase());
      out.push(def);
    }
  }
  registerCredentialVariables(out.flatMap(credentialVariablesOf));
  return out;
}

/** The environment variables a definition reads a credential from: its key's, and those of its credential headers. */
export function credentialVariablesOf(def: CustomProviderDef): readonly string[] {
  const headers = Object.entries(def.headers ?? {}).flatMap(([header, value]) => (typeof value !== "string" && CREDENTIAL_HEADER.test(header) ? [value.env] : []));
  return [...(def.keyless === true || def.credentialRef !== undefined ? [] : [def.apiKeyEnv]), ...headers];
}

const CREDENTIAL_HEADER = /auth|cookie|credential|key|password|secret|token/iu;

import { registerCredentialVariables } from "../../connect/stored-secret-values.js";

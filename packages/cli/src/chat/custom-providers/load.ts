import { readFileSync } from "node:fs";
import { CONNECT_VENDORS } from "../../connect/backend.js";
import { customProvidersPath } from "./path.js";
import { normalizeCustomProvider } from "./normalize.js";
import type { CustomProviderDef } from "./types.js";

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
  let raw: string;
  try {
    raw = read !== undefined ? read(file) : readFileSync(file, "utf8");
  } catch {
    return [];
  }
  let list: unknown;
  let problem: string | undefined;
  try {
    list = (JSON.parse(raw) as { providers?: unknown } | null)?.providers;
    if (list !== undefined && !Array.isArray(list)) problem = "`providers` is not a list";
  } catch {
    problem = "it is not valid JSON";
  }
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
  return out;
}

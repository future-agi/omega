import { readTextFileSync } from "../../json-file.js";
import { CONNECT_VENDORS } from "../../connect/backend.js";
import { customProvidersPath } from "./path.js";
import { normalizeCustomProvider } from "./normalize.js";
import type { CustomProviderDef } from "./types.js";

export function loadCustomProviders(
  env: NodeJS.ProcessEnv = process.env,
  read: (path: string) => string = readTextFileSync,
): readonly CustomProviderDef[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(read(customProvidersPath(env)));
  } catch {
    return [];
  }
  const list = (parsed as { providers?: unknown })?.providers;
  if (!Array.isArray(list)) {
    return [];
  }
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

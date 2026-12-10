import path from "node:path";
import { connectHomeDir } from "../../connect/store.js";

export function customProvidersPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OMEGA_PROVIDERS_FILE?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(connectHomeDir(env), "providers.json");
}

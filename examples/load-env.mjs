import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Load an explicitly selected env file without coupling examples to a checkout layout. */
export function loadOptionalEnvFile(env = process.env) {
  const configuredPath = env.OMEGA_ENV_FILE?.trim();
  if (!configuredPath) return;

  const contents = readFileSync(resolve(configuredPath), "utf8");
  for (const raw of contents.split("\n")) {
    const match = /^([A-Za-z0-9_]+)=(.*)$/.exec(raw.trim());
    if (match && env[match[1]] === undefined) {
      env[match[1]] = match[2].replace(/^["']|["']$/g, "");
    }
  }
}

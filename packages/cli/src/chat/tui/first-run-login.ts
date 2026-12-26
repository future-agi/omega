/**
 * First start with nothing to talk to: the ways to connect a model open by themselves, and Esc goes to the message box. They open when the
 * first questions do because Omega is not set up (set-up.ts), and never over the tour that somebody asked for. The question about the
 * folder is answered first.
 */

import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseEnvFile } from "../../cli-env.js";
import { vendorEnvApiKey, vendorsByEnvKey } from "../../connect/backend.js";
import { directoryTrustAllowsRelaxations } from "../directory-trust.js";

/** Whether the ways to connect open by themselves. `onboarding`: the first questions open at this start (`shouldOnboard`). */
export function shouldAutoOpenLoginMenu({ onboarding, args }: { readonly onboarding: boolean; readonly args: readonly string[] }): boolean {
  return onboarding && !args.includes("--onboarding") && !args.includes("--getstarted");
}

/**
 * The line shown above the menu when the folder's `.env` holds a provider key: omega does not read that file on its own,
 * and a person who put the key there was only told that no model is connected. Names the variable, never its value.
 */
export function dotenvKeyLine(workspaceRoot: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  // The command loads every variable of the file (NODE_OPTIONS too), so it is offered in a trusted folder only.
  if (workspaceRoot === undefined || !directoryTrustAllowsRelaxations({ workspaceRoot, env })) return undefined;
  try {
    const file = path.join(workspaceRoot, ".env");
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > 256_000) return undefined;
    const values = parseEnvFile(readFileSync(file, "utf8"));
    const name = vendorsByEnvKey(values).map((vendor) => vendorEnvApiKey(vendor, values)?.envVar).find((found) => found !== undefined);
    if (name === undefined) return undefined;
    return `${name} is in this folder's .env, which omega does not read by itself. To use it, close this chat (ctrl-c twice) and run: omega --env-file .env chat`;
  } catch {
    return undefined; // no .env, or not readable: nothing to say
  }
}

// Whether a project's langgraph.json names another address for a provider's key: one concern. Its agents get that file's
// variables, every other agent the shell's (LangGraph's own rule), so a pasted key has two places to go and none of them can
// answer for the other: Studio then checks nothing. Only the names are read, never where an address leads.

import { realpathSync } from "node:fs";
import { isJsonObject } from "@omega/studio-protocol";
import { PROVIDER_KEY_SETTINGS } from "../boundary/provider-settings.js";
import { readConfinedEnvFileText, readLangGraphDotenv } from "../project/langgraph-dotenv.js";
import type { StudioProviderDefinition } from "./providers.js";

/** A hundred variables and the graphs fit in; it is read while a person waits for the answer to a pasted key. */
const LARGEST_CONFIG = 1024 * 1024;

/** The variable with which the langgraph.json in `folder` says where the provider's key goes, or undefined; a file that cannot be read says nothing. */
export function langGraphAddressOf(
  folder: string,
  provider: StudioProviderDefinition,
): string | undefined {
  const addresses = PROVIDER_KEY_SETTINGS.find(({ keys }) =>
    keys.includes(provider.sessionVariable),
  )?.address;
  if (addresses === undefined) return undefined;
  try {
    const root = realpathSync(folder);
    const config: unknown = JSON.parse(
      readConfinedEnvFileText(root, "langgraph.json", "langgraph.json", LARGEST_CONFIG),
    );
    const env = isJsonObject(config) && Object.hasOwn(config, "env") ? config.env : undefined;
    const named =
      typeof env === "string"
        ? readLangGraphDotenv(root, env)
            .filter(({ value }) => value.trim() !== "")
            .map(({ key }) => key)
        : isJsonObject(env)
          ? Object.keys(env).filter(
              (name) => typeof env[name] === "string" && env[name].trim() !== "",
            )
          : [];
    return addresses.find((name) => named.includes(name));
  } catch {
    return undefined;
  }
}

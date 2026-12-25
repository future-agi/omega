import { readFileSync } from "node:fs";
import path from "node:path";
import { CHAT_MODEL_MEMORY_FILE } from "../connect/agreed-key.js";
import { profileHome } from "./profiles.js";

export { CHAT_MODEL_MEMORY_FILE };

/** What the last chats taught: the provider used last, and the key variables the person said yes to. Never a key. */
export interface ChatModelMemory {
  readonly lastVendor?: string;
  readonly envKeys: readonly string[];
  /** The key variables the person said no to: not asked about again, and not sent anywhere at a launch. */
  readonly refusedEnvKeys: readonly string[];
}

/** Reads the memory. A missing or broken file reads as empty. */
export function readChatModelMemory(env: NodeJS.ProcessEnv): ChatModelMemory {
  try {
    const raw = JSON.parse(
      readFileSync(path.join(profileHome(env), CHAT_MODEL_MEMORY_FILE), "utf8"),
    ) as Record<string, unknown>;
    return {
      ...(typeof raw["lastVendor"] === "string" ? { lastVendor: raw["lastVendor"] } : {}),
      envKeys: names(raw["envKeys"]),
      refusedEnvKeys: names(raw["refusedEnvKeys"]),
    };
  } catch {
    return { envKeys: [], refusedEnvKeys: [] };
  }
}

function names(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((name): name is string => typeof name === "string")
    : [];
}

/** The environment without the key variables the person said no to, for setup and for the model list a launch fetches. */
export function withoutRefusedEnvKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const refused = readChatModelMemory(env).refusedEnvKeys;
  if (refused.length === 0) return env;
  return Object.fromEntries(Object.entries(env).filter(([name]) => !refused.includes(name)));
}

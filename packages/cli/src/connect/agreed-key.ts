import { readFileSync } from "node:fs";
import path from "node:path";
import { inspectFastAuthStatus } from "../startup-fast-path.js";
import { canChatOn, type ConnectCredential, type ConnectVendor } from "./store.js";
import { vendorEnvApiKey } from "./vendor-metadata.js";

/** What the last chats of a home taught (chat/unnamed-model.ts); never a key. It lies beside connect.json. */
export const CHAT_MODEL_MEMORY_FILE = "chat-model-choice.json";

/** A yes that a home which cannot be written did not keep. It holds for this run. */
const agreedInThisRun = new Set<string>();
export function agreeInThisRun(home: string, envVar: string): void {
  agreedInThisRun.add(`${path.resolve(home)}\0${envVar}`);
}

/** Whether the person said yes to the key in `envVar` when a chat of this home asked. */
export function saidYesToKey(home: string, envVar: string): boolean {
  if (agreedInThisRun.has(`${path.resolve(home)}\0${envVar}`)) return true;
  try {
    const { envKeys } = JSON.parse(
      readFileSync(path.join(home, CHAT_MODEL_MEMORY_FILE), "utf8"),
    ) as { envKeys?: unknown };
    return Array.isArray(envKeys) && envKeys.includes(envVar);
  } catch {
    return false;
  }
}

/**
 * Whether the key in the environment is sent although `stored` exists, in connect.json, providers.json or auth.json: the chat
 * cannot run on that account, and the person said yes to the key.
 */
export function agreedKeyBeside(
  home: string,
  vendor: ConnectVendor,
  stored: Pick<ConnectCredential, "authMode" | "meta"> | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  if (stored?.authMode !== "oauth" || canChatOn(vendor, stored, env)) return false;
  const key = vendorEnvApiKey(vendor, env);
  return key !== undefined && saidYesToKey(home, key.envVar);
}

/**
 * Whether a stored account that the chat cannot run on goes before the key in `envVar`: `--backend <vendor>` then sends
 * the account, not the key, until the person says yes to the key. So nothing may offer this key as ready. `storeFile` is
 * the home's connect.json. A name that other services use too (GOOGLE_API_KEY) is read after the accounts of providers.json
 * and auth.json as well.
 */
export function accountBeforeKey(
  storeFile: string,
  vendor: ConnectVendor,
  envVar: string,
  env: NodeJS.ProcessEnv,
): boolean {
  if (saidYesToKey(path.dirname(storeFile), envVar)) return false;
  try {
    const { credentials } = JSON.parse(readFileSync(storeFile, "utf8")) as {
      credentials?: Record<string, { authMode?: unknown; meta?: unknown }>;
    };
    const stored = credentials?.[vendor];
    if (stored !== undefined) return stored.authMode === "oauth" && !canChatOn(vendor, stored, env);
  } catch {
    // No file, or one that can not be read, holds no account.
  }
  if (vendorEnvApiKey(vendor, env)?.shared !== true) return false;
  const used = inspectFastAuthStatus(env).vendors.find((entry) => entry.vendor === vendor);
  return used?.source === "store" && used.authMode === "oauth" && !canChatOn(vendor, used, env);
}

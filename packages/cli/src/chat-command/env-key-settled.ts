import { readFileSync } from "node:fs";
import path from "node:path";
import { readConfiguredBackend, readJsonSafe } from "../chat/tui/fast-boot-start.js";
import { valueAfter } from "../chat/utils.js";
import { ciEnvironment } from "../cli-headless-exit.js";
import { CHAT_MODEL_MEMORY_FILE } from "../connect/agreed-key.js";
import {
  canChatOn,
  connectBaseHomeDir,
  connectHomeDir,
  OmegaConnectStore,
  savedProfileHomeDir,
} from "../connect/store.js";
import {
  CONNECT_VENDORS,
  NATIVE_CONNECT_VENDORS,
  VENDOR_PROFILES,
  vendorEnvApiKey,
} from "../connect/vendor-metadata.js";
import { loadGatewayAuth } from "../gateway-auth-store.js";

/**
 * Whether it is certain that a chat asks nothing about the keys in the environment (`envKeyToAsk` in env-key-question.ts), told from
 * the command line and a few small files. The question itself looks at every place that can name a provider and needs most of the
 * program for that: half a second in one piece, before the first screen, for everybody whose shell has a key in it.
 *
 * `false` says only that it is not known here, so that one has to be asked. No `@omega/core` import: the first screen waits for this file.
 */
export async function hasNothingToAsk(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (valueAfter(args, "--backend") !== undefined || ciEnvironment(env)) return true;
  // A profile has a home of its own, and which one counts is not decided here.
  if (connectHomeDir(env) !== connectBaseHomeDir(env) || savedProfileHomeDir(env) !== undefined)
    return false;
  return (
    readConfiguredBackend(readJsonSafe(path.join(connectHomeDir(env), "config.json"))) !==
      undefined ||
    loadGatewayAuth(env) !== undefined ||
    isEachKeyAnswered(env) ||
    (await hasAccountToChatOn(new OmegaConnectStore({ env }), env))
  );
}

/** Whether the person has said yes or no to every key that is set. */
function isEachKeyAnswered(env: NodeJS.ProcessEnv): boolean {
  const answered = answeredKeys(connectHomeDir(env));
  return CONNECT_VENDORS.every((vendor) => {
    const key = VENDOR_PROFILES[vendor].keyless === true ? undefined : vendorEnvApiKey(vendor, env);
    return key === undefined || answered.includes(key.envVar);
  });
}

/** The names that `readChatModelMemory` (chat/chat-model-memory.ts) reads as a yes or a no. */
function answeredKeys(home: string): readonly unknown[] {
  try {
    const memory = JSON.parse(readFileSync(path.join(home, CHAT_MODEL_MEMORY_FILE), "utf8")) as {
      readonly envKeys?: unknown;
      readonly refusedEnvKeys?: unknown;
    };
    return [memory.envKeys, memory.refusedEnvKeys].flatMap((names) =>
      Array.isArray(names) ? (names as unknown[]) : [],
    );
  } catch {
    return []; // nothing was asked yet
  }
}

/** Whether `omega login` saved an account that a chat can use. Other files can hold one too; those are left to the question. */
async function hasAccountToChatOn(
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  try {
    const { credentials } = await store.load();
    return [...CONNECT_VENDORS, ...NATIVE_CONNECT_VENDORS].some(
      (vendor) => credentials[vendor] !== undefined && canChatOn(vendor, credentials[vendor], env),
    );
  } catch {
    return false; // the question says what is wrong with the file
  }
}

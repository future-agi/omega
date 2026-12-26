import { existsSync } from "node:fs";
import path from "node:path";
import { modelListPrice } from "@omega/core";
import type { ProviderCredential } from "../connect/provider-credential.js";
import { connectHomeDir } from "../connect/store.js";
import { VENDOR_PROFILES, vendorEnvApiKey } from "../connect/vendor-metadata.js";
import type { ConnectVendor } from "../connect/store.js";
import {
  asksOwnServer,
  readJsonFileSafely,
  removeSavedOldDefault,
  writeChatConfigFileAtomically,
  type ChatConfig,
} from "./config.js";
import { defaultModelIn190, oldDefaultModel } from "./old-default-models.js";
import { resolveActiveProfileName } from "./profiles.js";

/** Per provider, the default Omega last used or announced; under `refused`, the default the provider refused. */
const noticeFile = (env: NodeJS.ProcessEnv): string =>
  path.join(connectHomeDir(env), "default-model-notices.json");

function rememberedDefaults(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const read = readJsonFileSafely(noticeFile(env));
  return read === undefined || Array.isArray(read) ? {} : read;
}

/** False when `model` is already the one remembered for `key`. A home that cannot be written never stops the command. */
export function rememberDefaultModel(key: string, model: string, env: NodeJS.ProcessEnv): boolean {
  const known = rememberedDefaults(env);
  if (Object.hasOwn(known, key) && known[key] === model) return false;
  try {
    writeChatConfigFileAtomically(noticeFile(env), { ...known, [key]: model }, false);
  } catch {
    // Shown again next time.
  }
  return true;
}

/** Whether `vendor` refused `model`, its default, for this account the last time. */
export function isRefusedDefaultModel(
  vendor: string,
  model: string,
  env: NodeJS.ProcessEnv,
): boolean {
  return refusedDefaults(env)[vendor] === model;
}

/** Remembers that `vendor` refused `model`. A newer default is tried again. */
export function rememberRefusedDefaultModel(
  vendor: string,
  model: string,
  env: NodeJS.ProcessEnv,
): void {
  try {
    writeChatConfigFileAtomically(
      noticeFile(env),
      {
        ...rememberedDefaults(env),
        refused: { ...refusedDefaults(env), [vendor]: model },
      },
      false,
    );
  } catch {
    // The next start asks the provider again.
  }
}

function refusedDefaults(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const { refused } = rememberedDefaults(env);
  return typeof refused === "object" && refused !== null ? { ...refused } : {};
}

/**
 * Remembers that a person took `model` when `vendor` refused `standard`, Omega's default. It counts while that is the
 * default: a newer one is tried again.
 */
export function rememberInsteadOfDefault(
  vendor: string,
  standard: string,
  model: string,
  env: NodeJS.ProcessEnv,
): void {
  const known = rememberedDefaults(env);
  const place = insteadPlace(vendor, env);
  const instead = { ...objectIn(known.instead), [place]: { default: standard, model, kept: true } };
  try {
    writeChatConfigFileAtomically(noticeFile(env), { ...known, instead }, false);
  } catch {
    // The next start asks the provider again.
  }
}

/** The model a person took when `vendor` refused `standard`, if they did. */
export function insteadOfDefault(
  vendor: string,
  standard: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const instead = objectIn(rememberedDefaults(env).instead);
  const place = insteadPlace(vendor, env);
  const taken = objectIn(Object.hasOwn(instead, place) ? instead[place] : undefined);
  if (place === "google" && taken.kept !== true && NEWEST_OF_1142.has(taken.model)) return undefined;
  return taken.default === standard && typeof taken.model === "string" && taken.model !== ""
    ? taken.model
    : undefined;
}

/** What Omega 1.14.2 wrote down here for every new key of Google, without `kept`. Nobody chose it, and the free plan has none of them. */
const NEWEST_OF_1142: ReadonlySet<unknown> = new Set(["gemini-4-argon", "gemini-4-carbon", "gemini-4-neon"]);

/** A server at an address of the person's own has other models than the provider. */
const insteadPlace = (vendor: string, env: NodeJS.ProcessEnv): string =>
  asksOwnServer(vendor, env) ? `${vendor} at another address` : vendor;

const objectIn = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : {};

/** Every model that a provider refused for this account and that is remembered here, as `<vendor>:<model>`. */
export function refusedDefaultModels(env: NodeJS.ProcessEnv): readonly string[] {
  return Object.entries(refusedDefaults(env)).map(
    ([key, model]) => `${key.split(" ")[0]}:${String(model)}`,
  );
}

/** The chat's model at the Future AGI gateway in 1.9.0 when nothing named one. */
export const GATEWAY_DEFAULT_IN_190 = "openai/gpt-5-mini";

/** The default this person's last chat could use: the remembered one, or that of 1.9.0, which remembered none. */
function lastDefaultModel(key: string, env: NodeJS.ProcessEnv): string | undefined {
  const known = rememberedDefaults(env);
  if (Object.hasOwn(known, key) && typeof known[key] === "string") return known[key];
  // Every chat turn leaves a record in this file; the first start has not written one yet.
  const usedBefore = existsSync(
    path.join(connectHomeDir(env), "trajectories", "trajectories.jsonl"),
  );
  if (!usedBefore) return undefined;
  return key === "gateway" ? GATEWAY_DEFAULT_IN_190 : defaultModelIn190(key);
}

/**
 * What to tell a person who never chose a model, or whose saved model is an earlier Omega default. `requested` is the
 * model this start named (with a flag or from the settings), `used` the one it runs on, `standard` the default now.
 * - Omega saved it and the provider ended it: the start already uses the default, so take it out of the settings.
 * - The person named it and the provider ended it: say so, change nothing.
 * - Omega saved it and it still works: keep it, and offer the new default once in an interactive chat, if it costs no more.
 * - No model is named or saved: say in an interactive chat when the default is not the one of the last time.
 */
export function defaultModelNotice(input: {
  readonly config: ChatConfig | undefined;
  readonly vendor: ConnectVendor;
  readonly requested: string | undefined;
  readonly used: string;
  readonly standard: string;
  readonly interactive: boolean;
  readonly env: NodeJS.ProcessEnv;
}): string | undefined {
  const { config, vendor, requested, standard } = input;
  const { label } = VENDOR_PROFILES[vendor];
  const saved = config?.savedOldDefault?.backend === vendor ? config.savedOldDefault : undefined;
  // A ChatGPT sign-in has a default of its own, and OpenAI no longer lists the old one for it.
  const chatGpt = vendor === "openai-chatgpt" || standard !== VENDOR_PROFILES[vendor].defaultModel;
  const key = chatGpt ? "openai-chatgpt" : vendor;
  const account = chatGpt && key.startsWith(vendor); // not the sign-in of another vendor
  const place = account ? "for ChatGPT accounts" : `at ${label}`;
  if (requested === undefined) {
    if (saved?.ended === true) {
      removeSavedOldDefault(saved);
      rememberDefaultModel(key, standard, input.env); // the line below names it
      return `${saved.model} has ended ${place}; using ${input.used}. To choose another: /model`;
    }
    if (input.used !== standard) return undefined;
    const last = lastDefaultModel(key, input.env) ?? standard;
    if (last !== standard && !input.interactive) return undefined; // the next interactive chat says it
    rememberDefaultModel(key, standard, input.env);
    if (last === standard) return undefined;
    const keep = !chatGpt && oldDefaultModel(vendor, last)?.ended === false;
    return `Omega's default for ${label} is now ${standard}; ${keep ? `keep the old one with /model ${last}` : "/model changes it"}`;
  }
  // A server at an address of the person's own has its own models.
  if (requested !== config?.model || asksOwnServer(vendor, input.env)) return undefined;
  if (oldDefaultModel(account ? key : vendor, requested)?.ended === true)
    return `${requested} has ended ${place}. To choose another: /model ${standard}`;
  if (
    !input.interactive ||
    saved?.model !== requested ||
    !costsNoMore(vendor, standard, requested) ||
    !rememberDefaultModel(key, standard, input.env)
  )
    return undefined;
  return `Your saved model ${requested} was Omega's default for ${label}; the default is now ${standard}. To switch: /model ${standard}`;
}

/** What to tell a person in an interactive chat on the Future AGI gateway whose default model is not the one of the last time. */
export function gatewayDefaultModelNotice(
  model: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const last = lastDefaultModel("gateway", env);
  rememberDefaultModel("gateway", model, env);
  if (last === undefined || last === model) return undefined;
  return `Omega's default for the Future AGI gateway is now ${model}; /model changes it`;
}

/**
 * What to tell a script that pays with `credential`, a key, after the last chat with this provider had a sign-in: from now
 * on each request is billed. Said once. A script goes on, as it did in 1.9.0; an open chat asks before it takes the key.
 */
export function billingChangeNotice(
  vendor: ConnectVendor,
  credential: ProviderCredential | undefined,
  interactive: boolean,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (credential === undefined) return undefined;
  const { label } = VENDOR_PROFILES[vendor];
  const key = `${vendor} credential in ${resolveActiveProfileName(env)}`;
  if (credential.authMode === "oauth") {
    rememberDefaultModel(key, "sign-in", env);
    return undefined;
  }
  const known = rememberedDefaults(env);
  if (interactive || !Object.hasOwn(known, key) || known[key] !== "sign-in") return undefined;
  rememberDefaultModel(key, "key", env);
  const from =
    credential.source === "env"
      ? `the key in ${vendorEnvApiKey(vendor, env)?.envVar ?? "the environment"}`
      : "your saved key";
  return `omega chat: the ${label} sign-in of the last chat is not used any more; ${label} bills each request with ${from}. To sign in again: omega login ${vendor} --oauth`;
}

/** Whether both list prices are known and `model` is not dearer than `than`: an offer must not raise a bill unsaid. */
function costsNoMore(vendor: ConnectVendor, model: string, than: string): boolean {
  const now = modelListPrice(`${vendor}:${model}`);
  const before = modelListPrice(`${vendor}:${than}`);
  return (
    now !== undefined &&
    before !== undefined &&
    now.inputPerMillionUsd <= before.inputPerMillionUsd &&
    now.outputPerMillionUsd <= before.outputPerMillionUsd
  );
}

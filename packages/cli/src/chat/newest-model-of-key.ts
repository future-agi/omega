/**
 * With which model a new key begins: the newest one that the company lists for this very key, so that nobody begins with a model of years
 * ago. The same for a GitHub Copilot sign-in. The one place that chooses it, for `omega setup`, `omega login` and for a key found in the
 * environment. What it finds is remembered as the model
 * that this person has instead of Omega's own default, which every start asks for (`startModel`); a newer default of Omega ends that.
 */
import { modelsForKey } from "../connect/model-list-refresh.js";
import type { ConnectCredential, ConnectVendor } from "../connect/store.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { asksOwnServer } from "./config.js";
import { rememberInsteadOfDefault } from "./default-model-notice.js";
import { usualCostsLess } from "./other-models.js";
import { isAllowed } from "./start-default-model.js";
import { bestModel, newestFor } from "./tui/model-order.js";

/** A person waits. Without an answer in this time it stays with Omega's own default. */
const ANSWER_WITHIN_MS = 1_000;

export interface NewKey {
  readonly vendor: ConnectVendor;
  readonly key: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch | undefined;
}

/**
 * The same for an account that somebody signed in to. Only GitHub Copilot tells such a sign-in its models. It has those of several
 * companies, and a company that uses it can switch off all of one: then it is the best known one of the others.
 */
export async function beginSignInWithNewest(
  credential: ConnectCredential | undefined,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  if (credential?.vendor !== "github-copilot") return undefined;
  const { vendor } = credential;
  const { modelEnv, defaultModel } = VENDOR_PROFILES[vendor];
  if ((env[modelEnv]?.trim() ?? "") !== "") return undefined;
  const { copilotModels } = await import("../connect/copilot-models.js");
  const listed = (await copilotModels(credential, env, fetchImpl))?.filter((id) =>
    isAllowed(vendor, id, env),
  );
  if (listed === undefined || listed.length === 0) return undefined;
  const newest = newestFor(listed, defaultModel) ?? bestModel(listed)!;
  rememberInsteadOfDefault(vendor, defaultModel, newest, env);
  return newest;
}

/** The list that {@link beginWithNewest} chose from. */
let lastList: { readonly vendor: ConnectVendor; readonly models: readonly string[] } | undefined;

/**
 * What a person is told once about the price of `newest`, the model their new key begins with (other-models.ts). Only where the list of this
 * very key has Omega's usual model too, and nothing newer than `newest`.
 */
export function priceOfNewest(
  vendor: ConnectVendor,
  newest: string | undefined,
  env: NodeJS.ProcessEnv,
  listed = lastList?.vendor === vendor ? lastList.models : undefined,
): string | undefined {
  const usual = VENDOR_PROFILES[vendor].defaultModel;
  if (newest === undefined || asksOwnServer(vendor, env)) return undefined;
  if (listed?.includes(usual) !== true || newestFor(listed, usual) !== newest) return undefined;
  return usualCostsLess(vendor, newest, usual, env);
}

let untilTheScreen: string | undefined;
/** Keeps that line for the full screen, which wipes what stood before it. */
export const sayOnTheScreen = (line: string): void => void (untilTheScreen = line);
export function lineForTheScreen(): string | undefined {
  const line = untilTheScreen;
  untilTheScreen = undefined;
  return line;
}

/** Undefined when a variable names the model, the company gives no list in time, or the rules of the organization do not allow that model. */
export async function beginWithNewest({
  vendor,
  key,
  env,
  fetch: fetchImpl = fetch,
}: NewKey): Promise<string | undefined> {
  const { modelEnv, baseUrl = "", defaultModel } = VENDOR_PROFILES[vendor];
  // Who passes on the models of others lists all there are, not the ones of this account.
  if ((env[modelEnv]?.trim() ?? "") !== "" || defaultModel.includes("/")) return undefined;
  let timer: NodeJS.Timeout | undefined;
  const listed = await Promise.race([
    modelsForKey({ vendor, baseUrl, key }, env, fetchImpl).catch(() => undefined),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ANSWER_WITHIN_MS);
    }),
  ]);
  clearTimeout(timer);
  lastList = listed === undefined ? undefined : { vendor, models: listed };
  const newest = listed === undefined ? undefined : newestFor(listed, defaultModel);
  if (newest === undefined || !isAllowed(vendor, newest, env)) return undefined;
  rememberInsteadOfDefault(vendor, defaultModel, newest, env);
  return newest;
}

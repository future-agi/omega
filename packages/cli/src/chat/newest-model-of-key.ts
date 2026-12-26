/**
 * With which model a new key begins: the newest one that the company lists for this very key, so that nobody begins with a model of years
 * ago. The one place that chooses it, for `omega setup` and for a key found in the environment. What it finds is remembered as the model
 * that this person has instead of Omega's own default, which every start asks for (`startModel`); a newer default of Omega ends that.
 */
import { modelsForKey } from "../connect/model-list-refresh.js";
import type { ConnectVendor } from "../connect/store.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { rememberInsteadOfDefault } from "./default-model-notice.js";
import { isAllowed } from "./start-default-model.js";
import { newestFor } from "./tui/model-order.js";

/** A person waits. Without an answer in this time it stays with Omega's own default. */
const ANSWER_WITHIN_MS = 1_000;

export interface NewKey {
  readonly vendor: ConnectVendor;
  readonly key: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch | undefined;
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
  const newest = listed === undefined ? undefined : newestFor(listed, defaultModel);
  if (newest === undefined || !isAllowed(vendor, newest, env)) return undefined;
  rememberInsteadOfDefault(vendor, defaultModel, newest, env);
  return newest;
}

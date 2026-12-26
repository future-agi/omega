// What Add a model needs from omega dev (STUDIO-10X §6.16, lane L3's key intake): one concern. This is the page's
// side of the contract lane L3 serves (its `studio-protocol/src/model-keys.ts` on studio/s1-l3, mirrored here until the
// protocol package carries it on this branch); until the server advertises `model-keys` in `/info` capabilities,
// nothing here is called and the sheet never shows (calm rule 5).
//
//   GET  /studio/v1/entries/{entryId}/model-need   → StudioModelNeed
//   POST /studio/v1/model-keys        { provider, key }   → 200 kept for this session (checked with one cheap call)
//                                                         422 key_refused (not kept) · 503 provider_unreachable (kept)
//                                                         (401 stays the API's own "no valid page key")
//   GET  /studio/v1/model-keys                          → StudioModelKeys (which providers have a credential, and from where)
//   DELETE /studio/v1/model-keys/{provider}              → StudioModelKeys (the session key forgotten; the environment's applies)
//   POST /studio/v1/entries/{entryId}/model-choice { model } → runs this agent on `model` for this session. Not served
//        yet: L3 sends `alternatives` empty, so the sheet never offers it (waysFor).
//
// A pasted key goes only into the POST body over the loopback API with the page's bearer key: never into browser
// storage, a URL, a log or the page's state after the request (the sheet clears it).

import { forgetModelKey, getModelKeys, StudioClientError, type StudioClient, type StudioCredentialVariable, type StudioModelKeys } from "@omega/studio-protocol/client";

export const MODEL_KEYS_CAPABILITY = "model-keys";
/**
 * The server reads which providers have a credential and an entry's model need (names and status only). omega serve
 * advertises it and, for the deployment's operator, `model-keys` too; a server that lists only this says what an entry needs but offers no way to give or forget a key.
 */
export const MODEL_KEY_STATUS_CAPABILITY = "model-key-status";

/** Whether the server says which providers have a credential and what an entry needs. */
export function readsKeyStatus(capabilities: readonly string[] | undefined): boolean {
  return capabilities !== undefined && (capabilities.includes(MODEL_KEY_STATUS_CAPABILITY) || capabilities.includes(MODEL_KEYS_CAPABILITY));
}

/** Whether the server takes and forgets session keys (omega dev, and omega serve for its operator). */
export function takesKeys(capabilities: readonly string[] | undefined): boolean {
  return capabilities !== undefined && capabilities.includes(MODEL_KEYS_CAPABILITY);
}

export interface StudioModelProvider {
  readonly id: string;
  /** "Google Vertex AI" */
  readonly name: string;
  /** "Gemini API key", "service-account key file (its path on this machine)" */
  readonly keyLabel: string;
  /** An API key, or the path of a service-account key file on this machine (Vertex). Absent from older servers: a key. */
  readonly credential?: "api-key" | "service-account-file";
}

export interface StudioModelNeed {
  readonly entryId: string;
  /** The model the agent is written for ("vertex:gemini-3.5-flash"); null for a workflow with no model. */
  readonly model: string | null;
  /** A credential for it was found: an environment variable, a credential file, or a key given this session. */
  readonly ready: boolean;
  readonly provider: StudioModelProvider | null;
  /** Models whose keys Studio found, by variable name only ("OPENAI_API_KEY"). */
  readonly alternatives: ReadonlyArray<{ readonly model: string; readonly variable: string }>;
  /** Setup command; for a not-ready futureagi need with setupNeedsRestart false, display-only diagnostic text. */
  readonly setupCommand: string | null;
  /** What the command sets is read when omega dev starts, so it applies after omega dev is started again. */
  readonly setupNeedsRestart?: boolean;
  /** Every model the entry's agents call, with whether each has a credential here (absent from older servers). */
  readonly models?: ReadonlyArray<{ readonly model: string; readonly provider: string; readonly ready: boolean; readonly leg?: "gateway" | "vendor" | "native" }>;
}

export type KeyCheck = "kept" | "refused" | "unreachable"
  | { readonly outcome: "refused" | "unreachable"; readonly message: string }
  | { readonly outcome: "not-ready"; readonly need: StudioModelNeed };

/** The one-key diagnostic uses existing protocol fields, never a new field rejected by older schema validators. */
export function oneKeyProblem(need: StudioModelNeed): string | undefined {
  return need.provider?.id === "futureagi" && !need.ready && need.setupNeedsRestart === false
    ? need.setupCommand ?? "Studio has not confirmed this model is ready. Paste the key again to re-check its model catalogue."
    : undefined;
}

export const needPath = (entryId: string) => `/studio/v1/entries/${encodeURIComponent(entryId)}/model-need`;
export const KEYS_PATH = "/studio/v1/model-keys";
export const choicePath = (entryId: string) => `/studio/v1/entries/${encodeURIComponent(entryId)}/model-choice`;

export function readModelNeed(api: StudioClient, entryId: string): Promise<StudioModelNeed> {
  return api.send<StudioModelNeed>("GET", needPath(entryId));
}

/** Gives omega dev a key for this session; says whether the provider took it. */
export async function giveSessionKey(api: StudioClient, provider: string, key: string): Promise<KeyCheck> {
  try {
    await api.send("POST", KEYS_PATH, { provider, key });
    return "kept";
  } catch (error) {
    // 422 key_refused: the provider refused it. Never 401, which is this page's own key not being accepted.
    if (error instanceof StudioClientError && (error.code === "key_refused" || error.status === 422)) {
      return provider === "futureagi" ? { outcome: "refused", message: error.message } : "refused";
    }
    if (error instanceof StudioClientError && (error.code === "provider_unreachable" || error.status === 503)) {
      return provider === "futureagi" ? { outcome: "unreachable", message: error.message } : "unreachable";
    }
    if (error instanceof TypeError) return provider === "futureagi"
      ? { outcome: "unreachable", message: "Studio could not confirm the gateway key check. Paste the key again to check it." } : "unreachable";
    throw error;
  }
}

/** A one-key paste can complete the sheet only when a fresh need says the whole entry is ready. Vendors are unchanged. */
export async function giveEntryKey(api: StudioClient, need: StudioModelNeed, key: string): Promise<KeyCheck> {
  if (need.provider === null) throw new Error("Studio has no provider for this entry.");
  const check = await giveSessionKey(api, need.provider.id, key);
  if (check !== "kept" || need.provider.id !== "futureagi") return check;
  const next = await readModelNeed(api, need.entryId);
  return next.ready ? "kept" : { outcome: "not-ready", need: next };
}

export function chooseModel(api: StudioClient, entryId: string, model: string): Promise<unknown> {
  return api.send("POST", choicePath(entryId), { model });
}

/** A provider Studio has a credential for, and where it comes from: a key given this session (it can be forgotten) or omega dev's environment. */
export interface KeySource {
  readonly id: string;
  readonly name: string;
  readonly session: boolean;
  /** Where the credential comes from, in words. */
  readonly where: string;
}

/** What each provider's key is called, by provider id: with the address of one's own that runs send it to. */
export async function readKeyLabels(api: StudioClient): Promise<ReadonlyMap<string, string>> {
  const { providers } = await getModelKeys(api);
  return new Map(providers.flatMap(({ id, keyLabel }) => typeof keyLabel === "string" ? [[id, keyLabel] as const] : []));
}

/** The providers with a credential here, in the server's order; read off own fields only (an answer is data, not a prototype). */
export function keySources(keys: StudioModelKeys): KeySource[] {
  const providers = Object.hasOwn(keys, "providers") && Array.isArray(keys.providers) ? keys.providers : [];
  return providers.flatMap((provider): KeySource[] => {
    const source = Object.hasOwn(provider, "source") ? provider.source : null;
    if (source === "session") return [{ id: provider.id, name: provider.name, session: true, where: "A key you gave this session. omega dev forgets it when it stops." }];
    if (source !== "environment") return [];
    const variables: readonly StudioCredentialVariable[] = Object.hasOwn(provider, "variables") && Array.isArray(provider.variables) ? provider.variables : [];
    const set = variables.filter((variable) => variable.set === true).map((variable) => variable.name);
    const from = set.length === 0 ? "omega dev's environment" : `${set.join(" and ")} in omega dev's environment`;
    return [{ id: provider.id, name: provider.name, session: false, where: `From ${from}. To stop using it, unset it there and start omega dev again.` }];
  });
}

/** Which providers have a credential here, and from where (names only, never a value). */
export function readKeySources(api: StudioClient): Promise<KeySource[]> {
  return getModelKeys(api).then(keySources);
}

/** Forgets the key given this session for a provider; runs read the provider's environment variables again. */
export function forgetSessionKey(api: StudioClient, provider: string): Promise<KeySource[]> {
  return forgetModelKey(api, provider).then(keySources);
}

/** What the sheet says once a session key is forgotten. */
export const forgotWords = (name: string) => `Forgot the ${name} key for this session.`;

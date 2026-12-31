/**
 * An address of the person's own that was saved without a model: its server did not run then, or nobody asked it. It is asked again when
 * a chat starts, for a moment only, and what it says is used. In a chat that somebody sits at it is saved too, as `omega providers discover`
 * saves it; a script changes no settings. A server that says nothing never keeps the chat away: the person is asked for the name of the model.
 */
import { loadModelRegistry } from "../connect/model-registry-overlay.js";
import { nameUnlistedModels, unlistedProvider } from "../connect/model-registry-providers.js";
import { firstEnvKeyVendor } from "./backend-resolution.js";
import { chatProviderCatalogEntryForBackend } from "./provider-catalog-data.js";
import { unnamedRoutePermitted } from "./unnamed-model.js";
import { localOnlyRemoteRefusal } from "../local-only-guard.js";

/** How long a start waits for the list. */
const START_WAIT_MS = 2_000;

/** `models`: it has some now. `silent`: nobody answers at the address. `not-asked`: a project's own file is not written to. */
export type UnlistedAnswer = "models" | "no-list" | "silent" | "key" | "not-asked";

export interface UnlistedService {
  readonly id: string;
  /** How a person knows it: `own at 127.0.0.1:8000`. */
  readonly name: string;
  readonly answer?: UnlistedAnswer | undefined;
  /** The name that it was asked for and does not have. */
  readonly refused?: string | undefined;
}

export interface UnlistedHost {
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string | undefined;
  readonly fetch?: typeof fetch | undefined;
  /** Somebody sits at this chat, so that a list is kept for the next one. */
  readonly saves?: boolean | undefined;
}

export function unlistedService(id: string, env: NodeJS.ProcessEnv): UnlistedService | undefined {
  return unlistedProvider(id, env) === undefined ? undefined : ownAddress(id, env);
}

/** A service of the files under the name that a person knows it by, with a model or without one. */
export function ownAddress(id: string, env: NodeJS.ProcessEnv): UnlistedService | undefined {
  const provider = loadModelRegistry({ env }).providers.find(
    (entry) => entry.id === id.trim().toLowerCase(),
  );
  if (provider === undefined) return undefined;
  const { host } = new URL(provider.baseUrl),
    label = provider.label ?? provider.id;
  return { id: provider.id, name: label === host ? host : `${label} at ${host}` };
}

/**
 * The first such service in the person's own file that a chat may use: its key is there, the company's rules permit it, and it does not
 * have the name of a provider Omega knows, to which the text could go.
 */
export function firstUnlistedService(env: NodeJS.ProcessEnv): UnlistedService | undefined {
  for (const { id, layer, baseUrl } of loadModelRegistry({ env }).providers) {
    if (layer !== "global" || chatProviderCatalogEntryForBackend(id) !== undefined) continue;
    if (localOnlyRemoteRefusal({ env, provider: id, baseUrl }) !== undefined) continue;
    const service = unlistedService(id, env);
    if (service !== undefined && missingVariable(id, env) === undefined && isPermitted(id, env))
      return service;
  }
  return undefined;
}

const isPermitted = (id: string, env: NodeJS.ProcessEnv): boolean => {
  const auth = unlistedProvider(id, env)?.auth;
  return unnamedRoutePermitted(
    auth === undefined || "none" in auth ? { id, keyless: true } : { id },
    env,
  );
};

/**
 * What a start does about an address without a model: `id` is the one that the chat was started with. Without it the first one counts, and
 * only where nothing else could answer the chat, a key of the environment included. `refusal`: why it cannot be used at all.
 */
export async function modelForUnlisted(
  id: string | undefined,
  host: UnlistedHost,
): Promise<(UnlistedService & { readonly refusal?: string }) | undefined> {
  const { env } = host;
  const service =
    id !== undefined
      ? unlistedService(id, env)
      : firstEnvKeyVendor(env) === undefined
        ? firstUnlistedService(env)
        : undefined;
  if (service === undefined || !isPermitted(service.id, env)) return undefined;
  const entry = loadModelRegistry({ env }).providers.find((provider) => provider.id === service.id);
  const localOnly = localOnlyRemoteRefusal({
    env,
    provider: service.id,
    ...(entry?.baseUrl !== undefined ? { baseUrl: entry.baseUrl } : {}),
  });
  if (localOnly !== undefined) return { ...service, refusal: localOnly };
  const variable = missingVariable(service.id, env);
  if (variable !== undefined)
    return { ...service, refusal: `${service.name} is not configured; set ${variable}.` };
  return { ...service, answer: await askUnlistedService(service.id, host) };
}

/** The variable that should hold the key of such a service and is empty. */
export function missingVariable(id: string, env: NodeJS.ProcessEnv): string | undefined {
  const auth = unlistedProvider(id, env)?.auth;
  return auth !== undefined && "env" in auth && !env[auth.env]?.trim() ? auth.env : undefined;
}

/** Asks a service for its models, and uses what it names from now on. One that has a model already is asked too: its name can be wrong. */
export async function askUnlistedService(
  id: string,
  host: UnlistedHost,
  signal: AbortSignal = AbortSignal.timeout(START_WAIT_MS),
): Promise<UnlistedAnswer> {
  const { env, cwd } = host;
  if (loadModelRegistry({ env }).providers.find((entry) => entry.id === id)?.layer !== "global")
    return "not-asked";
  const send = host.fetch ?? fetch;
  const { keepModelsOf, modelsOfProvider } = await import("../models-registry-command.js");
  const { bestModel } = await import("./tui/model-order.js");
  const stopped = new Promise<undefined>((done) => {
    if (signal.aborted) done(undefined);
    else signal.addEventListener("abort", () => done(undefined), { once: true });
  });
  const io = {
    env,
    ...(cwd !== undefined ? { cwd } : {}),
    fetch: ((input, init) =>
      send(input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
      })) as typeof fetch,
  };
  let said = "";
  const listed = await Promise.race([
    modelsOfProvider(id, io, { warn: (line) => (said += line) }).catch(() => undefined),
    stopped,
  ]);
  const ids = (listed?.models ?? [])
    .filter((model) => model.hidden !== true)
    .map((model) => model.id);
  const best = bestModel(ids);
  if (listed !== undefined && best !== undefined) {
    nameUnlistedModels(id, [best, ...ids.filter((one) => one !== best)], env, { replaces: true });
    // A home that cannot be written to costs nothing but the question at the next start.
    if (host.saves === true) void keepModelsOf(id, listed.models, io).catch(() => undefined);
    return "models";
  }
  if (/\bHTTP 40[13]\b/u.test(said)) return "key";
  return listed === undefined && (said === "" || said.includes("could not fetch it"))
    ? "silent"
    : "no-list";
}

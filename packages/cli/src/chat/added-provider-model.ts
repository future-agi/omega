/**
 * `--model <provider>/<model>` and `--model <provider>:<model>` for a provider the user added (`omega providers add`,
 * models.json, or providers.json).
 *
 * The registry that reads `openai/gpt-5-mini` knows only Omega's own vendors, so the id of an added provider read as
 * part of a model name: the launch was refused as naming no backend, or the whole text was sent to whichever backend
 * was saved. {@link addedProviderModelArgs} turns such a launch into the `--backend <provider> --model <model>` it
 * means, the one form every surface already reads, as `/model <provider>/<model>` does inside a chat.
 */
import { readChatModelMemory } from "./chat-model-memory.js";
import type { CustomProviderDef } from "./custom-providers/types.js";
import {
  chatProviderAliasOf,
  chatProviderCatalogEntryForBackend,
} from "./provider-catalog-data.js";
import { loadCustomProviders } from "./custom-providers/with-overlay.js";
import { loadModelRegistry } from "../connect/model-registry-overlay.js";
import { valueAfter } from "./utils.js";

interface AddedProvider {
  readonly id: string;
  /** The model ids it lists; empty for a provider with no models yet. */
  readonly models: readonly string[];
  readonly defaultModel?: string;
}

/** Every provider the user added, also one whose id `--backend` reads as Omega's own. An unreadable file adds none. */
function everyAddedProvider(env: NodeJS.ProcessEnv): readonly CustomProviderDef[] {
  try {
    return loadCustomProviders(env);
  } catch {
    return [];
  }
}

/** The providers the user added that `--backend <id>` starts a chat on. */
export function addedProviders(env: NodeJS.ProcessEnv): readonly AddedProvider[] {
  return everyAddedProvider(env).filter(
    ({ id }) => chatProviderCatalogEntryForBackend(id) === undefined,
  );
}

/** Whether `--backend <id>`, or a saved `<id>`, is a provider the user added. */
export function isAddedBackend(id: string, env: NodeJS.ProcessEnv): boolean {
  const wanted = id.trim().toLowerCase();
  return addedProviders(env).some((added) => added.id.toLowerCase() === wanted);
}

/**
 * Why a chat does not start on the provider the user added as `id`: that is also a name of one of Omega's own backends
 * (`local` is echo, `claude` is anthropic), and a start means that one. Undefined for every other id.
 */
export function addedProviderNotStarted(id: string, env: NodeJS.ProcessEnv): string | undefined {
  const own = chatProviderAliasOf(id);
  const wanted = id.trim().toLowerCase();
  if (
    own === undefined ||
    !everyAddedProvider(env).some((added) => added.id.toLowerCase() === wanted)
  )
    return undefined;
  return `provider ${wanted} is not in use: "${wanted}" is also a name of Omega's own backend ${own}, and a chat starts on that one. To start a chat on your provider, add it with another --id (omega providers add)`;
}

/**
 * The added provider `name` is the id of. One the user's own models.json declares but that has no models counts, so the
 * launch reaches it and says what it lacks; one from a project file counts only once that directory is trusted.
 */
function addedProviderNamed(name: string, env: NodeJS.ProcessEnv): AddedProvider | undefined {
  if (chatProviderCatalogEntryForBackend(name) !== undefined) return undefined;
  const wanted = name.toLowerCase();
  const usable = addedProviders(env).find((provider) => provider.id.toLowerCase() === wanted);
  if (usable !== undefined) return usable;
  try {
    const declared = loadModelRegistry({ env }).providers.find(
      (provider) => provider.layer === "global" && provider.id === wanted,
    );
    return declared !== undefined ? { id: declared.id, models: [] } : undefined;
  } catch {
    return undefined;
  }
}

function providerLists(provider: AddedProvider, model: string): boolean {
  return provider.defaultModel === model || provider.models.includes(model);
}

/**
 * The launch arguments with an added provider's id taken off the front of `--model` and given as `--backend`. The
 * arguments come back unchanged when:
 *
 * - `--backend` is given, in either form: it says where the text may go, and the name goes there as it is written;
 * - `--model` does not start with an added provider's id and `/` or `:`, or names no model after it.
 *
 * The provider named in `--model` is used over the saved backend, as `--model openai:<model>` is, and also when that
 * backend has a model of this name: which provider answers never depends on a list. The whole text stays the model's
 * name when that provider lists it (`moonshotai/Kimi-K2` on a provider named `moonshotai`), and when it is the model
 * saved with that provider.
 *
 * A launch comes through here more than once (the full-screen chat applies the config, then its start does). The result
 * always holds `--backend`, so the second time leaves it as it is.
 */
export function addedProviderModelArgs(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  saved: { readonly backend?: string; readonly model?: string } = {},
): readonly string[] {
  if (args.some((arg) => arg === "--backend" || arg.startsWith("--backend="))) return args;
  const model = valueAfter(args, "--model")?.trim();
  const match = model === undefined ? null : /^([^/:\s]+)[/:](\S.*)$/u.exec(model);
  if (match === null) return args;
  const provider = addedProviderNamed(match[1]!, env);
  if (provider === undefined) return args;
  const isSavedPair =
    saved.model === model && saved.backend?.toLowerCase() === provider.id.toLowerCase();
  const out = [...args];
  if (!isSavedPair && !providerLists(provider, model!)) {
    const flag = args.indexOf("--model");
    if (flag >= 0) out[flag + 1] = match[2]!;
    else out[args.findIndex((arg) => arg.startsWith("--model="))] = `--model=${match[2]!}`;
  }
  return [...out, "--backend", provider.id];
}

/** `model` read as {@link addedProviderModelArgs} reads `--model`, for a place that takes the name on its own. */
export function addedProviderModel(
  model: string,
  env: NodeJS.ProcessEnv,
): { readonly backend: string; readonly model: string } | undefined {
  const args = addedProviderModelArgs(["--model", model], env);
  const backend = valueAfter(args, "--backend");
  return backend === undefined ? undefined : { backend, model: args[1]! };
}

/**
 * What line mode's `/model` answers to a name of an added provider when the chat cannot move there: the command for a
 * chat on that one. Undefined for every other name, and for the provider the chat is on (`active`).
 */
export function addedProviderNeedsNewChat(
  target: string,
  env: NodeJS.ProcessEnv,
  active?: string,
): string | undefined {
  const added = addedProviderModel(target, env);
  return added === undefined || added.backend.toLowerCase() === active?.toLowerCase()
    ? undefined
    : `${added.backend} is a provider you added, and /model does not change the provider in this chat. For a chat there: omega chat --backend ${added.backend} --model ${added.model}`;
}

/**
 * How to run `model` on a provider the user added, for a launch that named no backend: the providers that list it when
 * there are any, else every one. One whose name means a built-in backend is no choice: chat would use that one. Those
 * whose key the person said no to come last.
 * Undefined when none was added.
 */
export function addedProviderChoices(
  model: string | undefined,
  env: NodeJS.ProcessEnv,
):
  | {
      readonly ids: readonly string[];
      readonly listsModel: boolean;
      /** The variable with the key of the first one, when the person said no to it. */
      readonly declinedKey?: string;
    }
  | undefined {
  const providers = addedProviders(env).filter(
    ({ id }) => shadowedProviderNote(id, "") === undefined,
  );
  if (providers.length === 0) return undefined;
  const wanted = model?.toLowerCase();
  const listing = providers.filter(
    ({ defaultModel, models }) =>
      wanted !== undefined &&
      [defaultModel, ...models].some((listed) => listed?.toLowerCase() === wanted),
  );
  const declined = declinedAddedProviders(env);
  const ids = (listing.length > 0 ? listing : providers)
    .map((provider) => provider.id)
    .sort((one, other) => Number(declined.has(one)) - Number(declined.has(other)));
  const declinedKey = declined.get(ids[0]!);
  return {
    ids,
    listsModel: listing.length > 0,
    ...(declinedKey !== undefined ? { declinedKey } : {}),
  };
}

/** The providers the user added that take a key they said no to, as their key or in a header, and its variable. */
export function declinedAddedProviders(env: NodeJS.ProcessEnv): ReadonlyMap<string, string> {
  const refused = readChatModelMemory(env).refusedEnvKeys;
  const found = new Map<string, string>();
  if (refused.length === 0) return found;
  for (const { id, apiKeyEnv, headers } of everyAddedProvider(env)) {
    const variables = [apiKeyEnv, ...headerVariables(headers)];
    const declined = variables.find((name) => refused.includes(name));
    if (declined !== undefined) found.set(id, declined);
  }
  return found;
}

/** Said beside the command that starts a chat on such a provider: that command uses the key. */
export const declinedKeyNote = (id: string, variable: string): string =>
  `${id} uses the key in ${variable}, which you said no to before`;

/** The variables that are set and that your own provider `id` takes its key from, or sends in a header. */
export function addedProviderVariables(
  id: string,
  env: NodeJS.ProcessEnv,
): { readonly key?: string; readonly header?: string } {
  const provider = everyAddedProvider(env).find((added) => added.id === id);
  const isSet = (name: string): boolean => Object.hasOwn(env, name) && Boolean(env[name]?.trim());
  const key = provider?.apiKeyEnv ?? "";
  const header = headerVariables(provider?.headers).find(isSet);
  return { ...(isSet(key) ? { key } : {}), ...(header !== undefined ? { header } : {}) };
}

const headerVariables = (headers: CustomProviderDef["headers"] = {}): readonly string[] =>
  Object.values(headers).map((value) => (typeof value === "string" ? "" : value.env));

/**
 * What a launch that names no backend says about the providers the user added, with the command that uses the first:
 * they are connected, so "no model is connected" would be false. `flags` follow the backend in that command. Undefined
 * when none was added.
 */
export function addedProviderHint(flags: string, env: NodeJS.ProcessEnv): string | undefined {
  const ids = addedProviderChoices(undefined, env)?.ids;
  if (ids === undefined) return undefined;
  const named = ids.length === 1 ? `the provider ${ids[0]}` : `providers (${shortList(ids)})`;
  return `You added ${named}: run \`omega chat --backend ${ids[0]}${flags}\` to use ${ids.length === 1 ? "it" : "the first"}.`;
}

/** The model ids that the provider the user added as `id` lists; empty for every other id. */
export function addedProviderModels(id: string, env: NodeJS.ProcessEnv): readonly string[] {
  return addedProviders(env).find((provider) => provider.id === id)?.models ?? [];
}

function shortList(ids: readonly string[]): string {
  return ids.length <= 5
    ? ids.join(", ")
    : `${ids.slice(0, 5).join(", ")} and ${ids.length - 5} more`;
}
import { shadowedProviderNote } from "../connect/custom-provider-name.js"; // appended so no line above moves

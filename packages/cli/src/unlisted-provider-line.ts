import { describeModelRoute } from "@omega/core";
import { loadManagedSettings, matchesPolicyPattern } from "./chat/managed-settings.js";
import { ONE_KEY_NAMES, coreSendsOneKey, providerListed } from "./sign-in-policy.js";

type Env = Readonly<Record<string, string | undefined>>;
/** What this reads of a loaded project: the models that each entry has registered. */
interface LoadedEntry {
  readonly body?: { readonly fixture?: { readonly app?: unknown } | undefined } | undefined;
}

/**
 * The line for the administrator when a server starts (`omega serve`, `omega dev`, `omega studio`) and the managed list of
 * providers does not name one that its project uses. These servers do not go by that list, so they start as before.
 * Undefined when there is no list, or when the list permits the project's runs as far as the keys that are seen here tell.
 */
export function unlistedProviderLine(
  command: string,
  entries: readonly LoadedEntry[],
  env: Env,
): string | undefined {
  const { settings, sourcePath } = loadManagedSettings(env as NodeJS.ProcessEnv);
  const list = settings.auth?.allowedProviders;
  if (list === undefined) return undefined;
  const providers = [...new Set(entries.flatMap(registeredModels).flatMap(providerNamed))].sort();
  const oneKeyListed = ONE_KEY_NAMES.some((name) =>
    list.some((rule) => matchesPolicyPattern(rule, name)),
  );
  // Where the gateway's one key answers for a provider, its runs go to Future AGI, and the list has to name that.
  const byOneKey = providers.filter(
    (provider) => provider === GATEWAY || coreSendsOneKey(env, provider),
  );
  const others = providers.filter((provider) => !byOneKey.includes(provider));
  const names = others.filter(
    (provider) => !providerListed(env, provider) && !(oneKeyListed && mayGetOneKey(env, provider)),
  );
  if (byOneKey.length > 0 && !oneKeyListed) names.push("future-agi");
  if (names.length === 0) return undefined;
  const answered = byOneKey.filter((provider) => provider !== GATEWAY).join(", ");
  const why =
    names.includes("future-agi") && answered !== ""
      ? ` AGENTCC_API_KEY, a key of Future AGI, answers for ${answered}.`
      : "";
  return `omega ${command}: the list of allowed providers in ${sourcePath ?? "the managed settings"} does not name ${names.join(", ")}.${why} This server does not go by that list. To keep a provider out, give the server no key for it.`;
}

/** The worker enumerates them once it has loaded the project (`configuredModels` in @omega/studio). */
function registeredModels({ body }: LoadedEntry): readonly string[] {
  const app = body?.fixture?.app as
    | { readonly studioConfiguredModels?: readonly { readonly id: string }[] }
    | undefined;
  return (app?.studioConfiguredModels ?? []).map(({ id }) => id);
}

/** The gateway by its own name in a model id. */
const GATEWAY = "futureagi";

/** The provider of `<provider>:<model>`, when @omega/core knows it. A project's own provider has any id it likes. */
function providerNamed(model: string): readonly string[] {
  const provider = /^\s*([^/:\s]+):/u.exec(model)?.[1]?.toLowerCase();
  if (provider === undefined || provider === "echo") return [];
  return provider === GATEWAY || route(provider) !== undefined ? [provider] : [];
}

/**
 * Whether the gateway's one key may still answer for `provider`: neither that key nor one of the provider's own is seen here,
 * and the project may set either. Never for a provider that core does not send there, such as Ollama.
 */
function mayGetOneKey(env: Env, provider: string): boolean {
  const own = route(provider)?.requiredEnv[0] ?? [];
  if (own.some((key) => Boolean(env[key]?.trim()))) return false;
  return coreSendsOneKey({ AGENTCC_API_KEY: `sk-agentcc-${"0".repeat(32)}` }, provider);
}

function route(provider: string): ReturnType<typeof describeModelRoute> | undefined {
  try {
    return describeModelRoute(`${provider}:any`, { env: {} });
  } catch {
    return undefined;
  }
}

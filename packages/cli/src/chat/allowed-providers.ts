import { loadManagedSettings, matchesPolicyPattern } from "./managed-settings.js";
import { chatProviderBackendId } from "./provider-catalog.js";
import { CONNECT_VENDORS, VENDOR_PROFILES } from "../connect/vendor-metadata.js";

/** The names a list can use for the Future AGI gateway. */
const GATEWAY_NAMES: readonly string[] = ["gateway", "future-agi", "futureagi"];

/** The providers that the managed settings name in `auth.allowedProviders`, or undefined when they have no such list. */
export function allowedProviderList(env: NodeJS.ProcessEnv): readonly string[] | undefined {
  return loadManagedSettings(env).settings.auth?.allowedProviders;
}

/** Whether `list` names the provider, as it is asked about a `--backend`. */
function permits(list: readonly string[], vendor: string): boolean {
  const backend = chatProviderBackendId(vendor);
  const names = backend === "gateway" ? GATEWAY_NAMES : [vendor, backend];
  return names.some((name) => list.some((rule) => matchesPolicyPattern(rule, name)));
}

/** The part of `candidates` that an automatic choice may take: without a list all of them. */
export function allowedCandidates<T extends { readonly vendor: string }>(
  candidates: readonly T[],
  env: NodeJS.ProcessEnv,
): readonly T[] {
  const list = allowedProviderList(env);
  return list === undefined ? candidates : candidates.filter(({ vendor }) => permits(list, vendor));
}

/** Whether a chat that names no provider may start on Vertex AI, whose credential is set. */
export function vertexAllowed(env: NodeJS.ProcessEnv): boolean {
  return allowedCandidates([{ vendor: "vertex" }], env).length > 0;
}

/**
 * Why `--model auto` does not start: the list leaves none of the providers that are set up. The start card
 * (`buildChatStartupActionableFailure`) shows the first sentence and then the way out.
 */
export function noAllowedProviderMessage(list: readonly string[]): string {
  const allows =
    list.length === 0 ? "allow no provider" : `allow only these providers: ${list.join(", ")}`;
  const withKey = CONNECT_VENDORS.filter((id) => VENDOR_PROFILES[id].keyless !== true);
  const vendor = list.flatMap((rule) => withKey.filter((id) => permits([rule], id)))[0];
  const gateway = permits(list, "gateway");
  const ways = [
    ...(vendor !== undefined
      ? [`add one of them, for example with \`omega login ${vendor}\``]
      : []),
    ...(gateway
      ? ["name a model that Future AGI serves, for example with `--model openai/gpt-6-luna`"]
      : []),
    "ask the person who manages these settings to add yours",
  ];
  return `--model auto did not start: the managed settings of your organization ${allows}, and it found no key or sign-in for them. Nothing was sent. To go on, ${ways.join(", or ")}.`;
}

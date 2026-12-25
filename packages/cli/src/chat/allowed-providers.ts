import { matchesPolicyPattern } from "./managed-settings.js";
import { chatProviderBackendId } from "./provider-catalog.js";
import { CONNECT_VENDORS, VENDOR_PROFILES } from "../connect/vendor-metadata.js";

/** The names a list can use for the Future AGI gateway. */
const GATEWAY_NAMES: readonly string[] = ["gateway", "future-agi", "futureagi"];

/** Whether `list` names the provider, as it is asked about a `--backend`. */
function permits(list: readonly string[], vendor: string): boolean {
  const backend = chatProviderBackendId(vendor);
  const names = backend === "gateway" ? GATEWAY_NAMES : [vendor, backend];
  return names.some((name) => list.some((rule) => matchesPolicyPattern(rule, name)));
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

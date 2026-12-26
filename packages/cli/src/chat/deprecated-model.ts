import { isDeprecatedModel } from "../connect/models-dev.js";
import type { ConnectVendor } from "../connect/store.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { asksOwnServer } from "./config.js";

/** What to say when a person picks a model that models.dev marks as deprecated. A server at an address of their own has its own models. */
export function deprecatedModelNote(
  vendor: ConnectVendor | undefined,
  model: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (vendor === undefined || !isDeprecatedModel(vendor, model) || asksOwnServer(vendor, env))
    return undefined;
  const { defaultModel, label } = VENDOR_PROFILES[vendor];
  const other =
    defaultModel === model || isDeprecatedModel(vendor, defaultModel)
      ? ""
      : ` Omega's default there: /model ${defaultModel}`;
  return `${model} is marked as deprecated at models.dev, so ${label} may end it.${other}`;
}

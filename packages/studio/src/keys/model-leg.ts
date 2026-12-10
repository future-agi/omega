// Which leg a model takes, for the models listing and a model need: one concern. Core says it (describeModelRoute, the
// table its factory reads), with the same route options Studio's Try and vendor-credential gate use, from which
// variables are PRESENT in `env` only. Nothing read from `env` is returned: not a key, a prefix or a value.

import { describeModelRoute } from "@omega/core";
import type { StudioModelLeg } from "@omega/studio-protocol";

/**
 * The leg `model` takes, or undefined when Core cannot say: an id with no vendor prefix (Studio builds no vendor route for it,
 * as Try does), an id Core does not know, or a description that throws (a gateway-shaped variable that is not a gateway key).
 */
export function studioModelLeg(model: string, env: NodeJS.ProcessEnv, oneKeyRoute: boolean): StudioModelLeg | undefined {
  if (!model.includes(":")) return undefined;
  try {
    const described = describeModelRoute(model, { env, ...(oneKeyRoute ? {} : { oneKey: false as const }) });
    if (described.source === "native") return "native";
    return Object.hasOwn(described, "billing") && described.billing === "Future AGI credits" ? "gateway" : "vendor";
  } catch { return undefined; }
}

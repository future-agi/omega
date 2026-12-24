/**
 * Which model routes go to the Future AGI gateway. This file imports nothing at run time: the gateway's provider needs
 * it, and that provider is part of the small module graph a code worker starts with.
 */
import type { ModelProvider } from "@omega/core";

/** The routes known to go to the Future AGI gateway from where they were made. */
const futureAgiRoutes = new WeakSet<object>();

/** Notes that `route` goes to the Future AGI gateway, whatever the settings say. */
export function declareFutureAgiRoute(route: object): void {
  futureAgiRoutes.add(route);
}

/** Whether `provider` was made for the Future AGI gateway. No settings are read: a server of your own is never meant. */
export function isFutureAgiRoute(
  provider: Pick<ModelProvider, "billingSource" | "route">,
): boolean {
  const { billingSource, route } = provider;
  return billingSource === "managed" || (route !== undefined && futureAgiRoutes.has(route));
}

/**
 * Whether the CLI's `gateway` backend calls the Future AGI gateway here (`omega login` or `AGENTCC_API_KEY`) and not the
 * server of `OMEGA_MODEL_BASE_URL`. That backend's errors do not carry what core's shared rule reads.
 */
export function callsFutureAgiGateway(provider: ModelProvider, env: NodeJS.ProcessEnv): boolean {
  if (provider.billingSource === "managed") return true;
  const { route } = provider;
  if (route?.providerId !== "gateway") return false;
  if (futureAgiRoutes.has(route)) return true;
  const ownServer = (env.OMEGA_MODEL_BASE_URL?.trim() ?? "") !== "";
  return !ownServer || env.OMEGA_MODEL_API_KEY?.trim().startsWith("sk-agentcc-") === true;
}

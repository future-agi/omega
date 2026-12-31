import type { StudioSwarmHub } from "@omega/studio";
import { swarmHubTarget } from "../omega-server-client.js";

/**
 * The remote swarm whose board omega dev shows on the Society screen: `OMEGA_SWARM_HUB_URL` names the hub and the swarm
 * (`https://hub.example.com/swarm/v1/swarms/<id>`), and `OMEGA_SWARM_TOKEN` holds the swarm's token. Nothing without
 * the address. A wrong address, or one without a token, stops the start with the reason.
 */
export function devSwarmHub(env: NodeJS.ProcessEnv): { readonly swarmHub?: StudioSwarmHub } {
  const address = Object.hasOwn(env, "OMEGA_SWARM_HUB_URL")
    ? env.OMEGA_SWARM_HUB_URL?.trim()
    : undefined;
  if (address === undefined || address === "") return {};
  const token = Object.hasOwn(env, "OMEGA_SWARM_TOKEN") ? env.OMEGA_SWARM_TOKEN?.trim() : undefined;
  if (token === undefined || token === "")
    throw new Error("OMEGA_SWARM_HUB_URL needs OMEGA_SWARM_TOKEN, the swarm's own token.");
  return { swarmHub: { ...swarmHubTarget("OMEGA_SWARM_HUB_URL", address, undefined), token } };
}

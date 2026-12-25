import { remoteChatRouteBlockReason } from "../chat/durable-turn.js";
import { isLoopbackHost } from "../connect/model-registry-overlay.js";

/** Why `OMEGA_LOCAL_ONLY` forbids `omega provider check --live` a request to `url`, or undefined when it does not. */
export function localOnlyCheckRefusal(url: unknown, env: NodeJS.ProcessEnv): string | undefined {
  if (remoteChatRouteBlockReason({ env }) === undefined) return undefined;
  try {
    if (isLoopbackHost(new URL(String(url)).hostname)) return undefined;
  } catch {
    // An address that does not parse is not known to be on this computer.
  }
  return "OMEGA_LOCAL_ONLY is set and this address is not on this computer, so nothing was sent. Unset OMEGA_LOCAL_ONLY to check it.";
}

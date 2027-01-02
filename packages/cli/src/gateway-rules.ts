/**
 * The managed sign-in rules (`auth`) for the Future AGI gateway, where its login is made and where its key is sent outside a
 * chat. Free of `@omega/core`: `omega login gateway`, `omega whoami` and `omega credits` start without it.
 */
import { managedLoginRefusal, withoutOrgFlag } from "./chat/managed-settings.js";
import { isFutureAgiAddress } from "./connect/own-address.js";
import { loadGatewayAuth } from "./gateway-auth-store.js";

type GatewayEnv = Readonly<Record<string, string | undefined>>;

/** What a rule may call the Future AGI gateway, beside `gateway`. The managed settings page uses the first. */
export const GATEWAY_NAMES: readonly string[] = ["future-agi", "futureagi"];

/**
 * Whether the backend `gateway` is the Future AGI gateway (its own address, or the one of the login or of the one key), and
 * not another server the person gave by address.
 */
export function isFutureAgiGateway(env: GatewayEnv, given: string | undefined): boolean {
  const address = given?.trim() || env["OMEGA_MODEL_BASE_URL"]?.trim();
  if (!address || isFutureAgiAddress(address)) return true;
  const host = (url: string | undefined): string | undefined =>
    url !== undefined && URL.canParse(url) ? new URL(url).host : undefined;
  const stored = loadGatewayAuth(env as NodeJS.ProcessEnv);
  return (
    host(address) !== undefined &&
    [env["AGENTCC_BASE_URL"], env["OMEGA_GATEWAY_URL"], env["OMEGA_AUTH_URL"], stored?.gatewayUrl, stored?.authUrl].some(
      (known) => host(known) === host(address),
    )
  );
}

/** Why the saved login of the gateway, or its key in the environment, is not sent outside a chat; undefined when the rules allow it. */
export function savedGatewayLoginRefusal(env: NodeJS.ProcessEnv): string | undefined {
  const refusal = gatewayLoginRefusal(env, undefined);
  if (refusal === undefined) return undefined;
  const { user } = loadGatewayAuth(env) ?? {};
  const kept =
    user === undefined
      ? ""
      : ` The saved login of ${user.name} <${user.email}> is still there; omega logout gateway removes it.`;
  return `${withoutOrgFlag(refusal)} Nothing was sent.${kept}`;
}

/**
 * What a login of the gateway says when the rules forbid it. `org` is the organization of `--org`. A login at a company's own
 * gateway goes by the same names: a chat on that login does too ({@link isFutureAgiGateway}).
 */
export function gatewayLoginRefusal(
  env: NodeJS.ProcessEnv,
  org: string | undefined,
): string | undefined {
  return managedLoginRefusal(env, "gateway", [...GATEWAY_NAMES, "gateway"], org);
}

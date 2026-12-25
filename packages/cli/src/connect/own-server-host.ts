import { variableThatMovesIt } from "./saved-key-address.js";

/**
 * The host that a variable such as ANTHROPIC_BASE_URL names in the place of the provider's own, or undefined. The host only:
 * the path of a proxy can hold a secret.
 */
export function ownServerHost(
  vendor: string,
  isSignIn: boolean,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const variable = variableThatMovesIt(vendor, isSignIn, env);
  if (variable === undefined) return undefined;
  const value = env[variable]?.trim() ?? "";
  for (const whole of [value, `https://${value}`]) {
    if (!URL.canParse(whole)) continue;
    const { host, protocol } = new URL(whole);
    if (host !== "" && /^https?:$/u.test(protocol)) return host;
  }
  return value.replace(/^.*@/u, "").replace(/[/?#].*$/u, "");
}

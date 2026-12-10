export const MANAGED_TUI_BEARER_ENV = "OMEGA_MANAGED_BEARER";
export const DEPRECATED_MANAGED_TUI_ACCOUNT_BEARER_ENV = "OMEGA_MANAGED_ACCOUNT_BEARER";

export const MANAGED_TUI_AUTH_CONFIGURATION_REQUIRED_MESSAGE =
  "managed authentication or endpoint configuration is unavailable";

/** Read an explicit managed bearer without accepting broader daemon or provider credentials. */
export function readManagedTuiBearer(env: NodeJS.ProcessEnv): string | undefined {
  for (const name of [MANAGED_TUI_BEARER_ENV, DEPRECATED_MANAGED_TUI_ACCOUNT_BEARER_ENV] as const) {
    const bearer = env[name]?.trim();
    if (bearer !== undefined && bearer.length > 0) {
      return bearer;
    }
  }
  return undefined;
}

import { checkManagedLoginPolicy, loadManagedSettings } from "../managed-settings.js";
import type { ReusableLoginVendor } from "../reusable-login.js";

/** The provider that a sign-in of another tool is saved under when a chat starts with it. */
export const FOUND_LOGIN_PROVIDER: Readonly<Record<ReusableLoginVendor, string>> = {
  codex: "openai",
  "claude-code": "anthropic",
  "github-copilot": "github-copilot",
};

/** Why managed settings do not allow starting with this sign-in, or undefined when they do. */
export function foundLoginRefusal(
  login: ReusableLoginVendor,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const managed = loadManagedSettings(env);
  if (managed.failClosed === true) {
    return `managed settings failed closed (${managed.errors.join("; ") || "malformed admin file"}).`;
  }
  const orgId = env["OMEGA_ORG_ID"]?.trim();
  const check = checkManagedLoginPolicy(managed.settings, {
    method: "oauth-browser",
    provider: FOUND_LOGIN_PROVIDER[login],
    ...(orgId !== undefined && orgId.length > 0 ? { orgId } : {}),
  });
  return check.allowed ? undefined : check.reason;
}

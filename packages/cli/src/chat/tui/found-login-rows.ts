import { checkManagedLoginPolicy, loadManagedSettings } from "../managed-settings.js";
import { detectReusableLoginEntries, type ReusableLoginVendor } from "../reusable-login.js";
import { authMenuOffers } from "./auth-menu-offers.js";
import type { TuiModelOption } from "./types.js";

/** The provider that a sign-in of another tool is saved under when a chat starts with it. */
export const FOUND_LOGIN_PROVIDER: Readonly<Record<ReusableLoginVendor, string>> = {
  codex: "openai",
  "claude-code": "anthropic",
  "github-copilot": "github-copilot",
};

/** The sign-in in words: which account, and the tool it was made in. Never an address. */
export function foundLoginName(login: ReusableLoginVendor): string {
  return login === "codex"
    ? "ChatGPT sign-in from Codex"
    : login === "claude-code"
      ? "Claude sign-in from Claude Code"
      : "GitHub Copilot sign-in from your editor";
}

/**
 * The found sign-ins that the start screen lists below its own two rows. Pure. One that is on screen keeps its
 * place, and one found later goes below it, so the row under the cursor never becomes another one just as Enter is
 * pressed. None is listed before the providers are known, and none that would replace a provider connected in Omega.
 */
export function foundLoginRows(
  shown: readonly ReusableLoginVendor[],
  found: readonly ReusableLoginVendor[],
  options: readonly TuiModelOption[],
): readonly ReusableLoginVendor[] {
  if (options.length === 0) return shown;
  const connected = (login: ReusableLoginVendor): boolean =>
    options.some(
      (option) =>
        option.configured &&
        option.via === "connect" &&
        option.vendor === FOUND_LOGIN_PROVIDER[login],
    );
  return [...shown, ...found.filter((login) => !shown.includes(login) && !connected(login))];
}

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

/** Whether the start screen has a found sign-in to offer. A `claude` program alone is none: nobody may be signed in to it. */
export function foundLoginOnLaunch(env: NodeJS.ProcessEnv): boolean {
  return detectReusableLoginEntries({ env }).some(
    (entry) =>
      entry.source === "file" &&
      authMenuOffers({ reuse: entry.vendor }) &&
      foundLoginRefusal(entry.vendor, env) === undefined,
  );
}

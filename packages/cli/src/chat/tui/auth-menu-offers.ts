import type { ReusableLoginVendor } from "../reusable-login.js";

/** Known actions, including retained handlers that are not offered in the full-screen menu. */
export type AuthMethod = "reuse" | "browser-anthropic" | "browser-openai" | "apikey";
export type AuthMenuEntry = { readonly method: AuthMethod } | { readonly reuse: ReusableLoginVendor };
const REUSABLE_LOGIN_ORDER: readonly ReusableLoginVendor[] = ["codex"];

/**
 * One non-UI rule for the full-screen menu and `/import agents` guidance. Ruling 496 hides both
 * ChatGPT-subscription entry points until OT-FIX-TUI-2-b proves them end to end. There is no Claude
 * reusable vendor. A reuse row is offered only when it can import an offered login.
 * Supported shell and line-mode routes are independent of this menu rule.
 */
export function authMenuOffers(entry: AuthMenuEntry): boolean {
  if ("reuse" in entry) return entry.reuse !== "codex";
  if (entry.method === "browser-openai") return false;
  return entry.method !== "reuse" || REUSABLE_LOGIN_ORDER.some((reuse) => authMenuOffers({ reuse }));
}

export const AUTH_MENU_REUSABLE_LOGINS: readonly ReusableLoginVendor[] =
  REUSABLE_LOGIN_ORDER.filter((reuse) => authMenuOffers({ reuse }));

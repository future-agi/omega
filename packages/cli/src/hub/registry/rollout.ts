/**
 * The Hub's controlled rollout, as the CLI sees it (READINESS 3.13). Until the Hub is open to
 * everyone, the registry serves a read only to a member of an organisation it has admitted, and its
 * refusals use the same codes on every Future AGI wall:
 *
 *   404 `product_not_admitted`      nobody signed in, or the signed-in organisation is not admitted;
 *   503 `product_paused`            an operator paused the Hub (or its installs), with Retry-After;
 *   503 `verification_unavailable`  the registry could not read its rollout state, with Retry-After.
 *
 * The client (client.ts) shows the Hub token you have when an anonymous read is refused. What is
 * left is one sentence per refusal saying what happened and what to do, never "not found": a
 * refused reference is not evidence that the entry does not exist.
 */
import { RegistryError, NOT_ADMITTED } from "./client.js";
import { tokenPage } from "./config.js";

export const PAUSED = "product_paused";
export const UNAVAILABLE = "verification_unavailable";

export interface RolloutRefusal {
  /** 2 when signing in may help (no token was shown), 1 otherwise. */
  readonly code: number;
  readonly message: string;
}

const later = (retryAfter: string | null) => (retryAfter && /^\d+$/.test(retryAfter) ? `Try again in ${retryAfter} s.` : "Try again later.");
const sentence = (...parts: string[]) => parts.filter((part) => part !== "").join(" ");

/**
 * The refusal sentence for a rollout answer, or null when `error` is not one. `identified` says
 * whether the refused request carried a Hub token; `action` ends the sentence ("Nothing was installed.").
 */
export function rolloutRefusal(error: unknown, context: { registry: string; identified: boolean; env: NodeJS.ProcessEnv; action: string }): RolloutRefusal | null {
  if (!(error instanceof RegistryError)) return null;
  const { registry, identified, env, action } = context;
  if (error.code === NOT_ADMITTED) {
    if (!identified) {
      return {
        code: 2,
        message: sentence(
          `The Omega Hub at ${registry} is not open to everyone yet: during its rollout it answers only members of the organisations it has admitted, signed in with a Hub token.`,
          action,
          `If your organisation has access, create a token at ${tokenPage(registry, env)} and run omega hub login --registry ${registry} (or set OMEGA_HUB_TOKEN), then try again.`
        )
      };
    }
    return { code: 1, message: sentence(`The Omega Hub at ${registry} has not admitted your organisation yet (it is in a staged rollout), so it shows you nothing.`, action, "Ask your Future AGI contact for early access.") };
  }
  if (error.code === PAUSED) return { code: 1, message: sentence(`The Omega Hub at ${registry} is paused by its operators for now.`, action, later(error.retryAfter)) };
  if (error.code === UNAVAILABLE) return { code: 1, message: sentence(`The Omega Hub at ${registry} could not check who may use it just now.`, action, later(error.retryAfter)) };
  return null;
}

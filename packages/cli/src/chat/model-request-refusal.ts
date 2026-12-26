/**
 * OpenRouter answers 404 as well when the model exists and this request cannot go to it: the account's privacy settings
 * leave no provider for it, or no provider of it takes the tools or settings in the request. "No such model" is the wrong
 * advice there. The text shown is Omega's own, never the provider's.
 */
import { withoutQuotedText } from "./auth-error-hint.js";

export type ModelRequestRefusal = "privacy" | "request";

const OPENROUTER_PRIVACY_URL = "https://openrouter.ai/settings/privacy";

/** Which of the two refusals a failed reply is; `undefined` for any other failure, an unknown model included. */
export function modelRequestRefusal(reply: string): ModelRequestRefusal | undefined {
  const reason =
    /\bno (?:allowed )?(?:endpoints|providers) (?:found|available|are available)\b(.*)/isu.exec(
      withoutQuotedText(reply),
    )?.[1];
  if (reason === undefined || /^\s+for\b/iu.test(reason)) return undefined; // "No endpoints found for <model>": there is no such model
  if (/\bdata policy\b|\bguardrail/iu.test(reason)) return "privacy";
  return /\bsupports? (?:tool|image|the )|\brequested parameters\b/iu.test(reason)
    ? "request"
    : undefined;
}

/** What happened, and the one thing to do, where `/model` can be typed. */
export const MODEL_REQUEST_REFUSAL_FIX: Readonly<Record<ModelRequestRefusal, string>> =
  Object.freeze({
    privacy: `Fix: change them at ${OPENROUTER_PRIVACY_URL} and resend, or type /model to choose another model.`,
    request: "Fix: type /model to choose another model, then resend.",
  });

/** The same for the one-line diagnosis under a failed turn. */
export const MODEL_REQUEST_REFUSAL_DIAGNOSIS: Readonly<
  Record<ModelRequestRefusal, { readonly cause: string; readonly next: string }>
> = Object.freeze({
  privacy: {
    cause: "account_privacy_settings",
    next: `change them at ${OPENROUTER_PRIVACY_URL} or choose another model with /model`,
  },
  request: {
    cause: "model_cannot_take_request",
    next: "choose another model with /model",
  },
});

/** The same for a command that has ended: `detail` is what failed, `fix` what to do before the command is run again. */
export function modelRequestRefusalAdvice(
  refusal: ModelRequestRefusal,
  model: string,
): { readonly detail: string; readonly fix: string; readonly next: readonly string[] } {
  return refusal === "privacy"
    ? {
        detail: "404 the privacy settings of your OpenRouter account block this model",
        fix: `Change the privacy settings at ${OPENROUTER_PRIVACY_URL}, or choose another model with --model, then run this command again.`,
        next: [],
      }
    : {
        detail: "404 this model cannot take the request",
        fix: `"${model}" does not support the tools or the settings in this request. Run this command again with another model; \`omega models\` lists the model ids this install knows.`,
        next: ["omega models"],
      };
}

import type { ModelDecline } from "@omega/core";

/**
 * The one-line notice for a turn the provider's content filter stopped (`RunOutput.decline`), or
 * undefined otherwise. Presentation only: history keeps the reply as the provider sent it.
 */
export function turnDeclineNotice(
  decline: ModelDecline | undefined,
  answerShown: boolean,
): string | undefined {
  // A classifier refusal carries the model's own words, which already say it declined.
  if (decline?.kind !== "content_blocked") return undefined;
  return answerShown
    ? "The provider's content filter cut this reply short. It may be incomplete."
    : "The provider's content filter blocked this reply.";
}

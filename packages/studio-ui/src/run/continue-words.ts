// Plain words for the Continue refusal that follows an uncertain native state edit. Every other refusal keeps the server's
// message (an unsupported continuation reaches the page as 409 checkpoint_not_forkable, already in plain words).
import { StudioClientError } from "@omega/studio-protocol/client";

/**
 * One sentence for a Continue refused after an uncertain native state edit, or undefined for any other failure.
 * `invalid_run` is shared by many Continue refusals, so the uncertain-edit case keys on details.refusal, read as own data.
 */
export function continueRefusalWords(error: unknown): string | undefined {
  if (!(error instanceof StudioClientError) || error.status !== 409) return undefined;
  const details = error.details;
  if (error.code === "invalid_run" && details !== undefined && Object.hasOwn(details, "refusal")
      && details["refusal"] === "bridge_state_edit_uncertain") {
    return "The state edit may or may not have applied, so Continue cannot safely replay it. Read the chat's history before editing again.";
  }
  return undefined;
}

/** Runs a Continue; a refusal with words fails with those words, and any other failure passes through unchanged. */
export async function continueWithWords(call: () => Promise<void>): Promise<void> {
  try { await call(); } catch (error) {
    const words = continueRefusalWords(error);
    throw words === undefined ? error : new Error(words);
  }
}

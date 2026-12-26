// Plain words for the Continue refusal that follows an uncertain native state edit. Every other refusal keeps the server's
// message (an unsupported continuation reaches the page as 409 checkpoint_not_forkable, already in plain words).
import { StudioClientError, type StudioRunView } from "@omega/studio-protocol/client";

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

/**
 * What a person should know before Continue starts the step of a Python graph again that was cut off: "The step pay starts again from its
 * beginning; …". The step is the one the graph's newest checkpoint was about to run. Undefined for every other run, and when no step is known.
 */
export function startsAgainWords(view: StudioRunView | undefined, title: (nodeId: string) => string): string | undefined {
  if (view === undefined || view.status !== "interrupted") return undefined;
  const stands = [...view.checkpoints].reverse().find(({ state }) => {
    const bridge = Object.hasOwn(state, "bridge") ? state["bridge"] : undefined;
    return bridge !== null && typeof bridge === "object" && !Array.isArray(bridge) && Object.hasOwn(bridge, "sdkCheckpoint");
  });
  const names = (stands?.nextNodeIds ?? []).filter((id) => id !== "__start__" && id !== "__end__").map(title);
  if (names.length === 0) return undefined;
  return names.length === 1
    ? `The step ${names[0]} starts again from its beginning; what it already did outside the graph can happen a second time.`
    : `The steps ${names.slice(0, -1).join(", ")} and ${names.at(-1)} start again from their beginning; what they already did outside the graph can happen a second time.`;
}

/** Runs a Continue; a refusal with words fails with those words, and any other failure passes through unchanged. */
export async function continueWithWords(call: () => Promise<void>): Promise<void> {
  try { await call(); } catch (error) {
    const words = continueRefusalWords(error);
    throw words === undefined ? error : new Error(words);
  }
}

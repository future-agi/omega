import type { ContentPart, OmegaRuntimeRunOptions } from "@omega/core";

/**
 * The run option by which the automatic memory of the user's message holds what the person typed, not the facts or file
 * bodies the chat put into the turn with it (core `OmegaRuntimeRunOptions.typedInput`). None when nothing was typed, or
 * when the turn does not hold the typed text (a repair attempt asks with words of its own): then the turn is stored.
 */
export function typedInputOption(
  input: string | readonly ContentPart[],
  typed: string,
): Pick<OmegaRuntimeRunOptions, "typedInput"> {
  if (typed.trim().length === 0) return {};
  const texts =
    typeof input === "string"
      ? [input]
      : input.flatMap((part) => (part.type === "text" ? [part.text] : []));
  return texts.some((text) => text.includes(typed)) ? { typedInput: typed } : {};
}

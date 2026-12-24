import { projectSemanticGoal } from "./semantic-goal.js";
import type { Message, RunInput } from "./types.js";

/**
 * `RunInput.memoryText`, read as an own data property, when the turn the model received contains it verbatim; else
 * `undefined` and the automatic write stores the whole turn. The containment check keeps a guardrail-rewritten turn
 * from being stored in its unchecked form.
 */
export function runInputMemoryText(
  input: RunInput,
  turn: Message["content"] | undefined,
): string | undefined {
  const descriptor = Reflect.getOwnPropertyDescriptor(input, "memoryText");
  const value: unknown =
    descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  if (typeof value !== "string" || value.trim().length === 0 || turn === undefined)
    return undefined;
  const texts =
    typeof turn === "string"
      ? [turn]
      : turn.flatMap((part) => (part.type === "text" ? [part.text] : []));
  return texts.some((text) => text.includes(value)) ? projectSemanticGoal(value) : undefined;
}
